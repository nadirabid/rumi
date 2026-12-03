/** Mechanics and acceptance tools run the host's own cheap stages first and bind every result to its revision. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { normalizePlacement } from '../viewer/transform.js'
import { encodeStl } from '../viewer/stl.js'
import { createValidation } from '../viewer/validation.js'
import { registerValidationTools } from '../viewer/validation-tools.js'
import { summarizeValidationReport, summarizeValidationState } from '../viewer/validation-summary.js'
import { preserveMovement, validationState } from '../viewer/validation-state.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { MockAdapter, textResponse, toolCallResponse } from '../../../../../packages/core/agent-loop/tests/mock-adapter.ts'
import * as mechanicalWorkflow from '../bullet/workflow.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })
const path = 'models/car/model.usda'
const intent = { assembly: { connections: [] }, motionKeys: ['door'], motionRanges: [{ key: 'door', range: [0, 90] }] }
const report = { version: 1, status: 'passed', checks: [], intent, printReady: false }
const mechanicalReport = { ...report, mechanics: { status: 'needs_repair', connections: [] } }
const mechanics = { version: 2, status: 'passed', assemblyVerified: true, coverage: { complete: true },
  checks: Array<object>(), connections: Array<object>(), printReady: false }
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'rumi-validation-test-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const owner = new Context()
  cleanup.push(() => owner.fiber.dispose())
  const listeners = new Map<string, Function>(), routes = new Set<string>()
  const releaseRoute = vi.fn(async (_path: string) => {})
  const ctx = { effect: owner.effect.bind(owner), on: (name: string, fn: Function) => listeners.set(name, fn),
    connection: { fetch: { register: (route: { path: string }) => {
      routes.add(route.path)
      return async () => { await releaseRoute(route.path); routes.delete(route.path) }
    } } } }
  const run = vi.fn(async (_config, _input, _signal, stage) => stage === 'prepare'
    ? { ...structuredClone(report),
        stageReports: { assembly: structuredClone(report), geometry: structuredClone(report), fit: structuredClone(report) },
        preparedGeometry: { bodies: [], assembly: intent.assembly } }
    : { ...structuredClone(report),
        ...(stage === 'fit' ? { preparedGeometry: { bodies: [], assembly: intent.assembly } } : {}) })
  const bullet = vi.fn(async (_config: object, _geometry: object, _signal: AbortSignal) => structuredClone(mechanics))
  const config = { validation: {}, mechanics: {}, validationTimeoutMs: 1000, mechanicsTimeoutMs: 1000, validationStateDirectory: join(root, 'validation-state') }
  const scene: {
    selectedModel: string | null
    sourceHash?: string
    transform: ReturnType<typeof normalizePlacement>
    volume: { x: number; y: number; z: number } | null
    meshes: never[]
  } = { selectedModel: null, transform: normalizePlacement(), volume: null, meshes: [] }
  const options = { run, bullet, notify: () => {}, view: () => scene }
  const validation = createValidation(ctx, config, options)
  cleanup.push(() => validation.dispose())
  await mkdir(join(root, 'models/car'), { recursive: true })
  await writeFile(join(root, path), '#usda 1.0\n# revision 0\n')
  const call = (stage: string, args: object = { path }, signal = new AbortController().signal) => validation.execute('a', root, stage, args, signal)
  /** Scan the project through a stale acceptance and return the current revision's receipt. */
  const receipt = async () => {
    await call('accept', { path, fingerprint: 'unknown' })
    const { path: modelPath, fingerprint } = validation.read('a').models[0]
    return { path: modelPath, fingerprint }
  }
  return { root, ctx, config, options, validation, run, bullet, call, receipt, listeners, scene, routes, releaseRoute }
}

it('never starts checks or repairs on project open or turn completion', async () => {
  const f = await fixture()
  await f.validation.restore('a', f.root, path)
  f.listeners.get('session/event')?.({ id: 'a', header: { cwd: f.root } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  expect(f.run).not.toHaveBeenCalled()
  expect(f.bullet).not.toHaveBeenCalled()
  expect(f.validation.requests('a')).toEqual([])
  expect(f.listeners.has('agent/status')).toBe(false)
})

it('runs missing cheap checks before Bullet, caches each stage and accepts the returned fingerprint', async () => {
  const f = await fixture(), receipt = await f.receipt()
  expect(await f.call('accept', receipt)).toMatchObject({ code: 'prerequisite_required' })
  expect(f.run).not.toHaveBeenCalled()
  expect(await f.call('mechanics')).toMatchObject({ path, fingerprint: receipt.fingerprint, stage: 'mechanics', status: 'passed', cached: false })
  expect(f.run.mock.calls.map(call => call[3])).toEqual(['prepare'])
  expect(f.bullet).toHaveBeenCalledTimes(1)
  expect(await f.call('mechanics')).toMatchObject({ cached: true, fingerprint: receipt.fingerprint })
  expect(f.run).toHaveBeenCalledTimes(1)
  expect(f.bullet).toHaveBeenCalledTimes(1)
  expect(await f.call('accept', receipt)).toMatchObject({ status: 'accepted', printReady: false })
  expect(f.validation.presentation('a', path)).not.toBeNull()
})

it('restores accepted history without rechecking and retains it after a failed revision', async () => {
  const f = await fixture()
  const receipt = await f.receipt()
  await f.call('mechanics')
  await f.call('accept', receipt)
  const accepted = f.validation.presentation('a', path)
  await writeFile(join(f.root, path), '#usda 1.0\n# revision failed\n')
  f.run.mockImplementation(async () => ({ ...structuredClone(report), status: 'needs_repair', checks: [{ code: 'intersecting_faces', severity: 'error', count: 1 }] }))
  expect(await f.call('mechanics')).toMatchObject({ status: 'blocked', code: 'blocking_findings' })
  expect(f.validation.presentation('a', path).contentHash).toBe(accepted.contentHash)
  await f.validation.dispose()
  const restored = createValidation(f.ctx, f.config, f.options)
  cleanup.push(() => restored.dispose())
  const calls = f.run.mock.calls.length
  await restored.restore('a', f.root, path)
  expect(restored.presentation('a', path).contentHash).toBe(accepted.contentHash)
  expect(f.run).toHaveBeenCalledTimes(calls)
  expect(restored.read('a').models[0].completedStages).toEqual([])
})

it('rejects acceptance of earlier revisions and never reuses their reports', async () => {
  const f = await fixture(), receipt = await f.receipt()
  await f.call('mechanics')
  await writeFile(join(f.root, path), '#usda 1.0\n# revision 1\n')
  expect(await f.call('accept', receipt)).toMatchObject({ code: 'stale_revision' })
  const next = await f.receipt()
  expect(next.fingerprint).not.toBe(receipt.fingerprint)
  expect(f.validation.read('a').models[0].completedStages).toEqual([])
  expect(await f.call('accept', next)).toMatchObject({ code: 'prerequisite_required' })
  expect(f.bullet).toHaveBeenCalledTimes(1)
})

it('stops at the first blocking stage without Bullet, keeping findings and cached stages', async () => {
  const f = await fixture()
  const geometry = { ...structuredClone(report), status: 'needs_repair', checks: [{ code: 'intersecting_faces', severity: 'error', count: 2 }] }
  f.run.mockImplementation(async (_config, _input, _signal, stage) => stage === 'prepare'
    ? { ...structuredClone(geometry), stageReports: { assembly: structuredClone(report), geometry: structuredClone(geometry) } }
    : stage === 'geometry' ? structuredClone(geometry) : structuredClone(report))
  const blocked = await f.call('mechanics')
  expect(blocked).toMatchObject({ path, stage: 'geometry', status: 'blocked', code: 'blocking_findings', bulletStarted: false })
  expect(blocked.fingerprint).toEqual(expect.any(String))
  expect(blocked.report.checks).toContainEqual({ code: 'intersecting_faces', severity: 'error', count: 2 })
  expect(f.run.mock.calls.map(call => call[3])).toEqual(['prepare'])
  expect(await f.call('mechanics')).toMatchObject({ stage: 'geometry', code: 'blocking_findings' })
  expect(f.run).toHaveBeenCalledTimes(1)
  expect(f.bullet).not.toHaveBeenCalled()
  expect(f.validation.read('a').models[0].report.checks).toContainEqual({ code: 'intersecting_faces', severity: 'error', count: 2 })
})

it('falls back to sequential cheap stages when a custom runner omits stageReports', async () => {
  const f = await fixture()
  f.run.mockImplementation(async (_config, _input, _signal, stage) => ({ ...structuredClone(report),
    ...(stage === 'fit' ? { preparedGeometry: { bodies: [], assembly: intent.assembly } } : {}) }))
  expect(await f.call('mechanics')).toMatchObject({ stage: 'mechanics', status: 'passed' })
  expect(f.run.mock.calls.map(call => call[3])).toEqual(['prepare', 'geometry', 'fit'])
  expect(f.bullet).toHaveBeenCalledTimes(1)
})

it('rejects stale results when source changes while a check runs', async () => {
  const f = await fixture()
  let finish!: (value: typeof report) => void
  f.run.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  const pending = f.call('mechanics')
  await expect.poll(() => f.run.mock.calls.length).toBe(1)
  await writeFile(join(f.root, path), '#usda 1.0\n# revision 2\n')
  finish(structuredClone(report))
  expect(await pending).toMatchObject({ code: 'stale_revision' })
  expect(f.validation.read('a').models[0].completedStages).toEqual([])
})

it('cancels active work on disposal and waits for its settlement', async () => {
  const f = await fixture()
  f.run.mockImplementation((_config, _input, signal) => new Promise<typeof mechanics>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true })
  }))
  const pending = f.call('mechanics')
  const rejected = expect(pending).rejects.toThrow('Cancelled')
  await expect.poll(() => f.run.mock.calls.length).toBe(1)
  expect(await f.call('mechanics')).toMatchObject({ code: 'validation_busy' })
  await f.validation.dispose()
  await rejected
  expect(f.validation.read('a').models).toEqual([])
})

it('retains unavailable failures without treating them as completed stages', async () => {
  const f = await fixture()
  f.run.mockRejectedValue(new Error('Missing CAD runtime'))
  await expect(f.call('mechanics')).rejects.toThrow('Missing CAD runtime')
  expect(f.validation.read('a').models[0]).toMatchObject({ status: 'unavailable', completedStages: [], error: 'Missing CAD runtime' })
})

it('preserves required movement across restart and blocks narrowed declarations', async () => {
  const f = await fixture()
  await f.call('mechanics')
  await f.validation.dispose()
  const next = createValidation(f.ctx, f.config, f.options)
  cleanup.push(() => next.dispose())
  f.run.mockImplementation(async () => ({ ...structuredClone(report), intent: { ...intent, motionRanges: [{ key: 'door', range: [0, 45] }] } }))
  await writeFile(join(f.root, path), '#usda 1.0\n# narrowed\n')
  const result = await next.execute('a', f.root, 'mechanics', { path }, new AbortController().signal)
  expect(result.report.checks).toContainEqual(expect.objectContaining({ code: 'required_movement_removed' }))
  expect(result).toMatchObject({ stage: 'assembly', status: 'blocked', code: 'blocking_findings' })
  expect(result.report.status).toBe('needs_repair')
})

it('fails closed on corrupt durable state', async () => {
  const f = await fixture(), receipt = await f.receipt()
  await f.call('mechanics')
  const [key] = await readdir(f.config.validationStateDirectory)
  await writeFile(join(f.config.validationStateDirectory, key!, 'state.json'), '{')
  await expect(f.call('mechanics')).resolves.toMatchObject({ cached: true })
  await expect(f.call('accept', receipt)).rejects.toThrow()
  expect(f.validation.presentation('a', path)).toBeNull()
})

it('does not accept incomplete mechanical coverage', async () => {
  const f = await fixture()
  f.bullet.mockResolvedValue({ ...mechanics, coverage: { complete: false } })
  const { fingerprint } = await f.call('mechanics')
  expect(await f.call('accept', { path, fingerprint })).toMatchObject({ code: 'mechanics_required' })
})

it('checks legacy renderer exports only through the tool and cancels pending requests', async () => {
  const f = await fixture(), legacy = { path: 'models/car/model.js' }
  await rm(join(f.root, path))
  await writeFile(join(f.root, legacy.path), 'export function build() {}')
  const abort = new AbortController()
  const pending = f.call('mechanics', legacy, abort.signal)
  const rejected = expect(pending).rejects.toThrow()
  await expect.poll(() => f.validation.requests('a').length).toBe(1)
  const request = f.validation.requests('a')[0]
  const bytes = new Uint8Array(encodeStl(new Float32Array([0,0,0,1,0,0,0,1,0])))
  expect(f.validation.submit('other', request.id, bytes, null)).toBe(false)
  expect(() => f.validation.submit('a', request.id, new Uint8Array(), null)).toThrow()
  abort.abort()
  await rejected
  expect(f.validation.submit('a', request.id, bytes, null)).toBe(false)
  const retry = f.call('mechanics', legacy)
  await expect.poll(() => f.validation.requests('a').length).toBe(1)
  f.validation.submit('a', f.validation.requests('a')[0].id, bytes, null)
  expect(await retry).toMatchObject({ status: 'passed' })
})

it('discovers every model and invalidates printer or placement changes before acceptance', async () => {
  const f = await fixture()
  await mkdir(join(f.root, 'models/second'))
  await writeFile(join(f.root, 'models/second/model.usda'), '#usda 1.0\n# second model\n')
  const view = { selectedModel: path, transform: normalizePlacement(), sourceHash: '', volume: null, meshes: [] }
  const validator = createValidation(f.ctx, f.config, { ...f.options, view: () => view })
  cleanup.push(() => validator.dispose())
  const call = (stage: string, args: object) => validator.execute('b', f.root, stage, args, new AbortController().signal)
  const first = await call('mechanics', { path })
  expect(validator.read('b').models).toHaveLength(2)
  view.transform = normalizePlacement({ scale: 2 })
  expect(await call('accept', first)).toMatchObject({ code: 'stale_revision' })
  expect(f.bullet).toHaveBeenCalledTimes(1)
  const second = await call('mechanics', { path })
  expect(second.fingerprint).not.toBe(first.fingerprint)
  expect(f.bullet).toHaveBeenCalledTimes(2)
})

it('records explicit validation tools and their results within one agent turn', async () => {
  const f = await fixture(), ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(mechanicalWorkflow)
  const harness = await mountAgentLoopTestHarness(ctx)
  const receipt = await f.receipt()
  registerValidationTools(ctx, defineTool, f.validation, f.config)
  const adapter = new MockAdapter([
    toolCallResponse('mechanics', 'validation_mechanics', { path }),
    toolCallResponse('accept', 'validation_accept', { path, fingerprint: receipt.fingerprint }),
    textResponse('The checks passed for this revision.'),
  ])
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], adapter))
  const agent = await harness.create(SessionId('explicit-validation'), { provider: 'mock', model: 'mock' }, { cwd: f.root })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the car.' }] }))
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  expect(events.filter(event => event.type === 'turn/end')).toHaveLength(1)
  const recorded = events.flatMap(event => event.type === 'tool/result'
    ? event.data.message.content.flatMap(block => block.type === 'text' ? [JSON.parse(block.text)] : []) : [])
  expect(recorded.map(value => ({
    stage: value.stage ?? value.status, status: value.status, printReady: value.printReady,
  }))).toMatchSnapshot()
  expect(recorded[0].sourceHash).toBe(f.validation.read(agent.session.id).models[0].sourceHash)
  expect(recorded.at(-1)?.status).toBe('accepted')
  expect(adapter.requests[0]!.tools?.map(tool => tool.name).filter(name => name.startsWith('validation_')).sort())
    .toEqual(['validation_accept', 'validation_mechanics'])
  const prompt = adapter.requests[0]!.messages.filter(message => message.role === 'system')
    .flatMap(message => message.content.flatMap(block => block.type === 'text' ? block.text.split('\n') : []))
    .find(line => line.startsWith('For multi-part or movable prints'))
  expect(prompt).toMatchSnapshot('explicit validation instructions')
  expect(events.filter(event => event.type === 'user/message' && String(event.data.source.kind) === 'print-validation')).toHaveLength(0)
})

it('returns the colliding parts and contact location to the model', async () => {
  const f = await fixture(), ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const harness = await mountAgentLoopTestHarness(ctx)
  const details = { code: 'excessive_penetration', status: 'needs_repair', kind: 'movement', maxPenetrationMm: 0.23,
    collision: { parts: ['door', 'fender'], positionMm: [12, -4, 8] } }
  const finding = { code: details.code, connection: 'hinge', severity: 'error', count: 1, details }
  f.bullet.mockResolvedValue({ ...mechanics, status: 'needs_repair', assemblyVerified: false, coverage: { complete: false },
    checks: [finding], connections: [{ id: 'hinge', parent: 'body', child: 'door', kind: 'revolute',
      probes: [{ status: 'passed', kind: 'rest' }, details] }] })
  registerValidationTools(ctx, defineTool, f.validation, f.config)
  const adapter = new MockAdapter([toolCallResponse('mechanics', 'validation_mechanics', { path }), textResponse('The door hit the fender.')])
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], adapter))
  const agent = await harness.create(SessionId('collision-validation'), { provider: 'mock', model: 'mock' }, { cwd: f.root })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the car.' }] }))
  await agent.whenIdle()

  const result = adapter.requests[1]?.messages.find(message => message.role === 'tool')?.content[0]
  expect(result?.type).toBe('text')
  const payload = JSON.parse(result?.type === 'text' ? result.text : '')
  expect(payload).toMatchObject({ status: 'needs_repair', report: { checks: [finding],
    connections: [{ probes: [details], probeCounts: { passed: 1, needs_repair: 1, review: 0 } }] } })
  const validation = summarizeValidationState(f.validation.read(agent.session.id))
  expect(validation.models[0].report.mechanics.checks).toEqual(payload.report.checks)
  expect(payload.report.checks[0].details.collision).toMatchInlineSnapshot(`
    {
      "parts": [
        "door",
        "fender",
      ],
      "positionMm": [
        12,
        -4,
        8,
      ],
    }
  `)
})

it('preserves canonical control limits and connection travel across saved poses and restart', async () => {
  const f = await fixture()
  const state = validationState(join(f.root, 'required'), f.root, 'models/car/model.js')
  const intent = (range: number[], origin?: number) => ({ motionKeys: ['door'], motionRanges: [{ key: 'door', range, origin }],
    assembly: { connections: [{ id: 'hinge', kind: 'revolute', range }] } })
  const initial = preserveMovement({ movements: [] }, intent([0, 100], 0))
  await state.write(initial.required, null)
  const restarted = validationState(join(f.root, 'required'), f.root, 'models/car/model.js')
  const saved = await restarted.read()
  const changedPose = preserveMovement(saved.required, intent([-30, 70], 30))
  expect(changedPose.checks).toEqual([])
  expect(changedPose.required.movements).toContainEqual({ type: 'control', id: 'door', range: [0, 100], absolute: true })
  const reduced = preserveMovement(changedPose.required, intent([-30, 40], 30))
  expect(reduced.checks).toHaveLength(2)
  expect(preserveMovement(changedPose.required, intent([100, 200], 0)).checks).toHaveLength(1)
  expect(preserveMovement(changedPose.required, intent([-30, 70])).checks).toHaveLength(1)
  expect(preserveMovement(changedPose.required, { motionKeys: [], motionRanges: [], assembly: null }).checks).toHaveLength(2)
})

it('compacts successful probes for tool reports and trims context snapshots without losing errors', () => {
  const full = {
    ...mechanicalReport,
    checks: [
      { code: 'overhangs', severity: 'warning', count: 5, details: { parts: [{ part: 'Body', faces: [1, 2, 3] }] } },
      { code: 'excessive_penetration', severity: 'error', count: 1, details: { maxPenetrationMm: 0.23 } },
      { code: 'thin_faces', severity: 'warning', count: 0 },
    ],
    mechanics: {
      ...mechanicalReport.mechanics,
      policy: { maxTotalSteps: 2000000 },
      coverage: { complete: false, parts: ['Body', 'Wheel'], connections: ['axle'], assemblySteps: ['Wheel'] },
      connections: [
        { id: 'axle', probes: [{ status: 'passed', kind: 'retention' }] },
        {
          id: 'wheel',
          probes: [
            ...Array.from({ length: 1000 }, () => ({ status: 'passed', kind: 'retention' })),
            { status: 'needs_repair', code: 'excessive_penetration', maxPenetrationMm: 0.23 },
            { status: 'review', code: 'probe_budget_exhausted' },
          ],
        },
      ],
    },
  }
  const toolReport = summarizeValidationReport(full)
  expect(toolReport.mechanics.coverage).toEqual(full.mechanics.coverage)
  expect(toolReport.mechanics.policy).toEqual(full.mechanics.policy)
  expect(toolReport.mechanics.connections[1]).toEqual({
    id: 'wheel',
    probeCounts: { passed: 1000, needs_repair: 1, review: 1 },
    probes: full.mechanics.connections[1].probes.slice(-2),
  })

  const state = { models: [{ path: 'models/car/model.usda', status: 'changed', report: full, previousReport: full }] }
  const summary = summarizeValidationState(state)
  const ctxReport = summary.models[0].report
  expect(summary.models[0].previousReport).toBeNull()
  expect(ctxReport.checks).toEqual([
    { code: 'overhangs', severity: 'warning', count: 5 },
    { code: 'excessive_penetration', severity: 'error', count: 1, details: { maxPenetrationMm: 0.23 } },
  ])
  expect(ctxReport.mechanics.policy).toBeUndefined()
  expect(ctxReport.mechanics.coverage).toEqual({ complete: false, partCount: 2, verifiedConnections: 1, verifiedAssemblySteps: 1 })
  expect(ctxReport.mechanics.passedConnections).toBe(1)
  expect(ctxReport.mechanics.connections).toEqual([{
    id: 'wheel',
    probeCounts: { passed: 1000, needs_repair: 1, review: 1 },
    probes: full.mechanics.connections[1].probes.slice(-2),
  }])

  const fallback = summarizeValidationState({ models: [{ path: 'models/car/model.usda', status: 'changed', report: null, previousReport: full }] })
  expect(fallback.models[0].report).toBeNull()
  expect(fallback.models[0].previousReport.mechanics.passedConnections).toBe(1)
  expect(full.mechanics.connections[1].probes).toHaveLength(1002)
  expect(JSON.stringify(summary).length).toBeLessThan(JSON.stringify(state).length / 20)
})


it('keeps viewer refreshes read-only across revisions and printer settings', async () => {
  const f = await fixture()
  await f.receipt()
  Object.assign(f.scene, { selectedModel: path, sourceHash: f.validation.read('a').models[0].sourceHash })
  await f.validation.refresh('a', f.root)
  await f.validation.refresh('a', f.root)
  f.scene.volume = { x: 100, y: 100, z: 100 }
  await f.validation.refresh('a', f.root)
  expect(f.run).not.toHaveBeenCalled()
  expect(f.bullet).not.toHaveBeenCalled()
  const { status, completedStages, report, acceptedFingerprint } = f.validation.read('a').models[0]
  expect({ status, completedStages, report, acceptedFingerprint }).toMatchInlineSnapshot(`
    {
      "acceptedFingerprint": null,
      "completedStages": [],
      "report": null,
      "status": "changed",
    }
  `)
})

it('keeps explicit failures visible without retrying on viewer refresh', async () => {
  const f = await fixture()
  await f.receipt()
  Object.assign(f.scene, { selectedModel: path, sourceHash: f.validation.read('a').models[0].sourceHash })
  f.bullet.mockRejectedValueOnce(new Error('checker unavailable'))
  await expect(f.call('mechanics')).rejects.toThrow('checker unavailable')
  expect(f.validation.read('a').models[0].status).toBe('unavailable')
  await f.validation.refresh('a', f.root)
  expect(f.bullet).toHaveBeenCalledTimes(1)
  await f.call('mechanics')
  expect(f.validation.read('a').error).toBeNull()
  expect(f.bullet).toHaveBeenCalledTimes(2)
})

it('releases inactive validation routes and restores durable acceptance on reopening', async () => {
  const f = await fixture()
  const result = await f.call('mechanics')
  await f.call('accept', { path, fingerprint: result.fingerprint })
  expect(f.routes.size).toBeGreaterThan(0)
  await f.validation.release('a')
  expect(f.routes.size).toBe(0)
  expect(f.validation.read('a').models).toEqual([])
  Object.assign(f.scene, { selectedModel: path, sourceHash: result.sourceHash })
  await f.validation.refresh('a', f.root)
  const { fingerprint, sourceHash, acceptedFingerprint, status, report, completedStages } = f.validation.read('a').models[0]
  expect(fingerprint).toBe(result.fingerprint)
  expect(sourceHash).toBe(result.sourceHash)
  expect(acceptedFingerprint).toBe(fingerprint)
  expect({ status, report, completedStages }).toMatchInlineSnapshot(`
    {
      "completedStages": [],
      "report": null,
      "status": "passed",
    }
  `)
  f.scene.volume = { x: 200, y: 200, z: 200 }
  expect(f.validation.read('a').models[0].status).toBe('changed')
  f.scene.volume = null
  f.scene.sourceHash = 'edited model'
  expect(f.validation.read('a').models[0].status).toBe('changed')
  expect(f.run).toHaveBeenCalledTimes(1)
  expect(f.bullet).toHaveBeenCalledTimes(1)
})

it('retains active explicit validation until it settles before eviction', async () => {
  const f = await fixture(), started = Promise.withResolvers<void>(), finish = Promise.withResolvers<typeof mechanics>()
  f.bullet.mockImplementationOnce(async () => { started.resolve(); return finish.promise })
  const work = f.call('mechanics')
  try {
    await started.promise
    expect(f.validation.busy('a')).toBe(true)
    await f.validation.release('a')
    expect(f.validation.read('a').models).toHaveLength(1)
    expect(f.routes.size).toBeGreaterThan(0)
    finish.resolve(structuredClone(mechanics))
    expect(await work).toMatchObject({ status: 'passed' })
    expect(f.validation.busy('a')).toBe(false)
    await f.validation.release('a')
    expect(f.routes.size).toBe(0)
  } finally { finish.resolve(structuredClone(mechanics)); await work }
})


it('does not resurrect an evicted model when its pending restore fails', async () => {
  const f = await fixture()
  await f.call('mechanics')
  await f.validation.release('a')
  const [key] = await readdir(f.config.validationStateDirectory)
  await writeFile(join(f.config.validationStateDirectory, key, 'state.json'), 'invalid')
  const restoring = f.validation.restore('a', f.root, path)
  const releasing = f.validation.release('a')
  await Promise.all([restoring, releasing])
  expect(f.validation.read('a').models).toEqual([])
  expect(f.validation.read('a').error).toBeNull()
})

it('keeps reopened state separate from an evicted restore and drains route releases on shutdown', async () => {
  const f = await fixture()
  const result = await f.call('mechanics')
  await f.call('accept', { path, fingerprint: result.fingerprint })
  await f.validation.release('a')
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  f.releaseRoute.mockImplementation(async () => { started.resolve(); await finish.promise })
  const oldRestore = f.validation.restore('a', f.root, path)
  const releasing = f.validation.release('a')
  const reopened = f.validation.restore('a', f.root, path)
  let stopped = false
  try {
    await Promise.all([oldRestore, reopened, started.promise])
    expect(f.validation.read('a').models[0].acceptedFingerprint).toBe(result.fingerprint)
    const stopping = f.validation.dispose().then(() => { stopped = true })
    await Promise.resolve()
    expect(stopped).toBe(false)
    finish.resolve()
    await Promise.all([releasing, stopping])
    expect(f.routes.size).toBe(0)
  } finally { finish.resolve(); await releasing }
})

it('flags repeated validation_mechanics retention/interference ping-pong loops and resets on pass', async () => {
  const f = await fixture()
  const conns = [{ id: 'FrontClipSnap', parent: 'Frame', child: 'FrontSnapClip', kind: 'fixed', probes: [] }]
  const failUnretained = () => ({
    ...structuredClone(mechanics),
    status: 'needs_repair',
    assemblyVerified: false,
    connections: conns,
    checks: [{ code: 'unretained_part', connection: 'FrontClipSnap', count: 1, severity: 'error', details: {} }],
  })
  const failPenetration = () => ({
    ...structuredClone(mechanics),
    status: 'needs_repair',
    assemblyVerified: false,
    connections: conns,
    checks: [{
      code: 'excessive_penetration', connection: '', count: 1, severity: 'error',
      details: { kind: 'rest', collision: { parts: ['Frame', 'FrontSnapClip'] } },
    }],
  })

  f.bullet
    .mockImplementationOnce(async () => failUnretained())
    .mockImplementationOnce(async () => failPenetration())
    .mockImplementationOnce(async () => failUnretained())
    .mockImplementationOnce(async () => structuredClone(mechanics))
    .mockImplementationOnce(async () => failUnretained())

  await writeFile(join(f.root, path), '#usda 1.0\n# attempt 1\n')
  const r1 = await f.call('mechanics')
  expect(r1.loopDetected).toBeUndefined()

  await writeFile(join(f.root, path), '#usda 1.0\n# attempt 2\n')
  const r2 = await f.call('mechanics')
  expect(r2.loopDetected).toBeUndefined()

  await writeFile(join(f.root, path), '#usda 1.0\n# attempt 3\n')
  const r3 = await f.call('mechanics')
  expect(r3.loopDetected).toMatchObject({
    target: 'Frame <-> FrontSnapClip',
    consecutiveFailures: 3,
    pingPong: true,
  })
  expect(r3.loopDetected.guidance).toContain('Stop micro-tuning')

  await writeFile(join(f.root, path), '#usda 1.0\n# attempt 4 pass\n')
  const r4 = await f.call('mechanics')
  expect(r4.status).toBe('passed')
  expect(r4.loopDetected).toBeUndefined()

  await writeFile(join(f.root, path), '#usda 1.0\n# attempt 5 fresh failure\n')
  const r5 = await f.call('mechanics')
  expect(r5.loopDetected).toBeUndefined()
})

it('retires explicitly removed movements with a reason while preserving unretired requirements', async () => {
  const f = await fixture()
  const mockWithIntent = (nextIntent: object) => {
    const rep = { ...structuredClone(report), intent: nextIntent }
    f.run.mockImplementation(async (_config, _input, _signal, stage) => stage === 'prepare'
      ? { ...structuredClone(rep),
          stageReports: { assembly: structuredClone(rep), geometry: structuredClone(rep), fit: structuredClone(rep) },
          preparedGeometry: { bodies: [], assembly: (nextIntent as { assembly: object }).assembly } }
      : { ...structuredClone(rep),
          ...(stage === 'fit' ? { preparedGeometry: { bodies: [], assembly: (nextIntent as { assembly: object }).assembly } } : {}) })
  }
  const dualIntent = {
    motionKeys: ['door', 'steer'],
    motionRanges: [
      { key: 'door', range: [0, 90] },
      { key: 'steer', range: [-18, 18] },
    ],
    assembly: {
      connections: [
        { id: 'DoorHinge', kind: 'revolute', range: [0, 90] },
        { id: 'SteerShaft', kind: 'revolute', range: [-18, 18] },
      ],
    },
  }
  mockWithIntent(dualIntent)
  expect(await f.call('mechanics')).toMatchObject({ status: 'passed' })

  // Removing doors without retiring blocks at assembly.
  const steerOnlyIntent = {
    motionKeys: ['steer'],
    motionRanges: [{ key: 'steer', range: [-18, 18] }],
    assembly: { connections: [{ id: 'SteerShaft', kind: 'revolute', range: [-18, 18] }] },
  }
  mockWithIntent(steerOnlyIntent)
  await writeFile(join(f.root, path), '#usda 1.0\n# doors removed\n')
  const blocked = await f.call('mechanics')
  expect(blocked).toMatchObject({ stage: 'assembly', status: 'blocked', code: 'blocking_findings', bulletStarted: false })
  expect(blocked.report.checks.map((c: { details: { id: string } }) => c.details.id)).toEqual(expect.arrayContaining(['door', 'DoorHinge']))

  // Missing reason or empty list is rejected without mutating saved requirements.
  expect(await f.call('mechanics', { path, retireMovements: ['door', 'DoorHinge'] })).toMatchObject({ status: 'blocked', code: 'invalid_retire_request' })
  expect(await f.call('mechanics', { path, retireMovements: [], retireReason: 'User removed doors' })).toMatchObject({ status: 'blocked', code: 'invalid_retire_request' })
  expect(await f.call('mechanics', { path, retireReason: 'User removed doors' })).toMatchObject({ status: 'blocked', code: 'invalid_retire_request' })

  // Retiring only one of the removed IDs still blocks on the remaining unretired ID.
  const partial = await f.call('mechanics', { path, retireMovements: ['door'], retireReason: 'User removed doors' })
  expect(partial).toMatchObject({ stage: 'assembly', status: 'blocked', code: 'blocking_findings', bulletStarted: false })
  expect(partial.retiredMovements).toEqual([expect.objectContaining({ type: 'control', id: 'door' })])
  expect(partial.report.checks).toEqual([expect.objectContaining({ code: 'required_movement_removed', details: expect.objectContaining({ id: 'DoorHinge' }) })])

  // Retiring DoorHinge unblocks assembly, runs Bullet, allows acceptance, and persists across restart.
  const passed = await f.call('mechanics', { path, retireMovements: ['connection:DoorHinge'], retireReason: 'User removed doors' })
  expect(passed).toMatchObject({ stage: 'mechanics', status: 'passed' })
  expect(passed.retiredMovements).toEqual([expect.objectContaining({ type: 'connection', id: 'DoorHinge' })])
  expect(await f.call('accept', { path, fingerprint: passed.fingerprint })).toMatchObject({ status: 'accepted' })

  // Unretired steering movement is still enforced after restart.
  await f.validation.dispose()
  const next = createValidation(f.ctx, f.config, f.options)
  cleanup.push(() => next.dispose())
  mockWithIntent({
    motionKeys: ['steer'],
    motionRanges: [{ key: 'steer', range: [-5, 5] }],
    assembly: { connections: [{ id: 'SteerShaft', kind: 'revolute', range: [-5, 5] }] },
  })
  await writeFile(join(f.root, path), '#usda 1.0\n# narrowed steer\n')
  const afterRestart = await next.execute('a', f.root, 'mechanics', { path }, new AbortController().signal)
  expect(afterRestart).toMatchObject({ stage: 'assembly', status: 'blocked', code: 'blocking_findings' })
  expect(afterRestart.report.checks.map((c: { details: { id: string } }) => c.details.id)).toEqual(expect.arrayContaining(['steer', 'SteerShaft']))
  expect(afterRestart.report.checks.map((c: { details: { id: string } }) => c.details.id)).not.toContain('DoorHinge')
})

it('persists blocking validation findings across restarts for matching revisions and clears them after passing', async () => {
  const f = await fixture()
  const interference = {
    ...structuredClone(mechanics),
    status: 'needs_repair',
    assemblyVerified: false,
    checks: [{
      code: 'assembly_path_interference',
      severity: 'error',
      count: 1,
      details: {
        part: 'SteeringAxle',
        kind: 'translate',
        offsetMm: [0, -15.5, -4.7],
        maxPenetrationMm: 0.2,
        collision: { parts: ['Frame', 'SteeringAxle'], positionMm: [0.46, -55.53, 32.66] },
      },
    }],
  }
  f.bullet.mockResolvedValueOnce(interference)
  const failed = await f.call('mechanics')
  expect(failed.status).toBe('needs_repair')
  await f.validation.dispose()

  // Restart validation on the same revision -> blocking findings restore without rerunning Bullet.
  Object.assign(f.scene, { selectedModel: path, sourceHash: failed.sourceHash })
  const restarted = createValidation(f.ctx, f.config, f.options)
  cleanup.push(() => restarted.dispose())
  await restarted.refresh('a', f.root)
  const restoredItem = restarted.read('a').models[0]
  expect(restoredItem.status).toBe('needs_repair')
  expect(restoredItem.completedStages).toEqual([])
  expect(restoredItem.report?.checks).toEqual([expect.objectContaining({ code: 'assembly_path_interference' })])

  // If the file changes on disk, restored findings demote cleanly to previousReport.
  f.scene.sourceHash = 'a'.repeat(64)
  const changedItem = restarted.read('a').models[0]
  expect(changedItem.status).toBe('changed')
  expect(changedItem.report).toBeNull()
  expect(changedItem.previousReport?.checks).toEqual([expect.objectContaining({ code: 'assembly_path_interference' })])

  // Once a later mechanics check passes, the persisted failure report clears so clean restarts stay clean.
  f.scene.sourceHash = failed.sourceHash
  const passed = await restarted.execute('a', f.root, 'mechanics', { path }, new AbortController().signal)
  expect(passed.status).toBe('passed')
  await restarted.dispose()
  const afterPass = createValidation(f.ctx, f.config, f.options)
  cleanup.push(() => afterPass.dispose())
  await afterPass.refresh('a', f.root)
  expect(afterPass.read('a').models[0].report).toBeNull()
})
