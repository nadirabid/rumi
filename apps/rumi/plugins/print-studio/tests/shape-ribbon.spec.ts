/** Shape ribbon catalog, Three.js procedural geometry, Sol streaming analyzer, and Live Voice sync tests. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  CATALOG_BY_ID,
  CATALOG_PROMPT_SUMMARY,
  expandPieceSpec,
  normalizeRibbonCard,
} from '../viewer/ribbon/catalog.js'
import { buildRibbonPieceGroup } from '../viewer/ribbon/geometry.js'
import { createShapeRibbon } from '../viewer/ribbon/analyzer.js'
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

    ribbon.ingestText('sess-2', 'paint the whole robot bright blue please')
    await vi.runAllTimersAsync()

    expect(ribbon.read('sess-2')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    expect(onSettled).not.toHaveBeenCalled()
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
      const useResp = await ribbonRoute(new Request('http://localhost/api/print-studio/viewer/ribbon?sessionId=s-cordis', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'use', cardId }),
      }))
      expect(useResp.status).toBe(200)
      expect(injected).toHaveLength(1)
      expect(steered).toHaveLength(1)
    } finally {
      await owner.fiber.dispose()
    }
  })
})
