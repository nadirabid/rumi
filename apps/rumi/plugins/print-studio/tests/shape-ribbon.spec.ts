/** Shape ribbon catalog, Three.js procedural geometry, Sol streaming analyzer, and Live Voice sync tests. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  CATALOG_BY_ID,
  CATALOG_PROMPT_SUMMARY,
  expandPieceSpec,
  normalizeRibbonCard,
} from '../viewer/ribbon/catalog.js'
import * as THREE from 'three'
import { buildRibbonPieceGroup } from '../viewer/ribbon/geometry.js'
import { createRibbonMountVisuals } from '../viewer/viewport/ribbon-mounts.js'
import { extractMountingSurfaces } from '../viewer/viewport/mounting-surfaces.js'
import { createShapeRibbon } from '../viewer/ribbon/analyzer.js'
import {
  buildFallbackMounts,
  compactRegionsForPrompt,
  createCustomSurfaceMount,
  normalizeMountCandidate,
  sanitizeRegionSummaries,
} from '../viewer/ribbon/placement.js'
import { applyViewer } from '../viewer/host.js'
import { createLiveVoiceRegistry } from '../../live-voice/src/registry.js'

function mockStream(chunks: string[], onCall?: (req: Record<string, unknown>) => void) {
  return async function* (request: Record<string, unknown>) {
    onCall?.(request)
    for (const text of chunks) {
      if (request.signal && (request.signal as AbortSignal).aborted) return
      yield { type: 'text-delta', text }
    }
  }
}

describe('shape ribbon catalog and procedural geometry', () => {
  it('expands all 64 catalog presets and builds valid non-empty Three.js geometry', () => {
    expect(CATALOG_BY_ID.size).toBe(64)
    expect(CATALOG_PROMPT_SUMMARY.length).toBeGreaterThan(200)
    for (const [id] of CATALOG_BY_ID) {
      const card = normalizeRibbonCard({ label: id, preset: id, params: {} }, 1)
      expect(card, `preset ${id} failed normalization`).not.toBeNull()
      const ops = expandPieceSpec(card!.spec)
      expect(ops, `preset ${id} failed expansion`).not.toBeNull()
      const built = buildRibbonPieceGroup(card!.spec)
      expect(built, `preset ${id} failed Three.js geometry`).not.toBeNull()
      expect(built!.bounds.isEmpty(), `preset ${id} produced empty bounds`).toBe(false)
      built!.dispose()
    }
  })

  it('normalizes and builds all 5 dynamic custom CAD ops and rejects invalid LLM output', () => {
    const customSpecs = [
      { label: 'Vase', op: 'revolve', profile: [[0.1, -0.7], [0.6, 0], [0.25, 0.7]], arcDeg: 360 },
      { label: 'Bent pipe', op: 'sweep', path: [[0, 0, -0.7], [0, -0.5, 0], [0, 0, 0.7]], rStart: 0.16, hollow: true, section: 'oct' },
      { label: 'Wing', op: 'loft', sections: [{ z: -0.7, shape: 'airfoil', rx: 0.7, ry: 0.25 }, { z: 0.7, shape: 'airfoil', rx: 0.35, ry: 0.14 }] },
      { label: 'Shield', op: 'extrude', points: [[-0.6, 0.7], [0.6, 0.7], [0.5, -0.1], [0, -0.8], [-0.5, -0.1]], depth: 0.24 },
      {
        label: 'Twin horns',
        op: 'compose',
        children: [
          { op: 'sweep', path: [[0.2, 0, 0], [0.5, -0.3, 0.4], [0.4, -0.5, 0.8]], rStart: 0.18, rEnd: 0.04, mirror: 'x' },
        ],
      },
    ]
    for (let i = 0; i < customSpecs.length; i++) {
      const card = normalizeRibbonCard(customSpecs[i], i + 1)
      expect(card).not.toBeNull()
      const built = buildRibbonPieceGroup(card!.spec)
      expect(built).not.toBeNull()
      expect(built!.bounds.isEmpty()).toBe(false)
      built!.dispose()
    }

    // Invalid LLM cards must be rejected cleanly at the validation boundary.
    expect(normalizeRibbonCard(null, 1)).toBeNull()
    expect(normalizeRibbonCard({ label: 'Unknown', preset: 'does_not_exist' }, 1)).toBeNull()
    expect(normalizeRibbonCard({ label: 'Too short', op: 'revolve', profile: [[0.5, 0]] }, 1)).toBeNull()
    expect(normalizeRibbonCard({ label: 'Bad op', op: 'boolean_magic' }, 1)).toBeNull()
    expect(normalizeRibbonCard({ label: 'Empty compose', op: 'compose', children: [] }, 1)).toBeNull()
  })

  it('tracks mountWall metadata so ghost placement distinguishes wall vs base pieces', () => {
    const outward = buildRibbonPieceGroup({ kind: 'catalog', preset: 'arch_handle', params: { mountPlane: 'outward' } }, { ghost: true, showMountWall: false })
    expect(outward?.mountWall).toBe('outward')
    outward?.dispose()

    const box = buildRibbonPieceGroup({ kind: 'catalog', preset: 'box_block', params: {} }, { ghost: true, showMountWall: false })
    expect(box?.mountWall).toBeNull()
    box?.dispose()
  })
})

describe('shape ribbon streaming analyzer', () => {
  const ribbons: ReturnType<typeof createShapeRibbon>[] = []
  afterEach(() => {
    for (const r of ribbons.splice(0)) r.dispose()
    vi.useRealTimers()
  })

  const baseConfig = {
    enabled: true,
    provider: 'rumi-chatgpt',
    model: 'gpt-6.2-sol',
    fallbackProvider: 'rumi-baseten',
    fallbackModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast',
    debounceMs: 50,
    wordStride: 4,
    timeoutMs: 4000,
    maxCards: 5,
    maxOutputTokens: 700,
  }

  it('streams NDJSON cards incrementally, supports select/vary/dismiss, and exposes canonical ops', async () => {
    vi.useFakeTimers()
    const calls: Record<string, unknown>[] = []
    const onChange = vi.fn()
    const onSettled = vi.fn()
    const onSelect = vi.fn()

    const responses = [
      [
        '{"show":true,"topic":"Chest handles"}\n',
        '{"label":"Arch out","note":"Sticks out","preset":"arch_handle","params":{"edgeStyle":"round","mountPlane":"outward"}}\n',
        '{"label":"Faceted arch","note":"Minecraft-ish","preset":"arch_handle","params":{"edgeStyle":"chamfered","mountPlane":"outward"}}\n',
        '{"label":"Flat loop","note":"Flush on chest","preset":"arch_handle","params":{"edgeStyle":"round","mountPlane":"flat"}}\n',
      ],
      [
        '{"show":true,"topic":"Like Faceted arch"}\n',
        '{"label":"Wide faceted","preset":"arch_handle","params":{"edgeStyle":"chamfered","span":1.4}}\n',
        '{"label":"Blocky U-bar","preset":"u_handle","params":{"edgeStyle":"blocky","mountPlane":"outward"}}\n',
      ],
    ]
    let callIdx = 0
    const ctx = {
      llm: {
        prepareCall: vi.fn(async (cfg, _signal, adjust) => {
          const adjusted = adjust({ temperature: 0.4 }, { reasoning: { efforts: [{ id: 'low' }] } })
          return {
            config: { ...cfg, ...adjusted },
            stream: mockStream(responses[callIdx++] ?? [], req => calls.push(req)),
          }
        }),
      },
    }

    const ribbon = createShapeRibbon({ ctx, config: baseConfig, onChange, onSettled, onSelect })
    ribbons.push(ribbon)

    ribbon.ingestText('sess-1', 'add two arched handles sticking out of the chest', {
      source: 'voice',
      context: { modelName: 'El Toro Loco' },
    })
    await vi.runAllTimersAsync()

    expect(calls).toHaveLength(1)
    expect(calls[0]!.model).toBe('gpt-6.2-sol')
    expect(calls[0]!.reasoningEffort).toBe('low')
    expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(4)
    expect(onSettled).toHaveBeenCalledTimes(1)

    const snap = ribbon.read('sess-1')
    expect(snap?.open).toBe(true)
    expect(snap?.streaming).toBe(false)
    expect(snap?.topic).toBe('Chest handles')
    expect(snap?.cards.map(c => c.label)).toEqual(['Arch out', 'Faceted arch', 'Flat loop'])

    const secondId = snap!.cards[1]!.id
    const selected = ribbon.select('sess-1', secondId)
    expect(selected?.selectedId).toBe(secondId)
    expect(onSelect).toHaveBeenCalledTimes(1)

    const agentSummary = ribbon.agentSummary('sess-1')
    expect(agentSummary?.selectedCard?.index).toBe(2)
    expect(agentSummary?.selectedCard?.ops?.op).toBe('sweep')

    expect(ribbon.vary('sess-1', secondId, { modelName: 'El Toro Loco' })).toBe(true)
    await vi.runAllTimersAsync()
    expect(ribbon.read('sess-1')?.cards).toHaveLength(2)
    expect(ribbon.read('sess-1')?.topic).toBe('Like Faceted arch')

    expect(ribbon.dismiss('sess-1')).toBe(true)
    expect(ribbon.read('sess-1')).toBeNull()
    expect(ribbon.agentSummary('sess-1')).toBeNull()
  })

  it('fast-aborts without opening when the model returns {"show":false}', async () => {
    vi.useFakeTimers()
    const onChange = vi.fn()
    const onSettled = vi.fn()
    const ctx = {
      llm: {
        prepareCall: vi.fn(async cfg => ({
          config: cfg,
          stream: mockStream(['{"show":false}\n', '{"label":"Should be ignored","preset":"box"}\n']),
        })),
      },
    }
    const ribbon = createShapeRibbon({ ctx, config: baseConfig, onChange, onSettled })
    ribbons.push(ribbon)

    ribbon.ingestText('sess-2', 'that steering feels a bit stiff today')
    await vi.runAllTimersAsync()

    expect(ctx.llm.prepareCall).toHaveBeenCalledTimes(1)
    expect(ribbon.read('sess-2')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    expect(onSettled).not.toHaveBeenCalled()
  })

  it('lets the ribbon agent decide show/hide, avoids premature empty skeletons, and closes unselected cards on {"show":false}', async () => {
    vi.useFakeTimers()
    let call = 0
    const streams = [
      // 1. Bare show:true with no cards never opens empty skeletons.
      ['{"show":true,"topic":"Incomplete"}\n'],
      // 2. Real card opens the ribbon.
      [
        '{"show":true,"topic":"Front cage"}\n',
        '{"label":"Box Cage","preset":"box_block","params":{}}\n',
      ],
      // 3. Explicit show:false from the ribbon agent closes a stale unselected ribbon.
      ['{"show":false}\n'],
    ]
    const prepareCall = vi.fn(async cfg => ({
      config: cfg,
      stream: mockStream(streams[call++] ?? ['{"show":false}\n']),
    }))
    const ribbon = createShapeRibbon({ ctx: { llm: { prepareCall } }, config: baseConfig })
    ribbons.push(ribbon)

    ribbon.ingestText('sess-gate', 'why did you make the lower cradle rails disjoint?')
    await vi.runAllTimersAsync()
    expect(prepareCall).toHaveBeenCalledTimes(1)
    expect(ribbon.read('sess-gate')).toBeNull()

    ribbon.ingestText('sess-gate', 'add a protective cage around the front axle')
    await vi.runAllTimersAsync()
    expect(prepareCall).toHaveBeenCalledTimes(2)
    expect(ribbon.read('sess-gate')?.open).toBe(true)

    ribbon.ingestText('sess-gate', 'okay get rid of that front clip please')
    await vi.runAllTimersAsync()
    expect(prepareCall).toHaveBeenCalledTimes(3)
    expect(ribbon.read('sess-gate')).toBeNull()
  })

  it('falls back to Baseten Flash when ChatGPT Sol has no credential', async () => {
    vi.useFakeTimers()
    const providers: string[] = []
    const ctx = {
      llm: {
        prepareCall: vi.fn(async cfg => {
          providers.push(cfg.provider)
          if (cfg.provider === 'rumi-chatgpt') {
            const err = Object.assign(new Error('Missing credential for rumi-chatgpt'), { code: 'MISSING_CREDENTIAL' })
            throw err
          }
          return {
            config: cfg,
            stream: mockStream([
              '{"show":true,"topic":"Ramp door"}\n',
              '{"label":"Fold ramp","preset":"folding_ramp","params":{}}\n',
            ]),
          }
        }),
      },
    }
    const ribbon = createShapeRibbon({ ctx, config: baseConfig })
    ribbons.push(ribbon)

    ribbon.ingestText('sess-3', 'make a folding ramp at the back of the truck')
    await vi.runAllTimersAsync()

    expect(providers).toEqual(['rumi-chatgpt', 'rumi-baseten'])
    expect(ribbon.read('sess-3')?.model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast')
    expect(ribbon.read('sess-3')?.cards[0]?.jointsRecipe).toBe('K.pin_hinge+K.dovetail_slide')
  })

  it('locks only while selected, keeps regenerating when unselected, preserves cards on empty streams, supports back, and caches last 50 by name', async () => {
    vi.useFakeTimers()
    let callCount = 0
    const streams = [
      [
        '{"show":true,"topic":"Axle cage"}\n',
        '{"label":"Round Hoop","preset":"arch_handle","params":{"edgeStyle":"round"}}\n',
        '{"label":"Double Hoop","preset":"u_handle","params":{"edgeStyle":"chamfered"}}\n',
      ],
      // Empty show:true stream must NOT erase or close existing cards.
      ['{"show":true,"topic":"Broken"}\n'],
      // Follow-up when unselected replaces cards and pushes the prior set onto history.
      [
        '{"show":true,"topic":"Racing wing"}\n',
        '{"label":"Race Wing","preset":"spoiler_wing","params":{}}\n',
      ],
    ]
    const ctx = {
      llm: {
        prepareCall: vi.fn(async cfg => ({
          config: cfg,
          stream: mockStream(streams[callCount++] ?? []),
        })),
      },
    }
    const ribbon = createShapeRibbon({ ctx, config: baseConfig })
    ribbons.push(ribbon)

    ribbon.ingestText('sess-lock', 'add a protective cage around the front axle')
    await vi.runAllTimersAsync()
    expect(callCount).toBe(1)
    expect(ribbon.read('sess-lock')?.cards.map(c => c.label)).toEqual(['Round Hoop', 'Double Hoop'])

    // Selecting card #2 locks live regeneration while continuing to type.
    const secondId = ribbon.read('sess-lock')!.cards[1]!.id
    ribbon.select('sess-lock', secondId)
    ribbon.ingestText('sess-lock', 'put it around the front axle and make it thicker')
    await vi.runAllTimersAsync()
    expect(callCount).toBe(1)

    // Deselect -> live typing resumes immediately! Empty show:true stream keeps existing cards intact.
    ribbon.select('sess-lock', null)
    ribbon.ingestText('sess-lock', 'make something sturdy protecting the bumper area')
    await vi.runAllTimersAsync()
    expect(callCount).toBe(2)
    expect(ribbon.read('sess-lock')?.open).toBe(true)
    expect(ribbon.read('sess-lock')?.cards.map(c => c.label)).toEqual(['Round Hoop', 'Double Hoop'])

    // Next unselected refinement updates cards, enables back(), and keeps Double Hoop in the 50-piece cache.
    ribbon.ingestText('sess-lock', 'actually switch to a tall racing spoiler instead')
    await vi.runAllTimersAsync()
    expect(callCount).toBe(3)
    expect(ribbon.read('sess-lock')?.cards.map(c => c.label)).toEqual(['Race Wing'])
    expect(ribbon.read('sess-lock')?.canGoBack).toBe(true)

    // Name-matched lookup recovers Double Hoop's exact ops even after replacement.
    expect(ribbon.lookupRecent('sess-lock', 'double hoop')?.ops?.op).toBe('sweep')
    const matched = ribbon.agentSummary('sess-lock', 'actually build Double Hoop on the front')
    expect(matched?.matchedRecentCards?.map(c => c.label)).toEqual(['Double Hoop'])
    expect(matched?.matchedRecentCards?.[0]?.ops?.op).toBe('sweep')
    expect(matched?.recentNames).toContain('Double Hoop')

    // Back restores the previous card set.
    const restored = ribbon.back('sess-lock')
    expect(restored?.cards.map(c => c.label)).toEqual(['Round Hoop', 'Double Hoop'])
    expect(restored?.canGoBack).toBe(false)

    // Even after dismiss, querying a cached piece by name recovers its exact ops.
    ribbon.dismiss('sess-lock')
    expect(ribbon.agentSummary('sess-lock')).toBeNull()
    const afterDismiss = ribbon.agentSummary('sess-lock', 'bring back Double Hoop')
    expect(afterDismiss?.matchedRecentCards?.map(c => c.label)).toEqual(['Double Hoop'])
  })

  it('caps the per-session named card cache at 50 entries (LRU)', async () => {
    vi.useFakeTimers()
    let batch = 0
    const ctx = {
      llm: {
        prepareCall: vi.fn(async cfg => {
          const start = batch++ * 5
          const lines = ['{"show":true,"topic":"Batch"}\n']
          for (let i = 0; i < 5; i++) {
            lines.push(`{"label":"Piece ${start + i + 1}","preset":"box_block","params":{}}\n`)
          }
          return { config: cfg, stream: mockStream(lines) }
        }),
      },
    }
    const ribbon = createShapeRibbon({ ctx, config: baseConfig })
    ribbons.push(ribbon)

    for (let i = 0; i < 12; i++) {
      ribbon.ingestText('sess-lru', `generate completely new shape batch ${i + 1} please`)
      await vi.runAllTimersAsync()
    }
    expect(ribbon.read('sess-lru')?.recentCount).toBe(50)
    expect(ribbon.lookupRecent('sess-lru', 'Piece 1')).toBeNull()
    expect(ribbon.lookupRecent('sess-lru', 'Piece 11')).not.toBeNull()
    expect(ribbon.lookupRecent('sess-lru', 'Piece 60')).not.toBeNull()
  })
})

describe('live-voice registry shape ribbon hooks', () => {
  it('registers transcript delta & dispatch capture hooks and routes host thinking updates', async () => {
    const registry = createLiveVoiceRegistry()
    const thoughts: { sessionId: string; content: string }[] = []

    const onTranscriptDelta = vi.fn()
    const captureDispatch = vi.fn(async ({ sessionId }: { sessionId: string }) => [{ type: 'text', text: `dispatch:${sessionId}` }])
    const dispose = registry.register({
      id: 'ribbon-test',
      onTranscriptDelta,
      captureDispatch,
    })

    const contributors = registry.contributors()
    expect(contributors).toHaveLength(1)
    expect(contributors[0]!.onTranscriptDelta).toBe(onTranscriptDelta)
    expect(contributors[0]!.captureDispatch).toBe(captureDispatch)

    expect(() => registry.register({ id: 'bad-delta', onTranscriptDelta: 'not-a-fn' })).toThrow(/onTranscriptDelta/)
    expect(() => registry.register({ id: 'bad-dispatch', captureDispatch: 42 })).toThrow(/captureDispatch/)

    const detachThinking = registry.attachThinking((sessionId: string, content: string) => {
      thoughts.push({ sessionId, content })
      return true
    })
    expect(registry.sendThinking('s1', '  Ribbon visible  ')).toBe(true)
    expect(thoughts).toEqual([{ sessionId: 's1', content: 'Ribbon visible' }])
    expect(registry.sendThinking('s1', '   ')).toBe(false)

    detachThinking()
    expect(registry.sendThinking('s1', 'After detach')).toBe(false)
    dispose()
  })
})

describe('viewer host Cordis ribbon route integration', () => {
  it('resolves llm and sessionController through Cordis inject without throwing on uninjected ctx', async () => {
    const owner = new Context()
    const routes = new Map<string, (req: Request) => Promise<Response>>()
    const injected: unknown[] = []
    const steered: unknown[] = []
    try {
      owner.provide('connection', {
        fetch: {
          register: ({ path, fetch: fn }: { path: string; fetch: (req: Request) => Promise<Response> }) => {
            routes.set(path, fn)
            return () => routes.delete(path)
          },
        },
      })
      owner.provide('tools', { register: () => () => {} })
      owner.provide('workingDirectory', { resolve: async () => '/tmp' })
      owner.provide('sessionQuery', { get: async () => null })
      owner.provide('attachments', { saveImage: async () => ({ id: 'img-1' }) })
      owner.provide('agents', { on: () => () => {}, list: () => [] })
      owner.provide('llm', {
        prepareCall: vi.fn(async cfg => ({
          config: cfg,
          stream: mockStream([
            '{"show":true,"topic":"Chest handles"}\n',
            '{"label":"Arch out","preset":"arch_handle","params":{"edgeStyle":"chamfered","mountPlane":"outward"}}\n',
          ]),
        })),
      })
      owner.provide('sessionController', {
        resolveAgent: vi.fn(async () => ({
          agent: {
            inject: (m: unknown) => injected.push(m),
            steer: (m: unknown) => steered.push(m),
          },
        })),
      })

      // Mount inside a child plugin whose inject list intentionally omits `llm` and `sessionController`.
      const plugin = {
        name: 'viewer-ribbon-test',
        inject: ['connection', 'tools', 'workingDirectory', 'sessionQuery', 'attachments', 'agents'],
        apply(ctx: Context) {
          applyViewer(ctx, (def: unknown) => def, '/tmp/rumi-ribbon-test-diag', 1000, {
            shapeRibbon: {
              enabled: true,
              provider: 'rumi-chatgpt',
              model: 'gpt-6.2-sol',
              fallbackProvider: 'baseten',
              fallbackModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast',
              debounceMs: 10,
              wordStride: 3,
              timeoutMs: 4000,
              maxCards: 5,
              maxOutputTokens: 700,
            },
          })
        },
      }
      await owner.plugin(plugin)

      const ribbonRoute = routes.get('/api/print-studio/viewer/ribbon')!
      const stateRoute = routes.get('/api/print-studio/viewer/state')!
      expect(ribbonRoute).toBeTypeOf('function')

      const draftResp = await ribbonRoute(new Request('http://localhost/api/print-studio/viewer/ribbon?sessionId=s-cordis', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'draft', text: 'add two arched handles sticking out' }),
      }))
      expect(draftResp.status).toBe(200)

      await new Promise(resolve => setTimeout(resolve, 60))
      const stateJson = await (await stateRoute(new Request('http://localhost/api/print-studio/viewer/state?sessionId=s-cordis'))).json()
      expect(stateJson.scene.shapeRibbon?.open).toBe(true)
      expect(stateJson.scene.shapeRibbon?.cards).toHaveLength(1)

      const cardId = stateJson.scene.shapeRibbon.cards[0].id
      const customMountResp = await ribbonRoute(new Request('http://localhost/api/print-studio/viewer/ribbon?sessionId=s-cordis', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'mount',
          custom: { pointMm: [0, -68, 22], normal: [0, -1, 0], regionName: 'Front steering axle' },
        }),
      }))
      expect(customMountResp.status).toBe(200)
      const customJson = await customMountResp.json()
      expect(customJson.shapeRibbon?.selectedMountId).toBe('custom')
      expect(customJson.shapeRibbon?.mounts?.some((m: { id: string }) => m.id === 'custom')).toBe(true)

      const useResp = await ribbonRoute(new Request('http://localhost/api/print-studio/viewer/ribbon?sessionId=s-cordis', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'use', cardId, mountId: 'custom' }),
      }))
      expect(useResp.status).toBe(200)
      expect(injected).toHaveLength(1)
      expect(steered).toHaveLength(1)
      const injectedText = (injected[0] as { content: { text: string }[] }).content[0]!.text
      const detail = JSON.parse(injectedText)
      expect(detail.confirmedPlacement?.id).toBe('custom')
      expect(detail.confirmedPlacement?.anchorMm).toEqual([0, -68, 22])
    } finally {
      await owner.fiber.dispose()
    }
  })
})

describe('on-model placement mounts', () => {
  const boxKartRegions = sanitizeRegionSummaries({
    boundsMm: { min: [-52, -92, 0], max: [52, 88, 68] },
    regions: [
      { id: 'front_steering_axle', name: 'Front steering axle', centerMm: [0, -64, 18], sizeMm: [76, 16, 14], minMm: [-38, -72, 11], maxMm: [38, -56, 25], normal: [0, -1, 0], moving: true },
      { id: 'front_left_wheel', name: 'Front left wheel', centerMm: [-44, -64, 18], sizeMm: [14, 34, 34], minMm: [-51, -81, 1], maxMm: [-37, -47, 35], normal: [-1, 0, 0], moving: true },
      { id: 'front_right_wheel', name: 'Front right wheel', centerMm: [44, -64, 18], sizeMm: [14, 34, 34], minMm: [37, -81, 1], maxMm: [51, -47, 35], normal: [1, 0, 0], moving: true },
      { id: 'front_bumper', name: 'Front bumper', centerMm: [0, -86, 18], sizeMm: [72, 10, 14], minMm: [-36, -91, 11], maxMm: [36, -81, 25], normal: [0, -1, 0] },
      { id: 'rear_deck', name: 'Rear deck', centerMm: [0, 72, 34], sizeMm: [68, 26, 8], minMm: [-34, 59, 30], maxMm: [34, 85, 38], normal: [0, 0, 1] },
      { id: 'left_side_panel', name: 'Left side panel', centerMm: [-36, 0, 30], sizeMm: [6, 90, 26], minMm: [-39, -45, 17], maxMm: [-33, 45, 43], normal: [-1, 0, 0] },
    ],
  })!

  it('validates LLM mount candidates, auto-clears adjacent moving wheels, and rejects unknown regions', () => {
    expect(boxKartRegions.regions).toHaveLength(6)
    const axleMount = normalizeMountCandidate({
      mount: true,
      label: 'Over front axle',
      regionId: 'front_steering_axle',
      relation: 'wrap_over',
      clearanceMm: 1,
      recommended: true,
    }, 1, boxKartRegions)
    expect(axleMount).not.toBeNull()
    expect(axleMount!.regionId).toBe('front_steering_axle')
    expect(axleMount!.clearanceMm).toBeGreaterThanOrEqual(2.5)
    expect(axleMount!.clearMoving.map((m: { id: string }) => m.id)).toEqual(
      expect.arrayContaining(['front_steering_axle', 'front_left_wheel', 'front_right_wheel']),
    )
    expect(axleMount!.anchorMm[1]).toBeCloseTo(-64, 0)
    expect(axleMount!.anchorMm[2]).toBeGreaterThan(25)

    // Unknown/hallucinated regionId must be rejected.
    expect(normalizeMountCandidate({ mount: true, regionId: 'imaginary_turret', relation: 'on_top' }, 2, boxKartRegions)).toBeNull()

    // Mirror pair exposes symmetric mirrorAxisX.
    const pairMount = normalizeMountCandidate({
      mount: true,
      label: 'Both side panels',
      regionId: 'left_side_panel',
      relation: 'mirror_pair',
    }, 2, boxKartRegions)
    expect(pairMount?.mirrorX).toBe(true)
    expect(pairMount?.mirrorAxisX).toBe(0)

    // Direct custom click creates a valid custom_surface mount.
    const custom = createCustomSurfaceMount({
      pointMm: [0, 72, 38],
      normal: [0, 0, 1],
      regionId: 'rear_deck',
    }, boxKartRegions)
    expect(custom?.id).toBe('custom')
    expect(custom?.isCustom).toBe(true)
    expect(custom?.anchorMm).toEqual([0, 72, 38])

    // Fallback mounts ground on the front axle from utterance tokens when LLM omits mounts.
    const fallbacks = buildFallbackMounts('add a cage around the front axle', boxKartRegions)
    expect(fallbacks.length).toBeGreaterThanOrEqual(2)
    expect(fallbacks[0]!.regionId).toBe('front_steering_axle')
    expect(fallbacks[0]!.relation).toBe('wrap_over')
  })

  it('streams candidate mounts, switches mounts, preserves mounts on vary, and restores them on back', async () => {
    vi.useFakeTimers()
    let callCount = 0
    const streams = [
      [
        '{"show":true,"topic":"Axle cage"}\n',
        '{"label":"Round Hoop","preset":"arch_handle","params":{"edgeStyle":"round"}}\n',
        '{"label":"Double Hoop","preset":"u_handle","params":{"edgeStyle":"chamfered"}}\n',
        '{"mount":true,"label":"Over front axle","regionId":"front_steering_axle","relation":"wrap_over","clearanceMm":3,"recommended":true}\n',
        '{"mount":true,"label":"Front bumper","regionId":"front_bumper","relation":"in_front"}\n',
      ],
      [
        '{"show":true,"topic":"Like Double Hoop"}\n',
        '{"label":"Wide Hoop","preset":"u_handle","params":{"span":1.4}}\n',
      ],
    ]
    const ctx = {
      llm: {
        prepareCall: vi.fn(async cfg => ({
          config: cfg,
          stream: mockStream(streams[callCount++] ?? []),
        })),
      },
    }
    const onMount = vi.fn()
    const ribbon = createShapeRibbon({
      ctx,
      onMount,
      config: {
        enabled: true,
        provider: 'rumi-chatgpt',
        model: 'gpt-6.2-sol',
        fallbackProvider: 'baseten',
        fallbackModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast',
        debounceMs: 20,
        wordStride: 3,
        timeoutMs: 4000,
        maxCards: 5,
        maxOutputTokens: 950,
      },
    })
    try {
      ribbon.ingestText('sess-mounts', 'add a protective cage around the front axle', {
        source: 'chat',
        context: { modelName: 'Box Kart', regionSummaries: boxKartRegions },
      })
      await vi.runAllTimersAsync()

      const snap = ribbon.read('sess-mounts')
      expect(snap?.mounts).toHaveLength(2)
      expect(snap?.selectedMountId).toBe('m1')
      expect(snap?.mounts[0]?.label).toBe('Over front axle')

      // Lock alternative mount #2 and verify agentSummary reflects it.
      ribbon.selectMount('sess-mounts', 'm2')
      expect(onMount).toHaveBeenCalledTimes(1)
      expect(ribbon.agentSummary('sess-mounts')?.selectedPlacement?.regionId).toBeUndefined()
      expect(ribbon.agentSummary('sess-mounts')?.selectedPlacement?.targetRegion?.id).toBe('front_bumper')

      // Vary preserves the locked mount selection!
      ribbon.vary('sess-mounts', snap!.cards[1]!.id, { modelName: 'Box Kart', regionSummaries: boxKartRegions })
      await vi.runAllTimersAsync()
      expect(ribbon.read('sess-mounts')?.selectedMountId).toBe('m2')
      expect(ribbon.read('sess-mounts')?.cards[0]?.label).toBe('Wide Hoop')

      // Back restores prior cards and mounts cleanly.
      const backSnap = ribbon.back('sess-mounts')
      expect(backSnap?.cards).toHaveLength(2)
      expect(backSnap?.selectedMountId).toBe('m2')
    } finally {
      ribbon.dispose()
      vi.useRealTimers()
    }
  })

  it('renders 3D flush on-mesh mounting pads, raycast-picks hovered pads or regions, and projects the hover label', () => {
    const scene = new THREE.Scene()
    const designRoot = new THREE.Group()
    scene.add(designRoot)
    const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 1000)
    camera.position.set(0, -180, 120)
    camera.lookAt(0, -64, 24)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()

    const bounds = new THREE.Box3(new THREE.Vector3(-52, -92, 0), new THREE.Vector3(52, 88, 68))
    const visuals = createRibbonMountVisuals({
      scene,
      camera,
      designRoot,
      getDesign: () => ({}),
      getNamedIndex: () => null,
      getMotionPreview: () => null,
      getPreviewBounds: () => bounds,
      getMarkerRadius: () => 0.5,
    })

    const m1 = normalizeMountCandidate({ mount: true, label: 'Over front axle', regionId: 'front_steering_axle', relation: 'wrap_over', recommended: true }, 1, boxKartRegions)!
    const m2 = normalizeMountCandidate({ mount: true, label: 'Front bumper', regionId: 'front_bumper', relation: 'in_front' }, 2, boxKartRegions)!

    visuals.setMounts([m1, m2], m1.id)
    expect(visuals.hasMounts()).toBe(true)
    expect(visuals.projectedHoverLabel()).toBeNull()

    // Direct 3D raycast hits mount pad m1.
    const target = new THREE.Vector3(...m1.anchorMm)
    const dir = target.clone().sub(camera.position).normalize()
    const pickedByRay = visuals.pick(new THREE.Ray(camera.position.clone(), dir))
    expect(pickedByRay?.id).toBe('m1')

    // Hovering the named region on the mesh enables its mount even if the ray misses the center pad.
    const missRay = new THREE.Ray(new THREE.Vector3(200, 200, 200), new THREE.Vector3(0, 0, -1))
    const pickedByRegion = visuals.pick(missRay, { named: { region: { id: 'front_bumper' } } })
    expect(pickedByRegion?.id).toBe('m2')

    // Setting hovered projects one crisp label pill.
    expect(visuals.setHovered('m1')).toBe(true)
    const label = visuals.projectedHoverLabel()
    expect(label?.id).toBe('m1')
    expect(label?.label).toBe('Over front axle')
    expect(label?.active).toBe(true)

    visuals.dispose()
    expect(visuals.hasMounts()).toBe(false)
  })

  it('grounds cages around moving parts onto the rigid facing cabin wall with 4 exact corner anchors and forward reach', () => {
    const withSurfaces = sanitizeRegionSummaries({
      boundsMm: { min: [-75, -75, 0], max: [75, 75, 55] },
      frontAxis: '-y',
      regions: [
        { id: 'front-steering-axle', name: 'Front steering axle', centerMm: [0, -62, 23], sizeMm: [76, 16, 14], minMm: [-38, -70, 16], maxMm: [38, -54, 30], normal: [0, -1, 0], moving: true },
        { id: 'front-left-wheel', name: 'Front left wheel', centerMm: [-70, -59, 24], sizeMm: [14, 34, 34], minMm: [-77, -76, 7], maxMm: [-63, -42, 41], normal: [-1, 0, 0], moving: true },
        { id: 'front-right-wheel', name: 'Front right wheel', centerMm: [70, -59, 24], sizeMm: [14, 34, 34], minMm: [63, -76, 7], maxMm: [77, -42, 41], normal: [1, 0, 0], moving: true },
        { id: 'cockpit', name: 'Cockpit', centerMm: [0, 0, 32], sizeMm: [62, 64, 28], minMm: [-31, -30, 18], maxMm: [31, 34, 46], normal: [0, 0, 1] },
      ],
      surfaces: [
        {
          id: 'face:Frame:88',
          mesh: 'Frame',
          faceId: 88,
          regionId: 'cockpit',
          regionName: 'Cockpit',
          facing: 'front',
          areaMm2: 753,
          centerMm: [0, -30, 32],
          normal: [0, -1, 0],
          uAxis: [1, 0, 0],
          vAxis: [0, 0, 1],
          widthMm: 61,
          heightMm: 26,
          cornersMm: [[-27, -30, 42], [27, -30, 42], [-27, -30, 21], [27, -30, 21]],
        },
        {
          id: 'face:Frame:106',
          mesh: 'Frame',
          faceId: 106,
          regionId: 'front-hood',
          regionName: 'Front hood',
          facing: 'top',
          areaMm2: 1172,
          centerMm: [0, -50, 34],
          normal: [0, 0, 1],
          uAxis: [1, 0, 0],
          vAxis: [0, 1, 0],
          widthMm: 53,
          heightMm: 36,
          cornersMm: [[-23, -35, 34], [23, -35, 34], [-23, -65, 34], [23, -65, 34]],
        },
      ],
    })!

    // Explicit surfaceId + targetRegionId produces 4 exact wall corners at y=-30 and reach past the axle (-70).
    const explicit = normalizeMountCandidate({
      mount: true,
      label: 'Front cabin wall',
      surfaceId: 'face:Frame:88',
      targetRegionId: 'front-steering-axle',
      relation: 'project_around',
      anchorPattern: '4_corners',
      clearanceMm: 3,
      recommended: true,
    }, 1, withSurfaces)!
    expect(explicit.surfaceId).toBe('face:Frame:88')
    expect(explicit.anchorPattern).toBe('4_corners')
    expect(explicit.anchorPointsMm).toHaveLength(4)
    expect(explicit.anchorPointsMm.every((pt: number[]) => pt[1] === -30)).toBe(true)
    expect(explicit.reachDepthMm).toBeGreaterThanOrEqual(43)
    expect(explicit.normal).toEqual([0, -1, 0])

    // Even if LLM only cites the moving front axle regionId, structural grounding snaps onto face:Frame:88!
    const autoGrounded = normalizeMountCandidate({
      mount: true,
      label: 'Around front axle',
      regionId: 'front-steering-axle',
      relation: 'wrap_over',
    }, 2, withSurfaces)!
    expect(autoGrounded.surfaceId).toBe('face:Frame:88')
    expect(autoGrounded.anchorPattern).toBe('4_corners')
    expect(autoGrounded.anchorPointsMm).toHaveLength(4)

    // Fallback mounts for "cage around the front axle" also pick the rigid front cabin wall first.
    const fallbacks = buildFallbackMounts('add a cage around the front axle', withSurfaces)
    expect(fallbacks[0]?.surfaceId).toBe('face:Frame:88')
    expect(fallbacks[0]?.anchorPattern).toBe('4_corners')
  })

  it('extracts planar mounting surfaces from Three.js rumiBrepFaces.faceToBrep (matching usd.js output)', () => {
    const placement = new THREE.Group()
    const root = new THREE.Group()
    placement.add(root)
    // Box representing a 60x60x26 mm cabin at y=[-30, 30], z=[18, 44].
    const geom = new THREE.BoxGeometry(60, 60, 26)
    geom.translate(0, 0, 31)
    const nonIndexed = geom.toNonIndexed()
    const triCount = nonIndexed.getAttribute('position').count / 3
    // Assign each of the 6 box faces (2 triangles each) a B-Rep face id 0..5.
    const faceToBrep = new Int32Array(triCount)
    for (let t = 0; t < triCount; t++) faceToBrep[t] = Math.floor(t / 2)
    const faces = Array.from({ length: 6 }, (_, id) => ({
      id,
      kind: 'plane',
      areaMm2: id < 4 ? 1560 : 3600,
      centerMm: [0, 0, 31],
      normal: [0, 0, 1],
    }))
    const mesh = new THREE.Mesh(nonIndexed)
    mesh.name = 'Frame'
    mesh.userData.rumiBrepFaces = { faces, byId: new Map(faces.map(f => [f.id, f])), faceToBrep }
    root.add(mesh)

    const extracted = extractMountingSurfaces({
      root,
      placement,
      movingMeshNames: new Set(),
      modelBounds: { min: [-30, -30, 18], max: [30, 30, 44] },
      regions: [{ id: 'front-hood', name: 'Front hood', centerMm: [0, -45, 30] }],
    })
    expect(extracted.frontAxis).toBe('-y')
    expect(extracted.surfaces.length).toBeGreaterThanOrEqual(4)
    const frontWall = extracted.surfaces.find((s: { facing: string }) => s.facing === 'front')
    expect(frontWall).toBeDefined()
    expect(frontWall.cornersMm).toHaveLength(4)
    expect(frontWall.cornersMm.every((pt: number[]) => Math.abs(pt[1]! - -30) < 0.2)).toBe(true)
    geom.dispose()
    nonIndexed.dispose()
  })

  it('projects inFront obstacle bounds in mount_mm coordinates and couples per-card mounts with mount_mm meshes', async () => {
    const withSurfaces = sanitizeRegionSummaries({
      boundsMm: { min: [-75, -75, 0], max: [75, 75, 55] },
      frontAxis: '-y',
      regions: [
        { id: 'front-steering-axle', name: 'Front steering axle', centerMm: [0, -62, 23], sizeMm: [76, 16, 14], minMm: [-38, -70, 16], maxMm: [38, -54, 30], normal: [0, -1, 0], moving: true },
        { id: 'cockpit', name: 'Cockpit', centerMm: [0, 0, 32], sizeMm: [62, 64, 28], minMm: [-31, -30, 18], maxMm: [31, 34, 46], normal: [0, 0, 1] },
      ],
      surfaces: [
        {
          id: 'face:Frame:88',
          mesh: 'Frame',
          faceId: 88,
          regionId: 'cockpit',
          regionName: 'Cockpit',
          facing: 'front',
          areaMm2: 753,
          centerMm: [0, -30, 32],
          normal: [0, -1, 0],
          uAxis: [1, 0, 0],
          vAxis: [0, 0, 1],
          widthMm: 61,
          heightMm: 26,
          cornersMm: [[-27, -30, 42], [27, -30, 42], [-27, -30, 21], [27, -30, 21]],
        },
        {
          id: 'face:Frame:106',
          mesh: 'Frame',
          faceId: 106,
          regionId: 'cockpit',
          regionName: 'Cockpit',
          facing: 'top',
          areaMm2: 1172,
          centerMm: [0, -50, 34],
          normal: [0, 0, 1],
          uAxis: [1, 0, 0],
          vAxis: [0, 1, 0],
          widthMm: 53,
          heightMm: 36,
          cornersMm: [[-23, -35, 34], [23, -35, 34], [-23, -65, 34], [23, -65, 34]],
        },
      ],
    })!

    // compactRegionsForPrompt projects front-steering-axle into face:Frame:88's mount_mm frame (+Y outward from y=-30 -> y=[24,40], z=[-16,-2]).
    const compact = compactRegionsForPrompt(withSurfaces)!
    const frontSurface = compact.surfaces.find((s: { id: string }) => s.id === 'face:Frame:88')
    expect(frontSurface.inFront).toHaveLength(1)
    expect(frontSurface.inFront[0]).toEqual({
      id: 'front-steering-axle',
      x: [-38, 38],
      y: [24, 40],
      z: [-16, -2],
      moving: true,
    })

    // Coupled (mount + mount_mm mesh) card normalization & Three.js geometry build preserves real mm dimensions.
    const exoCard = normalizeRibbonCard({
      label: 'Box Exo Frame',
      space: 'mount_mm',
      op: 'compose',
      children: [
        { op: 'sweep', path: [[27, 0, 10], [27, 46, 10], [27, 46, -10], [27, 0, -10]], rStart: 2.0, section: 'oct', smooth: false, mirror: 'x' },
        { op: 'sweep', path: [[-27, 46, 10], [27, 46, 10]], rStart: 2.0, section: 'oct', smooth: false },
      ],
    }, 1)!
    expect(exoCard.spec.space).toBe('mount_mm')
    const built = buildRibbonPieceGroup(exoCard.spec, { ghost: true, showMountWall: false })!
    expect(built.space).toBe('mount_mm')
    const builtSize = built.bounds.getSize(new THREE.Vector3())
    expect(builtSize.x).toBeGreaterThan(50)
    expect(builtSize.y).toBeGreaterThan(44)
    expect(builtSize.z).toBeGreaterThan(18)
    built.dispose()

    // Unified stream: each card carries its own coupled mount & alternates; selecting switches mounts cleanly.
    vi.useFakeTimers()
    const ctx = {
      llm: {
        prepareCall: vi.fn(async cfg => ({
          config: cfg,
          stream: mockStream([
            '{"show":true,"topic":"Front exoskeleton"}\n',
            JSON.stringify({
              label: 'Wall Exo Cage',
              mount: {
                label: 'Front cabin wall',
                surfaceId: 'face:Frame:88',
                targetRegionId: 'front-steering-axle',
                relation: 'project_around',
                anchorPattern: '4_corners',
                clearanceMm: 3,
                alternates: [{ surfaceId: 'face:Frame:106', label: 'Front hood deck' }],
              },
              space: 'mount_mm',
              op: 'compose',
              children: [
                { op: 'sweep', path: [[27, 0, 10], [27, 46, 10]], rStart: 2.0, section: 'oct', smooth: false, mirror: 'x' },
              ],
            }) + '\n',
            JSON.stringify({
              label: 'Deck Guard Frame',
              mount: {
                label: 'Front hood deck',
                surfaceId: 'face:Frame:106',
                targetRegionId: 'front-steering-axle',
                relation: 'project_around',
                anchorPattern: '2_sides',
                clearanceMm: 3,
              },
              space: 'mount_mm',
              op: 'compose',
              children: [
                { op: 'sweep', path: [[22, 0, 0], [22, 24, 0], [-22, 24, 0], [-22, 0, 0]], rStart: 2.2, section: 'rect', smooth: false },
              ],
            }) + '\n',
          ]),
        })),
      },
    }
    const ribbon = createShapeRibbon({
      ctx,
      config: {
        enabled: true,
        provider: 'rumi-chatgpt',
        model: 'gpt-6.2-sol',
        fallbackProvider: 'baseten',
        fallbackModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast',
        debounceMs: 20,
        wordStride: 3,
        timeoutMs: 4000,
        maxCards: 5,
        maxOutputTokens: 2200,
      },
    })
    try {
      ribbon.ingestText('sess-coupled', 'build an exoskeleton cage around the front axle', {
        source: 'chat',
        context: { modelName: 'Box Kart', regionSummaries: withSurfaces },
      })
      await vi.runAllTimersAsync()

      const initial = ribbon.read('sess-coupled')!
      expect(initial.cards).toHaveLength(2)
      expect(initial.cards[0]?.space).toBe('mount_mm')
      expect(initial.cards[0]?.primarySurfaceId).toBe('face:Frame:88')
      expect(initial.cards[1]?.primarySurfaceId).toBe('face:Frame:106')
      expect(initial.mounts).toHaveLength(2)
      expect(initial.mounts[0]?.surfaceId).toBe('face:Frame:88')

      // Selecting card #2 immediately switches the active mounts to card #2's own mount!
      const sel2 = ribbon.select('sess-coupled', initial.cards[1]!.id)!
      expect(sel2.mounts).toHaveLength(1)
      expect(sel2.mounts[0]?.surfaceId).toBe('face:Frame:106')
      expect(sel2.mounts[0]?.anchorPattern).toBe('2_sides')
      expect(sel2.selectedMountId).toBe(sel2.mounts[0]?.id)

      const summary = ribbon.agentSummary('sess-coupled')!
      expect(summary.selectedCard?.ops?.space).toBe('mount_mm')
      expect(summary.selectedPlacement?.mountSurface?.id).toBe('face:Frame:106')
      expect(summary.selectedPlacement?.mountSurface?.uAxis).toEqual([1, 0, 0])
      expect(summary.visibleCards?.[0]?.placement?.mountSurface?.id).toBe('face:Frame:88')
    } finally {
      ribbon.dispose()
      vi.useRealTimers()
    }
  })

  it('supports viewer_shape_options show/read/clear with model_mm, compact meshState summary, and agent-card overwrite protection', async () => {
    const owner = new Context()
    const routes = new Map<string, (req: Request) => Promise<Response>>()
    const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<string> }>()
    const contexts = new Map<string, { text: (ctx: Record<string, unknown>) => string }>()
    const prepareCall = vi.fn(async (cfg: Record<string, unknown>) => ({
      config: cfg,
      stream: mockStream([
        '{"show":true,"topic":"Live draft"}\n',
        '{"label":"Live Hoop","preset":"arch_handle","params":{}}\n',
      ]),
    }))
    try {
      owner.provide('connection', {
        fetch: {
          register: ({ path, fetch: fn }: { path: string; fetch: (req: Request) => Promise<Response> }) => {
            routes.set(path, fn)
            return () => routes.delete(path)
          },
        },
      })
      owner.provide('tools', {
        register: (tool: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<string> }) => {
          tools.set(tool.name, tool)
          return () => tools.delete(tool.name)
        },
      })
      owner.provide('systemPrompt', {
        section: () => () => {},
        context: (def: { name: string; text: (ctx: Record<string, unknown>) => string }) => {
          contexts.set(def.name, def)
          return () => contexts.delete(def.name)
        },
        getSectionOrder: () => 10,
        getContextOrder: () => 10,
      })
      owner.provide('workingDirectory', { resolve: async () => '/tmp' })
      owner.provide('sessionQuery', { get: async () => null })
      owner.provide('attachments', { saveImage: async () => ({ id: 'img-1' }) })
      owner.provide('agents', { on: () => () => {}, list: () => [] })
      owner.provide('llm', { prepareCall })

      const plugin = {
        name: 'viewer-shape-options-test',
        inject: ['connection', 'tools', 'workingDirectory', 'sessionQuery', 'attachments', 'agents'],
        apply(ctx: Context) {
          applyViewer(ctx, (def: unknown) => def, '/tmp/rumi-ribbon-tool-diag', 1000, {
            shapeRibbon: {
              enabled: true,
              provider: 'rumi-chatgpt',
              model: 'gpt-6.2-sol',
              fallbackProvider: 'baseten',
              fallbackModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast',
              debounceMs: 10,
              wordStride: 3,
              timeoutMs: 4000,
              maxCards: 5,
              maxOutputTokens: 2200,
            },
          })
        },
      }
      await owner.plugin(plugin)

      const tool = tools.get('viewer_shape_options')!
      expect(tool).toBeDefined()
      const execCtx = { agent: { session: { id: 's-agent-opt', seq: 0, eventAt: () => null } }, signal: new AbortController().signal }
      const ribbonRoute = routes.get('/api/print-studio/viewer/ribbon')!
      const stateRoute = routes.get('/api/print-studio/viewer/state')!

      // 1. Read when closed returns open:false cleanly.
      const emptyRead = JSON.parse(await tool.execute({ action: 'read' }, execCtx))
      expect(emptyRead.open).toBe(false)

      // 2. Agent presents 3 curated options (flat model_mm, nested ops model_mm, and catalog preset).
      const shown = JSON.parse(await tool.execute({
        action: 'show',
        topic: 'Front latch ideas',
        cards: [
          {
            label: 'Flex Clip',
            note: 'Cantilever beam directly at model coordinates',
            space: 'model_mm',
            op: 'compose',
            children: [
              { op: 'sweep', path: [[18, -30, 24], [18, -56, 24], [18, -56, 36]], rStart: 2.0, section: 'rect', smooth: false, mirror: 'x' },
            ],
          },
          {
            label: 'Nested Rail',
            note: 'Passed via nested ops field',
            ops: {
              space: 'model_mm',
              op: 'sweep',
              path: [[-20, -30, 38], [20, -30, 38]],
              rStart: 2.2,
              section: 'oct',
              smooth: false,
            },
          },
          {
            label: 'Snap Hook',
            note: 'Catalog snap latch',
            preset: 'snap_latch',
            params: { kind: 'hook' },
          },
        ],
      }, execCtx))
      expect(shown.status).toBe('shown')
      expect(shown.source).toBe('agent')
      expect(shown.cardCount).toBe(3)
      expect(shown.cards[0]?.space).toBe('model_mm')
      expect(shown.cards[1]?.space).toBe('model_mm')

      // Verify browser state exposes source:'agent' and space:'model_mm'.
      const stateJson = await (await stateRoute(new Request('http://localhost/api/print-studio/viewer/state?sessionId=s-agent-opt'))).json()
      expect(stateJson.scene.shapeRibbon?.source).toBe('agent')
      expect(stateJson.scene.shapeRibbon?.cards[0]?.space).toBe('model_mm')

      // 3. Always-injected meshState.shapeRibbon stays compact (omits raw `ops` trees).
      const meshStateText = contexts.get('rumi:mesh-state')!.text(execCtx)
      expect(meshStateText).toContain('Flex Clip')
      expect(meshStateText).toContain('"source":"agent"')
      expect(meshStateText).not.toContain('"rStart"')

      // 4. Live typing draft must NOT overwrite agent-presented cards!
      await ribbonRoute(new Request('http://localhost/api/print-studio/viewer/ribbon?sessionId=s-agent-opt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'draft', text: 'add a giant horn on top of it' }),
      }))
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(prepareCall).not.toHaveBeenCalled()

      // 5. Tool read with cardIndex returns bounded single card including full ops.
      const readOne = JSON.parse(await tool.execute({ action: 'read', cardIndex: 1 }, execCtx))
      expect(readOne.open).toBe(true)
      expect(readOne.source).toBe('agent')
      expect(readOne.visibleCards).toHaveLength(1)
      expect(readOne.visibleCards[0]?.ops?.space).toBe('model_mm')
      expect(readOne.visibleCards[0]?.ops?.op).toBe('compose')

      // 6. Malformed show call throws an actionable error naming the bad card without clearing existing cards.
      await expect(tool.execute({
        action: 'show',
        topic: 'Broken',
        cards: [{ label: 'Bad Part', op: 'not_real' }],
      }, execCtx)).rejects.toThrow(/Bad Part/)

      // 7. Clear closes the ribbon while preserving the 50-piece cache for recentName readout.
      const cleared = JSON.parse(await tool.execute({ action: 'clear' }, execCtx))
      expect(cleared.status).toBe('cleared')
      const recovered = JSON.parse(await tool.execute({ action: 'read', recentName: 'Flex Clip' }, execCtx))
      expect(recovered.open).toBe(false)
      expect(recovered.matchedRecentCards?.[0]?.label).toBe('Flex Clip')
      expect(recovered.matchedRecentCards?.[0]?.ops?.space).toBe('model_mm')
    } finally {
      await owner.fiber.dispose()
    }
  })
})
