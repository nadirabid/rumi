/** Revision-bound validation shared by viewer refreshes and explicit agent tools. */
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { createSource, createSourcePresentation } from './source.js'
import { discoverModels } from './catalog.js'
import { normalizePlacement } from './transform.js'
import { parseStl, STL_LIMITS } from './stl.js'
import { validateUsd, USD_MAX_BYTES } from './usd.js'
import { runValidationStage } from '../cad/validation-runner.js'
import { runBullet } from '../bullet/runner.js'
import { validationState, preserveMovement, retireMovements } from './validation-state.js'
import { summarizeValidationReport, summarizeValidationState } from './validation-summary.js'

const POLICY_VERSION = 9
const blocking = report => report.checks.some(check => check.count && check.severity === 'error')
const passedMechanics = report => report?.status === 'passed' && report.assemblyVerified === true && report.coverage?.complete === true
const INTERFERENCE_CODES = new Set(['excessive_penetration', 'assembly_path_interference', 'intersecting_faces', 'insufficient_clearance'])

function canonicalPair(a, b) {
  if (!a || !b) return null
  return a < b ? `${a} <-> ${b}` : `${b} <-> ${a}`
}

function recordFailureLoop(item, report, fingerprint) {
  item.failureHistory ??= []
  if (item.failureHistory.at(-1)?.fingerprint === fingerprint) return item.failureHistory.at(-1).loopDetected ?? null
  const connToPair = new Map()
  const conns = report?.connections ?? item.stages?.assembly?.intent?.assembly?.connections ?? item.preparedGeometry?.assembly?.connections ?? []
  for (const c of conns) {
    const pair = canonicalPair(c?.parent, c?.child)
    if (c?.id && pair) connToPair.set(c.id, pair)
  }
  const targets = new Set(), codes = new Set()
  for (const check of report?.checks ?? []) {
    if (!check?.count || (check.severity && check.severity !== 'error')) continue
    codes.add(check.code)
    const d = check.details ?? {}
    let target = null
    if (d.collision?.parts?.length >= 2) target = canonicalPair(d.collision.parts[0], d.collision.parts[1])
    else if (check.connection) target = connToPair.get(check.connection) ?? check.connection
    else if (Array.isArray(d.pairs) && d.pairs[0]) {
      const p = d.pairs[0]
      target = Array.isArray(p) ? canonicalPair(p[0], p[1]) : canonicalPair(p.a ?? p.partA ?? p.part, p.b ?? p.partB ?? p.mate)
    } else if (Array.isArray(d.snaps) && d.snaps[0]) {
      target = canonicalPair(d.snaps[0].part, d.snaps[0].mate)
    }
    targets.add(target ?? 'model')
  }
  if (!targets.size) return null
  const entry = { fingerprint, targets: [...targets], codes: [...codes], loopDetected: null }
  item.failureHistory.push(entry)
  if (item.failureHistory.length > 12) item.failureHistory.shift()

  for (const target of entry.targets) {
    let streak = 0
    const streakCodes = new Set()
    for (let i = item.failureHistory.length - 1; i >= 0; i--) {
      if (!item.failureHistory[i].targets.includes(target)) break
      streak++
      for (const code of item.failureHistory[i].codes) streakCodes.add(code)
    }
    const hasRetention = streakCodes.has('unretained_part')
    const hasInterference = [...streakCodes].some(code => INTERFERENCE_CODES.has(code))
    const pingPong = hasRetention && hasInterference
    if (streak >= 4 || (streak >= 3 && pingPong)) {
      entry.loopDetected = {
        target,
        consecutiveFailures: streak,
        codes: [...streakCodes],
        pingPong,
        guidance: pingPong
          ? `${target} has alternated between retention failure (unretained_part) and interference (${[...streakCodes].filter(c => INTERFERENCE_CODES.has(c)).join(', ')}) across ${streak} consecutive checks. Stop micro-tuning bevels, guides, or clearances: either replace it with an unmodified stock recipe at default proportions, switch to a zero-flex retainer (bayonet_lock, bolt_nut, pin_hinge, or tab_slot), or pause and ask the user whether this custom joint is needed.`
          : `${target} has failed validation_mechanics ${streak} times in a row (${[...streakCodes].join(', ')}). Stop incremental tweaking: step back, switch to an unmodified stock recipe or zero-flex retainer, or ask the user to clarify which existing joint should change.`,
      }
      return entry.loopDetected
    }
  }
  return null
}

/**
 * Own snapshots, per-stage results, durable movement requirements and cancellation.
 * Viewer refreshes restore acceptance for matching fingerprints. Only explicit tools execute checks.
 * @param {object} ctx Plugin context for snapshot routes and session disposal.
 * @param {object} config Resolved validator policy and private storage directory.
 * @param {object} options Scene lookup, notifications and optional test runners.
 * @returns {object} Tool execution, viewer reports and quiescent disposal.
 */
export function createValidation(ctx, config, { view, notify, run = runValidationStage, bullet = runBullet }) {
  const sessions = new Map(), jobs = new Map(), disposed = new Set(), controllers = new Set(), releases = new Set()
  let closed = false
  function sessionFor(id) {
    if (!sessions.has(id)) sessions.set(id, { models: new Map(), busy: false, error: null })
    return sessions.get(id)
  }
  function fingerprint(hash, transform, volume) {
    return createHash('sha256').update(JSON.stringify([POLICY_VERSION, hash, transform, volume, config.validation, config.printProfile, config.mechanics])).digest('hex')
  }
  function combined(item) {
    const checks = ['assembly', 'geometry', 'fit'].flatMap(stage => item.stages[stage]?.checks ?? [])
    const mechanics = item.stages.mechanics
    if (mechanics) checks.push(...mechanics.checks)
    return { version: 1, status: checks.some(check => check.count && check.severity === 'error') ? 'needs_repair'
      : checks.some(check => check.count) || !item.acceptedCurrent ? 'review' : 'passed', checks,
      ...(mechanics ? { mechanics } : {}), printReady: false }
  }
  async function persistLatest(item) {
    if (!item.storage || !item.report || !item.fingerprint || !item.sourceHash) return
    const hasBlocking = item.status === 'needs_repair' || blocking(item.report)
    const op = hasBlocking
      ? () => item.storage.writeLatestReport?.({ fingerprint: item.fingerprint, sourceHash: item.sourceHash, status: item.status, report: item.report })
      : () => item.storage.clearLatestReport?.()
    try {
      await op()
    } catch (_persistLatestError) {
      // Persisting or clearing the cached viewer diagnostic report is best-effort; never fail validation.
    }
  }
  async function prepare(id, cwd, path) {
    const session = sessionFor(id)
    let item = session.models.get(path)
    if (item) { await item.preparing; return item }
    item = { path, stages: {}, status: 'changed', required: { movements: [] } }
    session.models.set(path, item)
    item.preparing = (async () => {
      try {
        item.storage = validationState(config.validationStateDirectory, cwd, path)
        const saved = await item.storage.read()
        item.required = saved.required
        if (saved.accepted) {
          const source = await createSource(ctx, saved.accepted.path, saved.accepted.workspace)
          try {
            if (source.state().contentHash !== saved.accepted.sourceHash) throw new Error('Accepted source bytes do not match their validated revision')
            source.transform(saved.accepted.transform)
            item.accepted = { fingerprint: saved.accepted.fingerprint, presentation: createSourcePresentation({ ...source.state(), path: resolve(cwd, path) }), release: source.dispose }
          } catch (error) { await source.dispose(); throw error }
        }
        const latest = await item.storage.readLatestReport?.()
        if (latest) {
          item.fingerprint = latest.fingerprint
          item.sourceHash = latest.sourceHash
          item.status = latest.status
          item.report = latest.report
        }
      } catch (error) { item.status = 'unavailable'; item.error = String(error.message ?? error); throw error }
    })()
    await item.preparing
    return item
  }
  async function scan(id, cwd, signal) {
    const session = sessionFor(id), scene = view(id), seen = new Set()
    const catalog = await discoverModels(cwd)
    for (const model of catalog) {
      signal.throwIfAborted()
      const item = await prepare(id, cwd, model.path)
      seen.add(model.path)
      if (item.error && !item.source) throw new Error(item.error)
      item.source ??= await createSource(ctx, resolve(cwd, model.path), cwd)
      await item.source.poll({ force: true }); await item.source.poll({ force: true })
      const state = item.source.state()
      if (state.error) throw new Error(state.error.message)
      const transform = scene.selectedModel === model.path ? scene.transform : normalizePlacement()
      const hash = fingerprint(state.contentHash, transform, scene.volume)
      update(item, hash, { format: state.format, transform, volume: scene.volume }, state.contentHash)
    }
    for (const mesh of scene.meshes) {
      seen.add(mesh.path)
      let item = session.models.get(mesh.path)
      if (!item) { item = { path: mesh.path, stages: {}, required: { movements: [] } }; session.models.set(mesh.path, item) }
      const hash = createHash('sha256').update(mesh.bytes).digest('hex')
      update(item, fingerprint(hash, mesh.transform, scene.volume), { ...mesh, format: 'stl', volume: scene.volume }, hash)
    }
    for (const [path, item] of session.models) if (!seen.has(path)) {
      await item.accepted?.release?.(); await item.source?.dispose(); session.models.delete(path)
    }
    session.error = null
    signal.throwIfAborted()
    notify(id)
  }
  function update(item, hash, input, sourceHash) {
    if (item.fingerprint !== hash) {
      item.previousReport = item.report ?? null
      item.report = null; item.stages = {}; item.preparedGeometry = null; item.acceptedCurrent = false
      item.status = 'changed'; item.error = null
    }
    item.fingerprint = hash; item.input = input; item.sourceHash = sourceHash
  }
  async function bytesFor(id, item, signal) {
    if (item.input.bytes) return item.input.bytes
    if (item.input.format === 'usd') return item.source.snapshotBytes()
    return new Promise((resolveBytes, reject) => {
      const state = item.source.state()
      const finish = (error, bytes) => {
        clearTimeout(timer); signal.removeEventListener('abort', abort)
        item.request = null; item.settle = null
        if (error) reject(error); else resolveBytes(bytes)
      }
      const abort = () => finish(signal.reason ?? new Error('Validation cancelled'))
      const timer = setTimeout(() => finish(new Error('Viewer export timed out; open the preview or publish USD and retry.')), config.validationTimeoutMs)
      item.settle = finish
      item.request = { id: randomUUID(), path: item.path, url: state.url, contentHash: state.contentHash, parameters: state.parameters, fingerprint: item.fingerprint }
      signal.addEventListener('abort', abort, { once: true })
      notify(id)
      if (signal.aborted) abort()
    })
  }
  const failure = (code, message) => ({ status: 'blocked', code, message, printReady: false })
  const titles = { assembly: 'Assembly declarations', geometry: 'Mesh geometry', fit: 'Clearance and fit' }
  function parseRetireRequest(args) {
    const rawIds = args?.retireMovements, rawReason = args?.retireReason
    if (rawIds === undefined && rawReason === undefined) return { ok: true, ids: null, reason: null }
    const idsValid = Array.isArray(rawIds) && rawIds.length > 0 && rawIds.length <= 64
      && rawIds.every(id => typeof id === 'string' && id.trim().length > 0 && id.trim().length <= 128)
    const reasonValid = typeof rawReason === 'string' && rawReason.trim().length > 0 && rawReason.trim().length <= 500
    if (!idsValid || !reasonValid) {
      return { ok: false, error: failure('invalid_retire_request', 'Pass a non-empty retireMovements list of movement IDs together with a non-empty retireReason citing the user request.') }
    }
    return { ok: true, ids: rawIds.map(id => id.trim()), reason: rawReason.trim() }
  }
  async function execute(id, cwd, stage, args, signal) {
    const retire = stage === 'mechanics' ? parseRetireRequest(args) : { ok: true, ids: null, reason: null }
    if (!retire.ok) return retire.error
    await scan(id, cwd, signal)
    const session = sessionFor(id)
    const item = session.models.get(args.path)
    if (!item) return failure('model_not_found', 'Use the model path from the project, for example models/<name>/model.usda.')
    const fingerprint = item.fingerprint
    if (stage === 'accept' && fingerprint !== args.fingerprint) return failure('stale_revision', 'The model or placement changed. Call validation_mechanics for the new revision, then accept its fingerprint.')
    const current = async () => {
      await scan(id, cwd, signal)
      return session.models.get(args.path) === item && item.fingerprint === fingerprint
    }
    if (stage === 'accept') {
      if (['assembly', 'geometry', 'fit'].some(required => !item.stages[required] || blocking(item.stages[required]))) {
        return failure('prerequisite_required', 'Call validation_mechanics for this revision and fix its findings before acceptance.')
      }
      if (!passedMechanics(item.stages.mechanics)) return failure('mechanics_required', 'Call validation_mechanics and reach complete passing coverage before acceptance.')
      const intent = item.stages.assembly.intent
      const saved = item.storage ? await item.storage.read() : { required: item.required }
      const preserved = preserveMovement(saved.required, intent)
      if (preserved.checks.length) return { ...failure('movement_changed', 'Restore required movement before acceptance.'), checks: preserved.checks }
      if (item.storage) {
        const state = item.source.state()
        state.transform = item.input.transform
        await item.storage.write(preserved.required, { fingerprint: item.fingerprint, state, volume: item.input.volume, source: item.source.snapshot() })
      }
      if (!await current()) return failure('stale_revision', 'The model changed during acceptance; check the new revision.')
      item.acceptedCurrent = true
      if (item.source) {
        const release = item.source.retainSnapshot(), previous = item.accepted
        item.accepted = { fingerprint: item.fingerprint, presentation: createSourcePresentation({ ...item.source.state(), transform: item.input.transform }), release }
        await previous?.release?.()
      } else item.accepted = { fingerprint: item.fingerprint, transform: structuredClone(item.input.transform) }
      item.report = combined(item); item.status = item.report.status; await persistLatest(item); notify(id)
      return { status: 'accepted', path: item.path, fingerprint: item.fingerprint, report: summarizeValidationReport(item.report), printReady: false }
    }
    const stale = () => failure('stale_revision', 'The model changed during validation; discard these findings and call validation_mechanics again.')
    let retiredMovements = []
    if (retire.ids) {
      item.stages = {}
      item.preparedGeometry = null
    }
    if (!item.stages.assembly && !item.stages.geometry && !item.stages.fit) {
      item.status = 'checking'; item.activeStage = 'prepare'; item.liveProbe = null; notify(id)
      try {
        const prep = await runPrepare(id, item, current, signal, retire.ids)
        if (!prep.ok) return stale()
        retiredMovements = prep.retired
      } catch (error) {
        item.status = 'unavailable'; item.error = String(error.message ?? error)
        throw error
      } finally { item.activeStage = null; item.liveProbe = null; notify(id) }
    }
    for (const cheap of ['assembly', 'geometry', 'fit']) {
      if (!item.stages[cheap]) {
        item.status = 'checking'; item.activeStage = cheap; item.liveProbe = null; notify(id)
        try {
          const ran = await runCheap(id, item, cheap, current, signal, cheap === 'assembly' ? retire.ids : null)
          if (!ran.ok) return stale()
          if (cheap === 'assembly') retiredMovements = ran.retired
        } catch (error) {
          item.status = 'unavailable'; item.error = String(error.message ?? error)
          throw error
        } finally { item.activeStage = null; item.liveProbe = null; notify(id) }
      }
      if (blocking(item.stages[cheap])) {
        const loopDetected = recordFailureLoop(item, item.stages[cheap], fingerprint)
        return { ...result(item, cheap, false), status: 'blocked', code: 'blocking_findings', bulletStarted: false,
          ...(retiredMovements.length ? { retiredMovements } : {}),
          ...(loopDetected ? { loopDetected } : {}),
          message: `${titles[cheap]} has blocking errors. Fix them, publish again and call validation_mechanics for the new revision. Bullet was not started.` }
      }
    }
    if (item.stages.mechanics) return { ...result(item, 'mechanics', true), ...(retiredMovements.length ? { retiredMovements } : {}) }
    if (!item.preparedGeometry) return failure('geometry_unavailable', 'The physical bodies could not be prepared. Publish a complete assembly and call validation_mechanics again.')
    item.status = 'checking'; item.activeStage = 'mechanics'; item.liveProbe = null; notify(id)
    let lastProbeAt = 0, lastProbeKey = ''
    const onProgress = probe => {
      if (item.status !== 'checking' || item.activeStage !== 'mechanics') return
      const key = `${probe.phase}:${probe.connection ?? ''}:${probe.part ?? ''}`
      const now = Date.now()
      if (key === lastProbeKey && now - lastProbeAt < 250) return
      lastProbeKey = key
      lastProbeAt = now
      item.liveProbe = probe
      notify(id)
    }
    try {
      const report = await bullet(config, item.preparedGeometry, signal, onProgress)
      if (!await current()) return stale()
      item.stages.mechanics = report
      item.report = combined(item); item.status = item.report.status; item.error = null
      await persistLatest(item)
      let loopDetected = null
      if (passedMechanics(report)) item.failureHistory = []
      else loopDetected = recordFailureLoop(item, report, fingerprint)
      return { ...result(item, 'mechanics', false), ...(retiredMovements.length ? { retiredMovements } : {}), ...(loopDetected ? { loopDetected } : {}) }
    } catch (error) {
      item.status = 'unavailable'; item.error = String(error.message ?? error)
      throw error
    } finally { item.activeStage = null; item.liveProbe = null; notify(id) }
  }
  async function applyAssemblyStage(item, report, retireIds = null) {
    const saved = item.storage ? await item.storage.read() : { required: item.required }
    const retired = retireIds ? retireMovements(saved.required, retireIds) : { required: saved.required, retired: [] }
    const preserved = preserveMovement(retired.required, report.intent)
    report.checks.push(...preserved.checks)
    if (blocking(report)) report.status = 'needs_repair'
    if (item.storage) await item.storage.write(preserved.required, null)
    item.required = preserved.required
    return retired.retired
  }
  /** Run assembly, geometry, and fit in one subprocess pass; falls back if the runner returns a single-stage report. */
  async function runPrepare(id, item, current, signal, retireIds = null) {
    const bytes = await bytesFor(id, item, signal)
    const format = new TextDecoder().decode(bytes.subarray(0, 10)).startsWith('#usda 1.0') ? 'usd' : 'stl'
    const report = await run(config, { ...item.input, format, bytes }, signal, 'prepare')
    if (!await current()) return { ok: false, retired: [] }
    const preparedGeometry = report.preparedGeometry
    delete report.preparedGeometry
    const stages = report.stageReports
    if (!stages?.assembly) {
      // Fallback for runners/mocks that return a single report without per-stage splits.
      const retired = await applyAssemblyStage(item, report, retireIds)
      item.stages.assembly = report
      item.report = combined(item); item.status = item.report.status; item.error = null
      await persistLatest(item)
      return { ok: true, retired }
    }
    const retired = await applyAssemblyStage(item, stages.assembly, retireIds)
    item.stages.assembly = stages.assembly
    if (!blocking(stages.assembly) && stages.geometry) {
      item.stages.geometry = stages.geometry
      if (!blocking(stages.geometry) && stages.fit) {
        item.stages.fit = stages.fit
        item.preparedGeometry = preparedGeometry ?? item.preparedGeometry
      }
    }
    item.report = combined(item); item.status = item.report.status; item.error = null
    await persistLatest(item)
    return { ok: true, retired }
  }
  /** Run one CAD validation stage for the current revision; ok is false when the revision changed meanwhile. */
  async function runCheap(id, item, stage, current, signal, retireIds = null) {
    const bytes = await bytesFor(id, item, signal)
    const format = new TextDecoder().decode(bytes.subarray(0, 10)).startsWith('#usda 1.0') ? 'usd' : 'stl'
    const report = await run(config, { ...item.input, format, bytes, volume: stage === 'geometry' ? null : item.input.volume }, signal, stage)
    if (!await current()) return { ok: false, retired: [] }
    let retired = []
    if (stage === 'assembly') retired = await applyAssemblyStage(item, report, retireIds)
    item.preparedGeometry = report.preparedGeometry ?? item.preparedGeometry
    delete report.preparedGeometry
    item.stages[stage] = report
    item.report = combined(item); item.status = item.report.status; item.error = null
    await persistLatest(item)
    return { ok: true, retired }
  }
  function result(item, stage, cached) {
    const report = item.stages[stage]
    return { path: item.path, fingerprint: item.fingerprint, sourceHash: item.sourceHash, stage, cached, status: report.status,
      report: stage === 'mechanics' ? summarizeValidationReport({ mechanics: report }).mechanics : report, printReady: false }
  }
  function read(id) {
    const session = sessions.get(id), scene = view(id)
    return { error: session?.error ?? null, models: [...(session?.models.values() ?? [])].map(item => {
      const selected = scene.selectedModel === item.path
      const currentFingerprint = selected && !scene.analog ? fingerprint(scene.sourceHash, scene.transform, scene.volume) : null
      const changed = selected && currentFingerprint !== item.fingerprint
      const restored = (changed || item.status === 'changed') && currentFingerprint !== null && currentFingerprint === item.accepted?.fingerprint
      return { path: item.path, fingerprint: restored ? currentFingerprint : item.fingerprint,
        sourceHash: restored ? scene.sourceHash : item.sourceHash, status: restored ? 'passed' : changed ? 'changed' : item.status,
        ...(item.activeStage ? { activeStage: item.activeStage } : {}),
        ...(item.liveProbe ? { liveProbe: item.liveProbe } : {}),
        completedStages: restored ? [] : Object.keys(item.stages), report: changed ? null : item.report ?? null,
        previousReport: changed ? item.report : item.previousReport ?? null, error: item.error ?? null,
        acceptedFingerprint: item.accepted?.fingerprint ?? null, requiredMovement: item.required }
    }) }
  }
  ctx.on('session/disposed', async session => {
    disposed.add(session.id)
    for (const controller of controllers) if (controller.sessionId === session.id) controller.abort()
    await Promise.allSettled([...jobs].filter(([, id]) => id === session.id).map(([job]) => job))
    const record = sessions.get(session.id)
    sessions.delete(session.id)
    for (const item of record?.models.values() ?? []) { await item.accepted?.release?.(); await item.source?.dispose() }
  })
  const api = {
    read,
    /** Restore the selected saved revision without starting validation subprocesses. */
    refresh(id, cwd) {
      return api.restore(id, cwd, view(id).selectedModel)
    },
    busy(id) { return Boolean(sessions.get(id)?.busy) },
    /** Release an inactive scene's validation snapshots; active tool calls retain their resources. */
    release(id) {
      const session = sessions.get(id)
      if (!session || session.busy) return Promise.resolve()
      sessions.delete(id)
      const work = (async () => {
        await Promise.allSettled([...session.models.values()].map(item => item.preparing))
        for (const item of session.models.values()) { await item.accepted?.release?.(); await item.source?.dispose() }
      })()
      releases.add(work)
      void work.then(() => releases.delete(work), () => releases.delete(work))
      return work
    },
    /** Execute an exclusive, cancellable stage; findings return, infrastructure failures reject. */
    async execute(id, cwd, stage, args, signal) {
      if (closed || disposed.has(id)) throw new Error('Validation is closed')
      if (!['mechanics', 'accept'].includes(stage)) throw new Error('Unknown validation stage')
      const session = sessionFor(id)
      if (session.busy) return failure('validation_busy', 'Wait for this project’s current validation tool to finish.')
      session.busy = true
      const controller = new AbortController()
      controller.sessionId = id
      controllers.add(controller)
      const abort = () => controller.abort(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      const job = execute(id, cwd, stage, args, controller.signal)
      jobs.set(job, id)
      try { return await job }
      catch (error) { if (!controller.signal.aborted) { session.error = String(error.message ?? error); notify(id) }; throw error }
      finally { session.busy = false; jobs.delete(job); controllers.delete(controller); signal.removeEventListener('abort', abort) }
    },
    /** Restore accepted history without launching validation. */
    async restore(id, cwd, path) {
      if (closed || disposed.has(id) || !path) return
      const session = sessionFor(id), job = prepare(id, cwd, path)
      jobs.set(job, id)
      try { await job } catch (error) { if (sessions.get(id) === session) session.error = String(error.message ?? error) }
      finally { jobs.delete(job) }
    },
    presentation(id, path) { return sessions.get(id)?.models.get(path)?.accepted?.presentation?.state() ?? null },
    meshPlacement(id, path) { return sessions.get(id)?.models.get(path)?.accepted?.transform ?? null },
    requests(id) { return [...(sessions.get(id)?.models.values() ?? [])].flatMap(item => item.request ? [item.request] : []) },
    submit(id, requestId, bytes, error) {
      const item = [...(sessions.get(id)?.models.values() ?? [])].find(item => item.request?.id === requestId)
      if (!item || closed) return false
      if (error !== null) { item.settle(new Error(error.slice(0, 2000))); return true }
      const usd = new TextDecoder().decode(bytes.subarray(0, 10)).startsWith('#usda 1.0')
      if (bytes.byteLength > (usd ? USD_MAX_BYTES : STL_LIMITS.maxBytes)) throw new Error('Validation mesh exceeds its format limit')
      if (usd) validateUsd(bytes); else parseStl(bytes)
      item.settle(null, bytes)
      return true
    },
    /** Cancel tools, await children, then release snapshot routes. */
    async dispose() {
      closed = true
      for (const controller of controllers) controller.abort()
      await Promise.allSettled([...jobs.keys(), ...releases])
      for (const session of sessions.values()) for (const item of session.models.values()) { await item.accepted?.release?.(); await item.source?.dispose() }
      sessions.clear()
    },
  }
  return api
}
