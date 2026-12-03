import { createControlReview } from './analog/review.js'
/** Versioned local model modules. Source is served as data; only the renderer executes it. */
import { readdir, readFile, realpath, stat, writeFile, rename, rm } from 'node:fs/promises'
import { dirname, extname, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { validateUsd, summarizeUsdJoints, USD_MAX_BYTES } from './usd.js'
import { readMotion } from './motion.js'
import { normalizePlacement } from './transform.js'
import { normalizeShape, normalizeValues } from './analog/spec.js'
import { controlValues, parameterValues } from './analog/control-spec.js'
import { MAX_REGION_MAP_BYTES, readModelRegions } from './model-regions.js'
import { normalizeSubRegionSpec } from './viewport/sub-regions.js'

const ROUTE = '/api/print-studio/viewer'
const MAX_FILES = 64
const MAX_BYTES = 2 * 1024 * 1024
const MAX_PUBLISH_CHECKS_BYTES = 512 * 1024

function inside(root, path) {
  const part = relative(root, path)
  return part !== '..' && !part.startsWith(`..${sep}`) && !part.startsWith(sep)
}

/**
 * Own feedback and highlights for a fixed accepted source identity without editing its files.
 * @param {object} initial Source state whose immutable routes are retained by the caller.
 * @returns {object} Presentation-only state, feedback, highlight, and camera operations.
 */
export function createSourcePresentation(initial) {
  const state = structuredClone(initial)
  return {
    state: () => ({ ...state }),
    highlight(value) {
      if (value.path !== state.path || value.revision !== state.revision || value.url !== state.url || state.error) {
        return { status: 'stale_model', message: 'Read displayedDesign in the current meshState context before highlighting again.' }
      }
      return applyHighlight(state, value)
    },
    feedback: value => applyFeedback(state, value),
    camera(value) { state.camera = { ...value, id: randomUUID() } },
  }
}

function applyHighlight(state, value) {
  if (typeof value.label !== 'string' || value.label.length > 200 || ((value.meshPath || value.regionId) && !value.label.trim())) throw new Error('Supply a descriptive highlight label of up to 200 characters')
  const regionName = typeof value.regionName === 'string' ? value.regionName.trim() : undefined
  if (value.regionName !== undefined && (!regionName || regionName.length > 64 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(regionName))) {
    throw new Error('Supply a region name of up to 64 characters on one line')
  }
  if (value.subRegion !== undefined && !value.regionId) throw new Error('A subRegion requires a saved region')
  const subRegion = value.subRegion === undefined ? undefined : normalizeSubRegionSpec(value.subRegion)
  const location = value.regionId ? { regionId: value.regionId, regionMapKey: value.regionMapKey, ...(subRegion ? { subRegion } : {}) }
    : value.meshPath ? { meshPath: value.meshPath, triangleCount: value.triangleCount } : null
  state.highlight = location ? { label: value.label.trim(), ...location, id: randomUUID(), ...(regionName ? { regionName } : {}) } : null
  return { status: state.highlight ? 'queued' : 'cleared', highlight: state.highlight,
    message: 'Presentation state updated; viewer display and user confirmation are not acknowledged.' }
}

function applyFeedback(state, value) {
  if (value.revision !== state.revision || value.url !== state.url || value.renderRequest !== state.renderRequest
    || JSON.stringify(value.transform) !== JSON.stringify(state.transform)) return false
  const resolution = value.regionResolution
  if (resolution !== undefined) {
    if (!resolution || !Array.isArray(resolution.unresolvedIds)) throw new Error('Invalid named surface report')
    if (resolution.key !== (state.regionMap?.key ?? null)) return false
    const missing = resolution.unresolvedIds
    const surfaces = new Set(state.regionMap?.regions.filter(region => region.location.kind === 'surface').map(region => region.id))
    if (missing.length > surfaces.size || new Set(missing).size !== missing.length || missing.some(id => !surfaces.has(id))) {
      throw new Error('Report only unresolved surface IDs in the current region map')
    }
  }
  if (value.report) {
    const report = value.report
    if (!['ok', 'review', 'blocked'].includes(report.status)
      || !report.dimensions || !['x', 'y', 'z'].every(axis => Number.isFinite(report.dimensions[axis]) && report.dimensions[axis] >= 0)
      || !Array.isArray(report.checks) || report.checks.length > 100
      || !report.checks.every(check => check && typeof check.code === 'string' && ['ok', 'warning', 'error', 'pending'].includes(check.severity))) {
      throw new Error('Invalid model measurement report')
    }
  }
  const parameters = value.parameters === undefined ? state.parameters : parameterValues(value.parameters)
  const motion = value.motion ? readMotion(value.motion.controls, parameters, parameterValues(value.motion.values)) : null
  if (motion) state.motion = motion
  else delete state.motion
  state.report = value.report ?? null
  if (value.report) state.parameters = parameters
  if (resolution && state.regionMap) {
    const ids = resolution.unresolvedIds
    state.regionStatus = ids.length ? 'invalid' : 'ready'
    if (ids.length) {
      const names = ids.slice(0, 6).join(', ') + (ids.length > 6 ? ` (+${ids.length - 6} more)` : '')
      state.regionError = `No matching mesh selection for ${names}. Use viewer_analyze_surfaces on this revision to check the part paths, surface IDs and face ranges.`
    } else delete state.regionError
  }
  state.error = value.error ? { kind: 'build', message: String(value.error).slice(0, 2000) } : null
  return true
}

/**
 * Own source snapshots and their routes for one conversation.
 * @param {object} ctx - Host context providing connection routes.
 * @param {string} path - Absolute entry file.
 * @param {string} workspace - Session workspace, containing the source directory.
 * @returns {Promise<object>} Source handle with poll, state, feedback, and dispose methods.
 */
export async function createSource(ctx, path, workspace) {
  let root, entryName
  const format = ['.usda', '.usd'].includes(extname(path).toLowerCase()) ? 'usd' : 'javascript'
  let closed = false
  let pending, hash, candidate, snapshotFiles, scannedUsd
  let sourceError = null
  let buildError = null
  const snapshots = []
  let currentSnapshot

  async function pruneSnapshots() {
    const unretained = snapshots.filter(snapshot => snapshot.references === 0)
    for (const snapshot of unretained.slice(0, Math.max(0, unretained.length - 8))) {
      snapshots.splice(snapshots.indexOf(snapshot), 1)
      await snapshot.dispose()
    }
  }
  const controlReview = createControlReview()
  const state = { path, format, revision: 0, url: null, transform: normalizePlacement(), report: null, camera: null, highlight: null, analog: null, contentHash: null, parameters: {} }

  const signature = value => [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':')

  async function scan(force = false) {
    const files = new Map()
    let bytes = 0, entries = 0
    async function visit(directory) {
      for (const item of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (++entries > 512) throw new Error('Keep model source in a dedicated folder with at most 512 entries')
        if (item.name.startsWith('.') || item.name === 'node_modules') continue
        const path = resolve(directory, item.name)
        if (item.isSymbolicLink()) throw new Error('Model source folders cannot contain symbolic links')
        if (item.isDirectory()) { await visit(path); continue }
        if (!item.isFile() || !['.js', '.mjs'].includes(extname(path))) continue
        if (!inside(root, await realpath(path))) throw new Error('Model source must remain inside its source folder')
        if ((await stat(path)).size > MAX_BYTES - bytes) throw new Error('Model source exceeds 2 MiB')
        const content = await readFile(path)
        bytes += content.length
        if (bytes > MAX_BYTES || files.size >= MAX_FILES) throw new Error('Model source exceeds 64 modules or 2 MiB')
        files.set(relative(root, path).split(sep).join('/'), content)
      }
    }
    if (format === 'usd') {
      const file = resolve(root, entryName)
      if (!inside(root, await realpath(file))) throw new Error('USD must remain inside its model folder')
      const before = await stat(file, { bigint: true })
      if (before.size > BigInt(USD_MAX_BYTES)) throw new Error('USD exceeds 64 MiB')
      const key = signature(before)
      if (!force && scannedUsd?.key === key) return scannedUsd.value
      const content = await readFile(file)
      const text = validateUsd(content)
      files.set(entryName, content)
      const digest = createHash('sha256').update(entryName).update('\0').update(content).update('\0').digest('hex')
      const value = { files, hash: digest, parameters: {}, joints: summarizeUsdJoints(text) }
      // A concurrent write must be observed again before these bytes can be reused.
      scannedUsd = signature(await stat(file, { bigint: true })) === key ? { key, value } : undefined
      return value
    } else await visit(root)
    if (!files.has(entryName)) throw new Error('The model entry file is missing')
    const digest = createHash('sha256')
    for (const [name, content] of files) digest.update(name).update('\0').update(content).update('\0')
    let parameters = {}
    if (format === 'javascript') {
      const metadata = resolve(root, '.rumi-parameters.json')
      try {
        if (!inside(root, await realpath(metadata)) || (await stat(metadata)).size > 8192) throw new Error('Invalid saved model parameters')
        parameters = parameterValues(JSON.parse(await readFile(metadata, 'utf8')))
      } catch (error) { if (error.code !== 'ENOENT') throw error }
      digest.update(JSON.stringify(parameters))
    }
    return { files, hash: digest.digest('hex'), parameters }
  }

  let regionsFile = null
  async function updateRegions() {
    if (format !== 'usd' || closed) return
    let regionsStatus, regionError
    try {
      const path = resolve(root, entryName.replace(/\.usd[a]?$/iu, '.regions.json'))
      if (!inside(root, await realpath(path))) throw new Error('Region map must be inside the model folder')
      const info = await stat(path, { bigint: true })
      if (!info.isFile() || info.size > MAX_REGION_MAP_BYTES) throw new Error('Supply a region map file of up to 2 MiB')
      const key = signature(info)
      if (regionsFile?.key !== key) {
        const text = await readFile(path, 'utf8')
        if (Buffer.byteLength(text) > MAX_REGION_MAP_BYTES) throw new Error('Region map exceeds 2 MiB')
        const parsed = JSON.parse(text)
        const map = readModelRegions(parsed, parsed?.sourceHash)
        regionsFile = { key, sourceHash: parsed.sourceHash, map: { ...map, key: createHash('sha256').update(text).digest('hex') } }
      }
      regionsStatus = regionsFile.sourceHash !== state.contentHash ? 'outdated' : 'ready'
      regionError = undefined
    } catch (error) {
      regionsFile = null
      regionsStatus = error.code === 'ENOENT' ? 'missing' : 'invalid'
      regionError = regionsStatus === 'invalid' ? String(error.message).slice(0, 500) : undefined
    }
    const map = regionsFile?.sourceHash === state.contentHash ? regionsFile.map : null
    if (!map || state.regionMap?.key !== map.key) {
      state.regionMap = map
      state.regionStatus = regionsStatus
      if (regionError) state.regionError = regionError
      else delete state.regionError
    }
    if (state.highlight?.regionId && state.highlight.regionMapKey !== map?.key) {
      state.highlight = null
    }
  }

  let publishChecksFile = null
  async function updatePublishChecks() {
    if (format !== 'usd' || closed) return
    try {
      const checksPath = resolve(root, '.rumi-publish-checks.json')
      if (!inside(root, await realpath(checksPath))) throw new Error('Publish checks must be inside the model folder')
      const info = await stat(checksPath, { bigint: true })
      if (!info.isFile() || info.size > BigInt(MAX_PUBLISH_CHECKS_BYTES)) throw new Error('Publish checks exceed size limit')
      const key = signature(info)
      if (publishChecksFile?.key !== key) {
        const text = await readFile(checksPath, 'utf8')
        if (Buffer.byteLength(text) > MAX_PUBLISH_CHECKS_BYTES) throw new Error('Publish checks exceed size limit')
        const parsed = JSON.parse(text)
        if (!parsed || parsed.version !== 1 || typeof parsed.sourceHash !== 'string' || !parsed.sourceHash
          || typeof parsed.status !== 'string' || !Array.isArray(parsed.checks)) {
          publishChecksFile = null
        } else {
          const checks = parsed.checks
            .filter(item => item && typeof item.code === 'string' && Number.isFinite(item.count) && item.count > 0)
            .slice(0, 64)
            .map(item => ({
              code: item.code,
              count: item.count,
              severity: item.severity === 'warning' ? 'warning' : 'error',
              ...(item.details && typeof item.details === 'object' ? { details: item.details } : {}),
            }))
          publishChecksFile = { key, sourceHash: parsed.sourceHash, status: parsed.status, checks }
        }
      }
    } catch (_missingOrInvalidChecks) {
      // Publish checks sidecar is optional; absent or malformed files leave viewer publish diagnostics unset.
      publishChecksFile = null
    }
    if (publishChecksFile && publishChecksFile.sourceHash === state.contentHash) {
      state.publishChecks = {
        sourceHash: publishChecksFile.sourceHash,
        status: publishChecksFile.status,
        checks: publishChecksFile.checks,
      }
      delete state.previousPublishChecks
    } else if (publishChecksFile && publishChecksFile.sourceHash !== state.contentHash) {
      delete state.publishChecks
      state.previousPublishChecks = {
        sourceHash: publishChecksFile.sourceHash,
        status: publishChecksFile.status,
        checks: publishChecksFile.checks,
      }
    } else {
      delete state.publishChecks
      delete state.previousPublishChecks
    }
  }

  async function update(initial, force = false) {
    try {
      const next = await scan(force)
      if (closed) return
      if (next.hash === hash) {
        candidate = null
        sourceError = null
        return
      }
      // Two identical observations avoid rebuilding in the middle of a multi-file save.
      if (!initial && candidate !== next.hash) { candidate = next.hash; return }
      const prefix = `${ROUTE}/source/${randomUUID()}`
      const disposeSnapshot = ctx.effect(function* () {
        for (const [name, content] of next.files) {
          yield ctx.connection.fetch.register({
            path: `${prefix}/${name.split('/').map(encodeURIComponent).join('/')}`,
            methods: ['GET'], requestBody: 'buffered',
            fetch: async () => new Response(content, { headers: {
              'content-type': format === 'usd' ? 'model/vnd.usda; charset=utf-8' : 'text/javascript; charset=utf-8',
              'cache-control': 'private, max-age=3600, immutable',
              'x-content-type-options': 'nosniff',
            } }),
          })
        }
      }, 'print viewer: source snapshot')
      currentSnapshot = { url: `${prefix}/${entryName.split('/').map(encodeURIComponent).join('/')}`, dispose: disposeSnapshot, references: 0 }
      snapshots.push(currentSnapshot)
      candidate = null
      hash = next.hash
      snapshotFiles = next.files
      state.url = `${prefix}/${entryName.split('/').map(encodeURIComponent).join('/')}`
      state.revision++
      state.highlight = null
      delete state.renderRequest
      state.analog = null
      controlReview.reset()
      delete state.motion
      state.contentHash = format === 'usd' ? createHash('sha256').update(next.files.get(entryName)).digest('hex') : next.hash
      state.parameters = next.parameters
      if (next.joints) state.joints = next.joints
      else delete state.joints
      sourceError = null
      buildError = null
      state.report = null
      await pruneSnapshots()
    } catch (error) {
      if (closed) return
      sourceError = { kind: 'source', message: error instanceof Error ? error.message : String(error) }
      if (initial) throw error
    }
  }

  const dispose = ctx.effect(async function* () {
    yield async () => {
      closed = true
      controlReview.dispose()
      await pending
      await Promise.all(snapshots.splice(0).map(snapshot => snapshot.dispose()))
    }
    const project = await realpath(workspace)
    const entry = await realpath(path)
    if (!inside(project, entry) || !['.js', '.mjs', '.usda', '.usd'].includes(extname(entry).toLowerCase())) {
      throw new Error('viewer_load requires a .usda, .js or .mjs file inside the project')
    }
    root = dirname(entry)
    entryName = relative(root, entry).split(sep).join('/')
    state.path = entry
    await update(true)
    await updateRegions()
    await updatePublishChecks()
  }, 'print viewer: source lifetime')
  await dispose
  return {
    state: () => ({ ...state, controlReview: controlReview.state(), error: sourceError ?? buildError }),
    controlReview,
    /** Request fresh renderer feedback without replacing geometry, edits, or review evidence. */
    requestRender() {
      if (closed) throw new Error('Model source is closed')
      state.renderRequest = randomUUID()
    },
    /** Retain the current immutable routes until the returned release operation settles. */
    retainSnapshot() {
      if (closed || !currentSnapshot) throw new Error('Model source is closed')
      const snapshot = currentSnapshot
      snapshot.references++
      let released = false
      return async () => {
        if (released) return
        released = true
        snapshot.references--
        if (!closed) await pruneSnapshots()
      }
    },
    /** Copy the current immutable files for validation-owned recovery storage. */
    snapshot: () => ({ entry: entryName, format, files: [...snapshotFiles].map(([name, bytes]) => [name, bytes.slice()]) }),
    snapshotBytes: () => format === 'usd' ? snapshotFiles.get(entryName).slice() : null,
    /** Observe file identity changes; force rereads bytes for validation and acceptance. */
    async poll({ force = false } = {}) {
      if (closed) return
      while (pending) {
        await pending
        if (!force || closed) return
      }
      pending = update(false, force).then(updateRegions).then(updatePublishChecks).finally(() => { pending = undefined })
      return pending
    },
    transform(value) {
      state.transform = normalizePlacement({ ...state.transform, ...value })
      state.report = null
    },
    highlight(value) {
      if (closed) return { status: 'closed' }
      if (value.path !== state.path || value.revision !== state.revision || value.url !== state.url || sourceError || buildError || candidate) {
        return { status: 'stale_model', message: 'Read the current meshState context and resolve model errors before highlighting again.' }
      }
      if (state.analog?.operation === 'cut') return { status: 'active_cut', message: 'The cut owns its continuous plane guide. Finish or discard this edit before adding a different region highlight.' }
      return applyHighlight(state, value)
    },
    shape(value) {
      if (value.path !== state.path || value.revision !== state.revision || value.url !== state.url || sourceError || buildError || candidate) throw new Error('Model changed; read the current meshState context again')
      if ((value.operation === 'parameters') !== (format === 'javascript')) throw new Error('Parameter controls require a JavaScript model; deformation controls require a USD')
      state.analog = { ...normalizeShape(value), id: randomUUID(), frozen: false, freezeRequested: false, rendered: false, editRevision: 0 }
      if (state.analog.operation === 'cut') state.highlight = null
      return state.analog
    },
    shapeFeedback(value) {
      const shape = state.analog
      if (!shape || value.id !== shape.id || value.url !== state.url || shape.frozen) return false
      if (value.status === 'viewer_hidden' || value.status === 'render_failed') {
        if (value.status === 'render_failed' && (typeof value.error !== 'string' || !value.error)) throw new Error('Report the control rendering error')
        shape.rendered = false
        shape.error = { kind: value.status, message: value.status === 'render_failed' ? value.error.slice(0, 2000) : 'Bring Rumi to the foreground to show the controls.' }
        return true
      }
      if (value.status === 'adjusted' || value.status === 'frozen') {
        if (!Number.isSafeInteger(value.sequence) || value.sequence <= shape.editRevision) return false
        if (value.status === 'frozen' && !shape.freezeRequested) throw new Error('Freeze was not requested')
        const values = controlValues(shape, value.values)
        if (!['parameters', 'fields', 'surface'].includes(shape.operation)) normalizeValues(values)
        shape.values = values
        shape.editRevision = value.sequence
        if (value.status === 'frozen') { shape.frozen = true; state.highlight = null }
      } else if (value.status !== 'rendered') throw new Error('Unknown shape feedback')
      shape.rendered = true
      shape.error = null
      return true
    },
    requestShapeFreeze(id) { if (id !== state.analog?.id || !state.analog.rendered) throw new Error('Read the rendered controls first'); state.analog.freezeRequested = true },
    freezeShape(id) {
      if (id !== state.analog?.id || !state.analog.rendered || !state.analog.frozen || sourceError || buildError || candidate) throw new Error('Read the rendered shape controls before applying')
      state.analog.frozen = true
      return { ...state.analog, source: state.path, sourceHash: state.contentHash }
    },
    clearShape(id) { if (id !== state.analog?.id) throw new Error('Shape controls changed'); state.analog = null; state.highlight = null },
    async saveParameters(id) {
      if (format !== 'javascript' || state.analog?.operation !== 'parameters' || state.analog.id !== id || !state.analog.frozen) throw new Error('Freeze parameter controls before saving')
      if (state.analog.finish === 'cad' || state.analog.finish === 'blender') throw new Error('This preview must be finished in the CAD source using its frozen recipe')
      const values = { ...state.parameters, ...controlValues(state.analog, state.analog.values) }
      if ((await scan()).hash !== state.contentHash || !inside(await realpath(workspace), await realpath(root))) throw new Error('Model changed before parameter save')
      const temporary = resolve(root, `.rumi-parameters-${randomUUID()}.tmp`)
      await writeFile(temporary, JSON.stringify(values)+'\n', { mode: 0o600, flag: 'wx' })
      try { await rename(temporary, resolve(root, '.rumi-parameters.json')) }
      finally { await rm(temporary, { force: true }) }
      await update(true)
      if (sourceError) throw new Error(sourceError.message)
      return { parameters: { ...state.parameters }, revision: state.revision }
    },
    camera(value) { state.camera = { ...value, id: randomUUID() } },
    feedback(value) {
      if (!applyFeedback(state, value)) return false
      buildError = state.error
      return true
    },
    dispose,
  }
}
