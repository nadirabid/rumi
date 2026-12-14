// @vitest-environment jsdom
/** The pane follows the host's scene: geometry loads once, placement updates reuse the viewport. */
import * as React from 'react'
import { PerspectiveCamera } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HostObservable, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, Menu, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { printLayoutIdentity } from '../viewer/print-layout/state.js'
import { installViewer } from '../viewer/client.js'
import { en, zh } from '../viewer/locales.js'
import { encodeStl } from '../viewer/stl.js'

vi.mock('../viewer/viewer.module.css', () => ({ default: '' }))
type JointProjection = { x: number; y: number } | null
const observeMotionAnchors = vi.hoisted(() => vi.fn(
  (_id: string, draw: (points: JointProjection[], width: number) => void, _onCanvasClick?: () => void) =>
    draw([{ x: 40, y: 48 }, null], 750),
))
const viewport = vi.hoisted(() => ({ setActivity: vi.fn(), setDiagnostic: vi.fn(), focusDiagnostic: vi.fn(), observeDiagnosticBeacon: vi.fn(() => () => {}), openPrintLayout: vi.fn(), closePrintLayout: vi.fn(), selectPrintPart: vi.fn(), motionControls: vi.fn(), updateMotion: vi.fn(), assemblyMetadata: vi.fn(() => null), modelParameters: vi.fn(() => ({ width: 12 })), regionResolution: vi.fn(), renderedHighlight: vi.fn(), captureCursor: vi.fn(), setCursorMode: vi.fn(), setHighlightVisible: vi.fn(), apply: vi.fn(), dispose: vi.fn(), create: vi.fn(), applyDesign: vi.fn(), thumbnail: vi.fn(() => 'data:image/png;base64,cG5n') }))
vi.mock('../viewer/viewport/index.js', () => ({
  createViewport: (...args: unknown[]) => {
    viewport.create(...args)
    return {
      setActivity: viewport.setActivity, setDiagnostic: viewport.setDiagnostic, focusDiagnostic: viewport.focusDiagnostic,
      observeDiagnosticBeacon: viewport.observeDiagnosticBeacon,
      closePrintLayout: viewport.closePrintLayout,
      openPrintLayout: viewport.openPrintLayout, selectPrintPart: viewport.selectPrintPart, printLayoutState: () => ({ layout: null }),
      motionControls: viewport.motionControls, updateMotion: viewport.updateMotion,
      assemblyMetadata: viewport.assemblyMetadata,
      observeMotionAnchors,
      motionUnit: () => 'degree',
      modelParameters: viewport.modelParameters, regionResolution: viewport.regionResolution, renderedHighlight: viewport.renderedHighlight,
      captureCursor: viewport.captureCursor, setCursorMode: viewport.setCursorMode, setHighlightVisible: viewport.setHighlightVisible,
      setRegionFocused: vi.fn(),
      thumbnail: viewport.thumbnail, apply: viewport.apply, applyDesign: viewport.applyDesign, dispose: viewport.dispose,
    }
  },
}))

type Hooks = Record<string, HostObservable<unknown>>
type Entry = {
  component: React.ComponentType<Record<string, unknown>>
  inject?: (sessionId: string) => { hooks?: Hooks }
}
const disposers: (() => void | Promise<void>)[] = []

beforeEach(() => {
  vi.useFakeTimers()
  viewport.motionControls.mockReset().mockReturnValue(null)
  observeMotionAnchors.mockClear()
  viewport.updateMotion.mockReset().mockReturnValue(true)
  viewport.applyDesign.mockReset().mockResolvedValue(null)
  viewport.regionResolution.mockReset().mockReturnValue({ key: null, unresolvedIds: [] })
  viewport.captureCursor.mockReset().mockReturnValue({ status: 'no_hit' })
  viewport.setCursorMode.mockClear()
  viewport.renderedHighlight.mockReset().mockReturnValue(null)
  viewport.openPrintLayout.mockReset()
  viewport.closePrintLayout.mockReset()
  viewport.selectPrintPart.mockReset()
  viewport.assemblyMetadata.mockReset().mockReturnValue(null)
  viewport.setActivity.mockReset()
  viewport.setDiagnostic.mockReset()
  viewport.focusDiagnostic.mockReset()
  viewport.observeDiagnosticBeacon.mockReset().mockReturnValue(() => {})
  viewport.create.mockReset()
  viewport.apply.mockClear()
  viewport.dispose.mockReset()
  viewport.thumbnail.mockClear()
})
afterEach(async () => {
  cleanup()
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function translate(key: string, params?: Record<string, unknown>, locale: 'en' | 'zh' = 'en') {
  const dictionary = locale === 'en' ? en : zh
  const template = dictionary[key as keyof typeof en] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

const positions = () => new Float32Array([0, 0, 0, 12, 0, 0, 0, 12, 0])
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -6, -6, 0, 1]

function object(overrides: Record<string, unknown> = {}) {
  return { id: 'o1', datablockId: 'd1', name: 'box.stl', visible: true, matrix: identity, blocked: false, ...overrides }
}

function scene(objects: object[], summary = { status: 'ok', errors: 0, warnings: 0 }, revision = 1) {
  return { revision, volume: null, objects, summary }
}

/**
 * @param {{scene?: object | null, modelOk?: boolean}} [host] - What the preview routes answer.
 */
function fixture(host: { scene?: object | null; modelOk?: boolean; locale?: 'en' | 'zh' } = {}) {
  const t = (key: string, params?: Record<string, unknown>) => translate(key, params, host.locale)
  const entries = new Map<string, Entry>()
  const register = () => () => {}
  const opened = vi.fn()
  let mounted: string | undefined = 'session-a'
  const mountedListeners = new Set<() => void>()
  const state = { scene: host.scene ?? null, modelOk: host.modelOk ?? true, cursorRequest: null as { id: string } | null }
  const fetch = vi.fn(async (url: string | URL, _init?: RequestInit) => {
    if (String(url).includes('/state')) return { ok: true, json: async () => ({ scene: state.scene, cursorRequest: state.cursorRequest }) }
    if (!state.modelOk) return { ok: false }
    return { ok: true, arrayBuffer: async () => encodeStl(positions()) }
  })
  vi.stubGlobal('fetch', fetch)
  installViewer({
    locale: { bind: () => t, register },
    effect: (effect: () => (() => void | Promise<void>)) => { const dispose = effect(); disposers.push(dispose); return dispose },
    sidebarRight: {
      mounted: {
        getSnapshot: () => mounted,
        subscribe: (listener: () => void) => { mountedListeners.add(listener); return () => mountedListeners.delete(listener) },
      },
      openTabIn: opened,
    },
    sidebarRightTabs: { register }, documentPreviews: { register },
    slots: {
      inject: (_name: string, registerEntry: () => (() => void)) => registerEntry(),
      register: (options: { name: string; inject?: Entry['inject'] }, component: Entry['component']) => {
        entries.set(options.name, { component, inject: options.inject })
        return () => { entries.delete(options.name) }
      },
    },
  }, React, { Menu, IconChevronDownOutlineRegular, PluginArtworkDefault: () => null, Button })
  return {
    opened, fetch,
    hasSlot: (name: string) => entries.has(name),
    mount: (id: string | undefined) => { mounted = id; for (const listener of mountedListeners) listener() },
    requestCursor: (id: string) => { state.cursorRequest = { id } },
    setScene: (next: object | null) => { state.scene = next },
    view: (name: string, owner: Record<string, unknown> = {}) => {
      const entry = entries.get(name)!
      const { hooks, ...injected } = entry.inject?.('session-a') ?? {}
      const bound = Object.fromEntries(Object.entries(hooks ?? {}).map(([hook, source]) => {
        const use = ((selector: (value: unknown) => unknown) =>
          selector(React.useSyncExternalStore(source.subscribe, source.getSnapshot))) satisfies SnapshotSelectorHook<unknown>
        return [`use${hook[0]!.toUpperCase()}${hook.slice(1)}`, use]
      }))
      return React.createElement(entry.component, { ...owner, ...injected, ...bound, t })
    },
  }
}

async function settle(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

type RegionMarkerPosition = { id: string; name: string; description?: string; x: number; y: number }

it('displays a projected highlight name without a chat attachment action', async () => {
  const design = { url: '/source/model.js', revision: 1, error: null, highlight: { id: 'tail', regionName: 'Tail tip', meshPath: 'tail.stl' } }
  const view = fixture({ scene: { ...scene([]), design } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const position = viewport.create.mock.calls[0]![5] as (input: RegionMarkerPosition | null) => void
  act(() => position({ id: 'tail', name: 'Tail tip', x: 55, y: 40 }))
  const label = screen.getByText('Tail tip')
  expect(label.tabIndex).toBe(-1)
  expect(screen.queryByRole('button', { name: /Tail tip/ })).toBeNull()
  expect(view.hasSlot('conversation.input.dock')).toBe(false)
  view.fetch.mockClear()
  fireEvent.click(label)
  await settle()
  expect(view.fetch).not.toHaveBeenCalled()
})

it('updates the label with only the feature name as the pointer moves in Named regions', async () => {
  const view = fixture({ scene: { ...scene([]), design: { url: '/source/model.usda', revision: 1, regionMap: { key: 'map' } } } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const mode = screen.getByRole('button', { name: 'Named regions' })
  expect(viewport.setCursorMode).toHaveBeenLastCalledWith('named')
  expect(mode.getAttribute('aria-pressed')).toBe('true')
  const position = viewport.create.mock.calls[0]![5] as (input: RegionMarkerPosition | null) => void
  act(() => position({ id: 'ear', name: 'Right ear', description: 'The small point above the cheek.', x: 68, y: 25 }))
  const ear = screen.getByText('Right ear')
  expect(ear.textContent).toBe('Right ear')
  expect(ear.hasAttribute('aria-describedby')).toBe(false)
  expect(screen.queryByText('The small point above the cheek.')).toBeNull()
  act(() => position({ id: 'cheek', name: 'Right cheek', x: 70, y: 45 }))
  expect(screen.queryByText('Right ear')).toBeNull()
  expect(screen.getByText('Right cheek')).toBeTruthy()
  act(() => position(null))
  expect(screen.queryByText('Right cheek')).toBeNull()
})

it('uses Local patch until named regions arrive and keeps an explicit mode through later map changes', async () => {
  const design = { url: '/source/model.usda', revision: 1 }
  const base = { ...scene([]), design }
  const view = fixture({ scene: base })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const named = screen.getByRole<HTMLButtonElement>('button', { name: en.cursor_named })
  const patch = screen.getByRole('button', { name: en.cursor_patch })
  const surface = screen.getByRole('button', { name: en.cursor_surface })
  expect(named.disabled).toBe(true)
  expect(patch.getAttribute('aria-pressed')).toBe('true')
  expect(viewport.setCursorMode).toHaveBeenLastCalledWith('patch')
  view.setScene({ ...base, design: { ...design, regionMap: { key: 'map' } } })
  await settle(2000)
  expect(named.disabled).toBe(false)
  expect(named.getAttribute('aria-pressed')).toBe('true')
  expect(viewport.setCursorMode).toHaveBeenLastCalledWith('named')
  view.setScene({ ...base, design: { ...design, regionMap: { key: 'map' }, regionStatus: 'invalid' } })
  await settle(2000)
  expect(patch.getAttribute('aria-pressed')).toBe('true')
  expect(viewport.setCursorMode).toHaveBeenLastCalledWith('patch')
  fireEvent.click(surface)
  expect(viewport.setCursorMode).toHaveBeenLastCalledWith('surface')
  view.setScene({ ...base, design: { ...design, revision: 2, regionMap: { key: 'another-map' } } })
  await settle(2000)
  expect(surface.getAttribute('aria-pressed')).toBe('true')
  expect(viewport.setCursorMode).toHaveBeenLastCalledWith('surface')
  view.setScene(base)
  await settle(2000)
  expect(named.disabled).toBe(true)
  expect(surface.getAttribute('aria-pressed')).toBe('true')
})

it('restores Named regions after a temporary edit', async () => {
  const design = { url: '/source/model.usda', revision: 1, regionMap: { key: 'map' } }
  const base = { ...scene([]), design }
  const view = fixture({ scene: base })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const named = screen.getByRole<HTMLButtonElement>('button', { name: en.cursor_named })
  const patch = screen.getByRole('button', { name: en.cursor_patch })
  expect(named.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(named)
  view.setScene({ ...base, design: { ...design, analog: {
    id: 'height-edit', operation: 'fields', label: 'Height', values: { height: 0 },
    controls: [{ kind: 'slider', label: 'Height', axes: [{ key: 'height', min: -1, max: 1, step: .01, reset: 0 }] }],
  } } })
  await settle(2000)
  expect(named.disabled).toBe(true)
  expect(named.title).toBe(en.cursorNamedEditing)
  expect(patch.getAttribute('aria-pressed')).toBe('true')
  expect(viewport.setCursorMode).toHaveBeenLastCalledWith('patch')
  view.setScene(base)
  await settle(2000)
  expect(named.disabled).toBe(false)
  expect(named.getAttribute('aria-pressed')).toBe('true')
  expect(viewport.setCursorMode).toHaveBeenLastCalledWith('named')
})

it('discovers new model controls without a geometry revision and selects the requested entry', async () => {
  const base = { ...scene([]), models: [{ name: 'helmet', path: 'models/helmet/model.js' }], selectedModel: 'models/helmet/model.js' }
  const view = fixture({ scene: base })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(screen.getByRole('button', { name: 'helmet' }).getAttribute('aria-pressed')).toBe('true')
  view.setScene({ ...base, models: [...base.models, { name: 'gloves', path: 'models/gloves/model.js' }] })
  await settle(2000)
  fireEvent.click(screen.getByRole('button', { name: 'gloves' }))
  await settle()
  expect(view.fetch).toHaveBeenCalledWith('/api/print-studio/viewer/select?sessionId=session-a', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ path: 'models/gloves/model.js' }),
  }))
})

it('shows a selected model without waiting for the next poll', async () => {
  const models = [{ name: 'helmet', path: 'models/helmet/model.js' }, { name: 'gloves', path: 'models/gloves/model.js' }]
  const base = { ...scene([]), models, selectedModel: models[0].path, design: { url: '/source/helmet/model.js', revision: 1 } }
  const view = fixture({ scene: base })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const next = { ...base, selectedModel: models[1].path, design: { url: '/source/gloves/model.js', revision: 2 } }
  view.setScene(next)
  fireEvent.click(screen.getByRole('button', { name: 'gloves' }))
  await settle()
  expect(screen.getByRole('button', { name: 'gloves' }).getAttribute('aria-pressed')).toBe('true')
  expect(viewport.applyDesign).toHaveBeenLastCalledWith(next.design, null)
  expect(viewport.create).toHaveBeenCalledOnce()
})

it('refreshes after an in-flight poll without leaving the previous model selected', async () => {
  const models = [{ name: 'helmet', path: 'models/helmet/model.js' }, { name: 'gloves', path: 'models/gloves/model.js' }]
  const base = { ...scene([]), models, selectedModel: models[0].path }
  const view = fixture({ scene: base })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const poll = Promise.withResolvers<Awaited<ReturnType<typeof view.fetch>>>()
  view.fetch.mockImplementationOnce(() => poll.promise)
  await settle(2000)
  view.setScene({ ...base, selectedModel: models[1].path })
  fireEvent.click(screen.getByRole('button', { name: 'gloves' }))
  await settle()
  expect(screen.getByRole('button', { name: 'gloves' }).hasAttribute('disabled')).toBe(true)
  await act(async () => { poll.resolve({ ok: true, json: async () => ({ scene: base }) }) })
  await settle()
  expect(screen.getByRole('button', { name: 'gloves' }).getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('button', { name: 'gloves' }).hasAttribute('disabled')).toBe(false)
  view.setScene(base)
  await settle(2000)
  expect(screen.getByRole('button', { name: 'helmet' }).getAttribute('aria-pressed')).toBe('true')
})

it('keeps model controls usable and reports a selection failure', async () => {
  const view = fixture({ modelOk: false, scene: { ...scene([]), models: [{ name: 'helmet', path: 'models/helmet/model.js' }] } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'helmet' }))
  await settle()
  expect(screen.getByRole('alert').textContent).toBe(en.selectionFailed)
  expect(screen.getByRole('button', { name: 'helmet' }).hasAttribute('disabled')).toBe(false)
})

it('invites the reader to ask for a model instead of offering controls', async () => {
  const view = fixture()
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(screen.getByText(en.empty)).toBeTruthy()
  expect(screen.getByText(en.emptyHint)).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByTestId('print-viewport')).toBeNull()
  expect(view.opened).not.toHaveBeenCalled()
})

it('draws the scene and opens the tab without a geometry warning badge', async () => {
  const view = fixture({ scene: scene([object({ blocked: true })], { status: 'blocked', errors: 1, warnings: 0 }) })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(screen.getByTestId('print-viewport')).toBeTruthy()
  expect(screen.queryByRole('status')).toBeNull()
  expect(view.opened).toHaveBeenCalledWith('session-a', 'print-studio')
  expect(viewport.apply).toHaveBeenCalledOnce()
  expect(viewport.apply.mock.calls[0][0].objects[0].positions).toHaveLength(9)
})

it('follows a placement command without refetching geometry or recreating the viewport', async () => {
  const view = fixture({ scene: scene([object()]) })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(viewport.create).toHaveBeenCalledOnce()
  const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 24, 0, 0, 1]
  view.setScene(scene([object({ matrix: moved })], { status: 'ok', errors: 0, warnings: 0 }, 2))
  await settle(2000)
  expect(viewport.create).toHaveBeenCalledOnce()
  expect(viewport.apply).toHaveBeenCalledTimes(2)
  expect(viewport.apply.mock.calls[1][0].objects[0].matrix).toEqual(moved)
  expect(view.fetch.mock.calls.filter(([url]) => String(url).includes('/model'))).toHaveLength(1)
})

it('explains a scene whose geometry could not be fetched', async () => {
  const view = fixture({ scene: scene([object()]), modelOk: false })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(screen.getByRole('alert').textContent).toBe(en.previewFailed)
})

it('renders an STL opened from a conversation and explains one it cannot read', () => {
  const view = fixture()
  const resourceAddress = 'dsh-resource://file/session/s/box.stl'
  const ascii = new TextEncoder().encode('solid model\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 12 0 0\nvertex 0 12 0\nendloop\nendfacet\nendsolid model\n')
  const mounted = render(view.view('sidebar.right.tab.document', { content: { kind: 'bytes', data: ascii }, resourceAddress }))
  expect(screen.getByTestId('print-viewport')).toBeTruthy()
  expect(viewport.apply.mock.calls.at(-1)![0].objects[0].matrix).toHaveLength(16)
  mounted.rerender(view.view('sidebar.right.tab.document', { content: { kind: 'bytes', data: new TextEncoder().encode('not a mesh') }, resourceAddress }))
  expect(screen.getByRole('alert').textContent).toBe(en.failed)
})


it('keeps the viewport mounted through source build errors and reports recovery', async () => {
  const design = { url: '/source/one/model.js', revision: 1, transform: { scale: 1 } }
  viewport.applyDesign.mockResolvedValue({ dimensions: { x: 10, y: 20, z: 30 }, checks: [] })
  const view = fixture({ scene: { ...scene([]), design } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(screen.getByTestId('print-viewport')).toBeTruthy()
  expect(viewport.applyDesign.mock.calls[0][0]).toEqual(design)
  viewport.applyDesign.mockRejectedValueOnce(new Error('missing part'))
  view.setScene({ ...scene([]), design: { ...design, url: '/source/two/model.js', revision: 2 } })
  await settle(2000)
  expect(screen.getByRole('alert').textContent).toBe(en.buildFailed)
  expect(viewport.create).toHaveBeenCalledOnce()
  expect(view.fetch.mock.calls.some(([url]) => String(url).includes('/feedback'))).toBe(true)
  view.setScene({ ...scene([]), design: { ...design, url: '/source/three/model.js', revision: 3 } })
  await settle(2000)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(viewport.create).toHaveBeenCalledOnce()
})


it.each(['en', 'zh'] as const)('localizes persistent model failure in %s', async (locale) => {
  viewport.applyDesign.mockRejectedValueOnce(new Error('technical detail'))
  const view = fixture({ locale, scene: { ...scene([]), design: { url: '/source/broken/model.js', revision: 1 } } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(screen.getByRole('alert').textContent).toBe((locale === 'en' ? en : zh).buildFailed)
  expect(screen.queryByText('technical detail')).toBeNull()
})


it('reports a non-Error thrown by model code without losing the preview', async () => {
  viewport.applyDesign.mockRejectedValueOnce(null)
  const view = fixture({ scene: { ...scene([]), design: { url: '/source/non-error/model.js', revision: 1 } } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(screen.getByRole('alert').textContent).toBe(en.buildFailed)
  expect(screen.getByTestId('print-viewport')).toBeTruthy()
})


it('captures once after a scene settles and does not recapture unchanged polling', async () => {
  const view = fixture({ scene: scene([object()]) })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  await settle(800)
  expect(viewport.thumbnail).toHaveBeenCalledTimes(1)
  expect(view.fetch.mock.calls.some(([url]) => String(url).includes('/rumi-projects/thumbnail?sessionId=session-a'))).toBe(true)
  await settle(4000)
  expect(viewport.thumbnail).toHaveBeenCalledTimes(1)
})

it('captures only on an agent request without rebuilding an unchanged scene', async () => {
  const view = fixture({ scene: scene([object()]) })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(viewport.captureCursor).not.toHaveBeenCalled()
  const applications = viewport.apply.mock.calls.length
  view.requestCursor('cursor-request')
  await settle(2000)
  expect(viewport.captureCursor).toHaveBeenCalledOnce()
  expect(viewport.apply).toHaveBeenCalledTimes(applications)
  expect(view.fetch).toHaveBeenCalledWith('/api/print-studio/viewer/cursor?sessionId=session-a', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ requestId: 'cursor-request', snapshot: { status: 'no_hit' } }),
  }))
  cleanup()
  view.requestCursor('closed-request')
  await settle(2000)
  expect(viewport.captureCursor).toHaveBeenCalledOnce()
  expect(view.fetch).toHaveBeenCalledWith('/api/print-studio/viewer/cursor?sessionId=session-a', expect.objectContaining({
    body: JSON.stringify({ requestId: 'closed-request', snapshot: { status: 'viewer_unavailable', reason: 'viewer_not_open' } }),
  }))
})

it('acknowledges a highlight when the document becomes visible without another scene change', async () => {
  const design = { url: '/source/one/model.js', revision: 1, transform: { scale: 1 }, highlight: { id: 'region-one', meshPath: 'overlay.stl' } }
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  viewport.applyDesign.mockResolvedValue({ status: 'ok', dimensions: { x: 10, y: 20, z: 30 }, checks: [] })
  viewport.renderedHighlight.mockImplementation(() => document.hidden ? null : 'region-one')
  try {
    const view = fixture({ scene: { ...scene([]), design } })
    render(view.view('sidebar.right.pane.tab'))
    await settle()
    view.fetch.mockClear()
    hidden.mockReturnValue(false)
    fireEvent(document, new Event('visibilitychange'))
    await settle()
    expect(view.fetch).toHaveBeenCalledWith('/api/print-studio/viewer/feedback?sessionId=session-a', expect.objectContaining({
      body: expect.stringContaining('"highlightId":"region-one"'),
    }))
  } finally { hidden.mockRestore() }
})

it('reports the rendered identity and client timing for a visible highlight', async () => {
  const design = { url: '/source/one/model.js', revision: 1, transform: { scale: 1 }, highlight: { id: 'region-visible', meshPath: 'overlay.stl' } }
  viewport.applyDesign.mockResolvedValue({ status: 'ok', dimensions: { x: 10, y: 20, z: 30 }, checks: [] })
  viewport.renderedHighlight.mockReturnValue('region-visible')
  const view = fixture({ scene: { ...scene([]), design } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(view.fetch).toHaveBeenCalledWith('/api/print-studio/viewer/feedback?sessionId=session-a', expect.objectContaining({
    body: expect.stringContaining('"highlightId":"region-visible"'),
  }))
  expect(viewport.applyDesign).toHaveBeenCalledWith({ ...design, highlight: { ...design.highlight, positions: positions() } }, null)
  const delivered = view.fetch.mock.calls.find(([url]) => String(url).includes('/feedback?'))!
  expect(JSON.parse(String(delivered[1]?.body))).toMatchObject({
    revision: 1, url: design.url, transform: design.transform, volume: null,
    loadStatus: 'ready', parameters: { width: 12 },
  })
  expect(view.fetch).toHaveBeenCalledWith('/api/print-studio/viewer/trace?sessionId=session-a', expect.objectContaining({
    body: expect.stringContaining('"phase":"apply_finished"'),
  }))
})

it('reports viewport initialization failure for the requested model instead of waiting for timeout', async () => {
  viewport.create.mockImplementationOnce(() => { throw new Error('WebGL unavailable') })
  const design = { url: '/source/failed/model.js', revision: 3, transform: { scale: 1 } }
  const view = fixture({ scene: { ...scene([]), design } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const delivered = view.fetch.mock.calls.filter(([url]) => String(url).includes('/feedback?'))
  expect(delivered.length).toBeGreaterThan(0)
  expect(JSON.parse(String(delivered.at(-1)![1]?.body))).toMatchObject({
    revision: 3, url: design.url, volume: null, loadStatus: 'build_failed', error: 'WebGL unavailable',
  })
})

it('shows only a discreet error dot, retaining unresolved findings until a fresh pass', async () => {
  const base = scene([object()])
  const view = fixture({ scene: { ...base, validation: { error: null, models: [{ status: 'checking' }] } } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(screen.queryByLabelText(en.validationRepair)).toBeNull()
  for (const model of [{ status: 'needs_repair' }, { status: 'checking', previousReport: { status: 'needs_repair' } }]) {
    view.setScene({ ...base, validation: { error: null, models: [model] } })
    await settle(2000)
    expect(screen.getByLabelText(en.validationRepair).className).toBe('pv-validation-dot')
    expect(screen.queryByText(en.validationRepair)).toBeNull()
  }
  view.setScene({ ...base, validation: { error: null, models: [{ status: 'passed', report: { status: 'passed' } }] } })
  await settle(2000)
  expect(screen.queryByLabelText(en.validationRepair)).toBeNull()
  view.setScene({ ...base, validation: { error: null, models: [{ status: 'unavailable' }] } })
  await settle(2000)
  expect(screen.getByLabelText(en.validationUnavailable)).toBeTruthy()
  view.setScene({ ...base, validation: { error: null, models: [{ status: 'review', report: { status: 'review', mechanics: { status: 'review' } } }] } })
  await settle(2000)
  expect(screen.getByLabelText(en.validationMechanicsReview).className).toBe('pv-validation-dot')
  expect(screen.queryByText(en.validationMechanicsReview)).toBeNull()
})

it('opens controls through visible joint pins and preserves the pose across dismissal and reload', async () => {
  const controls = [
    { kind: 'slider', label: 'Doors', axes: [{ key: 'doorAngle', min: 0, max: 100, step: 1, reset: 0 }] },
    { kind: 'slider', label: 'Wheels', axes: [{ key: 'wheelAngle', min: 0, max: 360, step: 1, reset: 0 }] },
  ]
  const motion = { id: '/first.js', values: { doorAngle: 0, wheelAngle: 0 }, controls }
  viewport.motionControls.mockReturnValue(motion)
  viewport.applyDesign.mockResolvedValue({ status: 'review', dimensions: { x: 20, y: 20, z: 20 }, checks: [] })
  const design = { path: 'models/car/model.js', url: '/first.js', revision: 1, transform: {} }
  const view = fixture({ scene: { ...scene([]), design } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(screen.getByRole('group', { name: en.motionControls })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Movements?$/ })).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.queryByRole('slider')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Wheels' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Doors' }))
  const slider = screen.getByRole('slider', { name: 'Doors' })
  expect(document.activeElement).toBe(slider)
  expect(screen.getByRole('button', { name: 'Doors' }).getAttribute('aria-expanded')).toBe('true')
  expect(slider.closest('.pv-joint-popover')?.hasAttribute('data-anchored')).toBe(true)
  expect(slider.closest('.pv-joint-popover')?.hasAttribute('data-left')).toBe(true)
  fireEvent.input(slider, { target: { value: '58' } })
  expect(viewport.updateMotion).toHaveBeenCalledWith({ doorAngle: 58, wheelAngle: 0 }, { id: motion.id, deferDraw: true })
  const model = screen.getByTestId('print-viewport')
  fireEvent.pointerDown(model, { button: 2 })
  fireEvent.pointerMove(model, { clientX: 200 })
  fireEvent.pointerUp(model, { button: 2 })
  fireEvent.wheel(model, { deltaY: -100 })
  const [, draw, canvasClick] = observeMotionAnchors.mock.lastCall!
  draw([null, null], 750)
  expect(screen.getByRole('slider', { name: 'Doors' })).toBe(slider)
  expect({
    anchored: slider.closest('.pv-joint-popover')?.hasAttribute('data-anchored'),
    joint: slider.getAttribute('aria-label'),
    angle: slider.getAttribute('aria-valuetext'),
  }).toMatchInlineSnapshot(`
    {
      "anchored": false,
      "angle": "58°",
      "joint": "Doors",
    }
  `)
  draw([{ x: 60, y: 45 }, null], 750)
  expect(slider.closest('.pv-joint-popover')?.hasAttribute('data-anchored')).toBe(true)
  act(() => canvasClick?.())
  expect(screen.queryByRole('slider')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Doors' }))
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('slider')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Doors' }))
  fireEvent.keyDown(screen.getByRole('slider', { name: 'Doors' }), { key: 'Escape' })
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Doors' }))
  expect(screen.getByRole('button', { name: 'Doors' }).getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('slider')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Doors' }))
  observeMotionAnchors.mock.lastCall![1]([null, null], 750)
  fireEvent.keyDown(screen.getByRole('slider', { name: 'Doors' }), { key: 'Escape' })
  expect(document.activeElement).toBe(model)
  expect(screen.queryByRole('slider')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Doors' }))
  expect(screen.getByRole('slider', { name: 'Doors' }).getAttribute('value')).toBe('58')
  viewport.motionControls.mockReturnValue({ ...motion, id: '/second.js', values: { doorAngle: 58, wheelAngle: 0 } })
  view.setScene({ ...scene([]), design: { ...design, url: '/second.js', revision: 2 } })
  await settle(2000)
  expect(screen.queryByRole('slider')).toBeNull()
  expect(screen.getByRole('button', { name: 'Doors' }).getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(screen.getByRole('button', { name: 'Doors' }))
  expect(screen.getByRole('slider', { name: 'Doors' }).getAttribute('value')).toBe('58')
  expect(view.fetch.mock.calls.some(([url]) => String(url).includes('/shape-feedback'))).toBe(false)
  view.setScene({ ...scene([]), design: { ...design, url: '/second.js', revision: 2, analog: {
    id: 'width-edit', operation: 'parameters', label: 'Size', values: { width: 20 },
    controls: [{ kind: 'slider', label: 'Width', axes: [{ key: 'width', min: 10, max: 40, step: 1, reset: 20 }] }],
  } } })
  await settle(2000)
  expect(screen.queryByRole('button', { name: 'Doors' })).toBeNull()
  expect(screen.getByRole('slider', { name: 'Width' }).closest('.pv-movement')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.cursor_part }))
  expect(viewport.setCursorMode).toHaveBeenCalledWith('part')
  view.setScene({ ...scene([]), design: { ...design, url: '/second.js', revision: 2 } })
  await settle(2000)
  expect(screen.getByRole('button', { name: 'Doors' }).getAttribute('aria-expanded')).toBe('false')
  viewport.motionControls.mockReturnValue(null)
  view.setScene({ ...scene([]), design: { ...design, url: '/without-movement.js', revision: 3 } })
  await settle(2000)
  expect(screen.queryByRole('slider', { name: 'Doors' })).toBeNull()
})


it.each([
  ['changed', 'validationChanged'], ['checking', 'validationChecking'], ['needs_repair', 'validationRepair'],
  ['review', 'validationReview'], ['unavailable', 'validationUnavailable'], ['passed', 'layoutModelChecked'],
  ['checked', 'validationChecksPassed'],
] as const)('shows the selected model’s %s status while arranging for print', async (status, label) => {
  const path = 'models/kart/model.usda'
  const model = { path, status: status === 'checked' ? 'review' : status, sourceHash: 'current', fingerprint: 'revision',
    acceptedFingerprint: status === 'checked' ? null : 'revision',
    ...(status === 'checked' ? { report: { checks: [], mechanics: { status: 'passed', assemblyVerified: true, coverage: { complete: true } } } } : {}) }
  const base = { ...scene([]), selectedModel: path, design: { url: '/kart/model.usda', contentHash: 'current', revision: 1 },
    validation: { models: [{ ...model, path: 'models/other/model.usda', status: 'needs_repair' }, model] } }
  const view = fixture({ scene: base })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const publish = viewport.create.mock.calls.at(-1)?.[4]
  expect(typeof publish).toBe('function')
  act(() => publish({ active: true, selected: 'body', plate: 0, parts: [{ id: 'body', name: 'Body' }], issues: [],
    layout: { identity: 'kart', parts: [{ id: 'body', plate: 0 }], volume: { x: 300, y: 320, z: 320 }, gap: 5 } }))
  const dot = status === 'checking' ? screen.getByRole('img', { name: en.activityChecking }) : screen.getByRole('img', { name: en[label] })
  expect(dot).toBeTruthy()
  if (status !== 'checking') {
    const expectedTone = status === 'needs_repair' || status === 'unavailable' ? 'error'
      : status === 'passed' || status === 'checked' ? 'ok' : 'warn'
    expect(dot.getAttribute('data-tone')).toBe(expectedTone)
  }
  view.setScene({ ...base, design: { ...base.design, contentHash: 'new' } })
  await settle(2000)
  expect(status === 'checking' ? screen.getByRole('img', { name: en.activityChecking }) : screen.getByRole('img', { name: en[status === 'unavailable' ? 'validationUnavailable' : 'validationChanged'] })).toBeTruthy()
})


it.each(['accepted', 'unverified'])('opens the print layout without a model validation notice for %s', async validationStatus => {
  const design = { path: 'models/kart/model.usda', url: '/kart/model.usda', contentHash: 'current', revision: 1 }
  const volume = { x: 300, y: 320, z: 320 }
  const view = fixture({ scene: { ...scene([]), volume, design } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const options = { volume, gap: 5 }
  view.fetch.mockImplementationOnce(async () => ({
    ok: true, json: async () => ({ options, layout: null, stale: false, validationStatus }),
  }))
  fireEvent.click(screen.getByRole('button', { name: en.layoutPrint }))
  await settle()
  expect(viewport.openPrintLayout).toHaveBeenCalledWith(null, options)
  expect(screen.queryByText(en.layoutModelChecked)).toBeNull()
  expect(screen.queryByText(en.layoutChecksMissing)).toBeNull()
})

it('autosaves committed placement, deduplicates selection, and exposes retry after failure', async () => {
  const design = { path: 'models/kart/model.usda', url: '/kart/model.usda', contentHash: 'current', revision: 1 }
  const volume = { x: 300, y: 320, z: 320 }
  const view = fixture({ scene: { ...scene([]), volume, design } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const publish = viewport.create.mock.calls.at(-1)?.[4]
  const layout = { identity: printLayoutIdentity(design, volume), parts: [{ id: 'body', plate: 0, position: [0, 0] }], volume, gap: 5 }
  const state = { active: true, selected: 'body', plate: 0, parts: [{ id: 'body', name: 'Body' }], issues: [], layout }
  act(() => publish(state))
  await settle()
  const saves = () => view.fetch.mock.calls.filter(([url, init]) => String(url).includes('/layout?') && init?.method === 'POST')
  expect(saves()).toHaveLength(1)
  act(() => publish({ ...state, selected: null }))
  await settle()
  expect(saves()).toHaveLength(1)
  const pending = Promise.withResolvers<never>()
  view.fetch.mockImplementationOnce(() => pending.promise)
  try {
    act(() => publish({ ...state, layout: { ...layout, gap: 6 } }))
    const leaving = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leaving)
    expect(leaving.defaultPrevented).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: en.layoutBackToModel }))
    expect(viewport.closePrintLayout).not.toHaveBeenCalled()
    pending.reject(new Error('offline'))
    await settle()
    expect(screen.getByRole('alert').textContent).toContain(en.layoutSaveFailed)
    expect(viewport.closePrintLayout).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: en.layoutRetrySave }))
    await settle()
    expect(screen.queryByText(en.layoutSaveFailed)).toBeNull()
    expect(JSON.parse(String(saves().at(-1)?.[1]?.body)).gap).toBe(6)
    fireEvent.click(screen.getByRole('button', { name: en.layoutBackToModel }))
    await settle()
    expect(viewport.closePrintLayout).toHaveBeenCalledOnce()
  } finally { pending.reject(new Error('test cleanup')); await settle() }
})


it('animates work without visible labels and locks print actions while retaining precise pointing', async () => {
  const path = 'models/kart/model.usda'
  const base = { ...scene([]), selectedModel: path, design: { url: '/kart/model.usda', contentHash: 'current', revision: 1 },
    workingModels: [path], agentRunning: true }
  const view = fixture({ scene: base })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  expect(viewport.setActivity).toHaveBeenLastCalledWith('building')
  expect(screen.getByRole('button', { name: en.layoutPrint }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: en.cursor_patch }).hasAttribute('disabled')).toBe(false)
  expect(screen.queryByText(en.activityBuilding)).toBeNull()
  view.setScene({ ...base, validation: { models: [{ path, status: 'checking' }] } })
  await settle(2000)
  expect(viewport.setActivity).toHaveBeenLastCalledWith('checking')
  view.setScene({ ...base, validation: { models: [{ path, status: 'valid' }] } })
  await settle(2000)
  expect(viewport.setActivity).toHaveBeenLastCalledWith('building')
  expect(screen.getByRole('button', { name: en.layoutPrint }).hasAttribute('disabled')).toBe(true)
  view.setScene({ ...base, agentActivity: 'sculpt' })
  await settle(2000)
  expect(viewport.setActivity).toHaveBeenLastCalledWith('sculpt')
  expect(screen.getByTestId('print-viewport').getAttribute('data-activity')).toBe('sculpt')
  expect(screen.getByTestId('print-viewport').getAttribute('aria-label')).toBe(en.activitySculpt)
  view.setScene({ ...base, agentActivity: 'mechanics', validation: { models: [{ path, status: 'checking' }] } })
  await settle(2000)
  expect(viewport.setActivity).toHaveBeenLastCalledWith('mechanics')
  view.setScene({ ...base, agentActivity: 'regions', validation: { models: [{ path, status: 'valid' }] } })
  await settle(2000)
  expect(viewport.setActivity).toHaveBeenLastCalledWith('regions')
  view.setScene({ ...base, agentRunning: false, agentActivity: null, workingModels: [] })
  await settle(2000)
  expect(viewport.setActivity).toHaveBeenLastCalledWith('idle')
  expect(screen.getByRole('button', { name: en.layoutPrint }).hasAttribute('disabled')).toBe(false)
})


it('disconnects real orbit controls from the document before detaching each viewer', async () => {
  const registered = vi.spyOn(document, 'addEventListener')
  const removed = vi.spyOn(document, 'removeEventListener')
  const controls: OrbitControls[] = []
  viewport.create.mockImplementation((holder: HTMLElement) => {
    const canvas = document.createElement('canvas')
    holder.appendChild(canvas)
    const control = new OrbitControls(new PerspectiveCamera(), canvas)
    controls.push(control)
    viewport.dispose.mockImplementation(() => { expect(canvas.isConnected).toBe(true); control.dispose(); canvas.remove() })
  })
  const view = fixture({ scene: scene([object()]) })
  try {
    for (let index = 0; index < 3; index++) {
      const rendered = render(view.view('sidebar.right.pane.tab'))
      await settle()
      rendered.unmount()
    }
    const handlers = registered.mock.calls.filter(([type, , options]) => type === 'keydown' && typeof options === 'object' && options.capture)
    expect(handlers).toHaveLength(3)
    for (const [, handler] of handlers) {
      expect(removed).toHaveBeenCalledWith('keydown', handler, { capture: true })
    }
  } finally {
    for (const [type, handler, options] of registered.mock.calls) {
      if (type === 'keydown' && typeof options === 'object' && options.capture) document.removeEventListener(type, handler, options)
    }
    for (const control of controls) control.dispose()
    registered.mockRestore(); removed.mockRestore()
  }
})

it('reads a newly mounted project immediately and stops polling in the gallery', async () => {
  const view = fixture()
  await settle()
  view.mount(undefined)
  await settle()
  view.fetch.mockClear()
  await settle(6000)
  expect(view.fetch).not.toHaveBeenCalled()
  view.mount('session-b')
  await settle()
  expect(view.fetch).toHaveBeenCalledWith('/api/print-studio/viewer/state?sessionId=session-b', expect.anything())
})


it('pauses scene polls while hidden and refreshes immediately on return', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  try {
    const view = fixture()
    await settle()
    hidden.mockReturnValue(true)
    fireEvent(document, new Event('visibilitychange'))
    await settle()
    view.fetch.mockClear()
    await settle(6000)
    expect(view.fetch).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    fireEvent(document, new Event('visibilitychange'))
    await settle()
    expect(view.fetch).toHaveBeenCalledWith('/api/print-studio/viewer/state?sessionId=session-a', expect.anything())
  } finally { hidden.mockRestore() }
})


it('acknowledges an explicit reload without a new source URL', async () => {
  const design = { url: '/source/one/model.usda', revision: 1, transform: { scale: 1 } }
  viewport.applyDesign.mockResolvedValue({ status: 'ok', dimensions: { x: 1, y: 1, z: 1 }, checks: [] })
  const view = fixture({ scene: { ...scene([]), design } })
  render(view.view('sidebar.right.pane.tab'))
  await settle()
  const applications = viewport.applyDesign.mock.calls.length
  const regionResolution = { key: 'map', unresolvedIds: ['hinge'] }
  viewport.regionResolution.mockReturnValue(regionResolution)
  view.setScene({ ...scene([]), design: { ...design, renderRequest: 'reload-request', regionMap: { key: 'map' } } })
  await settle(2000)
  expect(viewport.applyDesign.mock.calls.length).toBeGreaterThan(applications)
  const feedback = view.fetch.mock.calls.filter(([url]) => String(url).includes('/feedback?')).map(([, init]) => JSON.parse(String(init?.body)))
  expect(feedback.at(-1)).toMatchObject({ url: design.url, revision: 1, renderRequest: 'reload-request', loadStatus: 'ready', regionResolution })
})

it('shows an expandable Liquid Glass finding pill with X-ray defaults and streams live Bullet probes', async () => {
  const path = 'models/kart/model.usda'
  const report = {
    status: 'needs_repair',
    checks: [
      {
        code: 'excessive_penetration', count: 1, severity: 'error',
        details: {
          kind: 'movement', actual: { FrontSteering: -14.1 }, maxPenetrationMm: 0.51,
          collision: { parts: ['SteeringAxle', 'SteeringHubCap'], positionMm: [3.5, -26.1, 54.7] },
        },
      },
      {
        code: 'unretained_part', connection: 'FrontSteering', count: 1, severity: 'error',
        details: { maxPivotDriftMm: 2.01 },
      },
    ],
  }
  const base = {
    ...scene([]),
    selectedModel: path,
    design: { url: '/kart/model.usda', contentHash: 'rev-1', revision: 1 },
    validation: { error: null, models: [{ path, sourceHash: 'rev-1', status: 'needs_repair', report }] },
  }
  const view = fixture({ scene: base })
  render(view.view('sidebar.right.pane.tab'))
  await settle()

  const pill = screen.getByTestId('diagnostic-pill')
  expect(pill.textContent).toContain('SteeringAxle ↔ SteeringHubCap · 0.51 mm')
  expect(pill.textContent).toContain('1/2')
  expect(viewport.setDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({
    mode: 'finding',
    redParts: ['SteeringAxle', 'SteeringHubCap'],
    xray: true,
    pose: { FrontSteering: -14.1 },
    contactMm: [3.5, -26.1, 54.7],
  }))

  // Click expands the Liquid Glass detail card with Focus, X-ray, Pose, cycling, and Hide controls.
  fireEvent.click(pill)
  expect(screen.getByTestId('diagnostic-card')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.diagFocus }))
  expect(viewport.focusDiagnostic).toHaveBeenCalledOnce()

  fireEvent.click(screen.getByRole('button', { name: en.diagXray }))
  expect(viewport.setDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({ xray: false }))

  fireEvent.click(screen.getByRole('button', { name: en.diagPose }))
  expect(viewport.setDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({ pose: null }))

  fireEvent.click(screen.getByRole('button', { name: en.diagNext }))
  expect(viewport.setDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({ connection: 'FrontSteering', tone: 'warn' }))

  fireEvent.click(screen.getByRole('button', { name: en.diagHide }))
  expect(viewport.setDiagnostic).toHaveBeenLastCalledWith(null)

  // Escape collapses the detail card back to the compact pill.
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByTestId('diagnostic-card')).toBeNull()
  expect(screen.getByTestId('diagnostic-pill').getAttribute('data-overlay-hidden')).toBe('true')

  // Live Bullet telemetry updates the pill and viewport probe overlay while checking.
  view.setScene({
    ...base,
    agentRunning: true,
    workingModels: [path],
    design: { url: '/kart/model.usda', contentHash: 'rev-2', revision: 2 },
    validation: {
      error: null,
      models: [{
        path, sourceHash: 'rev-2', status: 'checking', activeStage: 'mechanics',
        liveProbe: { phase: 'movement', connection: 'FrontSteering', parts: ['Frame', 'SteeringAxle'], actual: { FrontSteering: -10 } },
        previousReport: report,
      }],
    },
  })
  await settle(2000)
  expect(screen.getByTestId('diagnostic-pill').textContent).toContain('Testing FrontSteering…')
  expect(viewport.setDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({
    mode: 'probe',
    probeParts: ['Frame', 'SteeringAxle'],
    connection: 'FrontSteering',
  }))

  // Multi-part geometry findings format as a part count list rather than a misleading A ↔ B collision pair.
  const multiPartReport = {
    status: 'needs_repair',
    checks: [
      {
        code: 'invalid_brep_solid', count: 5, severity: 'error',
        details: { parts: [{ part: 'Frame' }, { part: 'FrontKnuckleL' }, { part: 'FrontKnuckleR' }, { part: 'SteeringRack' }, { part: 'SteeringWheel' }] },
      },
    ],
  }
  view.setScene({
    ...base,
    agentRunning: false,
    workingModels: [],
    design: { url: '/kart/model.usda', contentHash: 'rev-3', revision: 3 },
    validation: { error: null, models: [{ path, sourceHash: 'rev-3', status: 'needs_repair', report: multiPartReport }] },
  })
  await settle(2000)
  const multiPill = screen.getByTestId('diagnostic-pill')
  expect(multiPill.textContent).toContain('Frame (+4 more)')
  expect(multiPill.textContent).not.toContain('↔')
})

it('highlights both coupled bodies in error red in assembled view and shows print-bed advisories only in print layout', async () => {
  const path = 'models/kart/model.usda'
  const design = { url: '/kart/model.usda', contentHash: 'rev-coupling', revision: 1 }
  viewport.applyDesign.mockResolvedValue({ status: 'ok', dimensions: { x: 160, y: 170, z: 75 }, checks: [] })
  viewport.assemblyMetadata.mockReturnValue({
    root: 'Frame',
    connections: [
      { id: 'FrontSteering', parent: 'Frame', child: 'SteeringAxle', kind: 'revolute' },
      { id: 'SteeringRackSlide', parent: 'Frame', child: 'SteeringRack', kind: 'prismatic' },
    ],
    couplings: [
      { id: 'RackPinionDrive', kind: 'ratio', driver: 'FrontSteering', follower: 'SteeringRackSlide' },
    ],
  })
  const report = {
    status: 'needs_repair',
    checks: [
      { code: 'overhangs', count: 500, severity: 'warning', details: { parts: [{ part: 'Frame' }, { part: 'SteeringAxle' }] } },
      { code: 'floating_islands', count: 10, severity: 'warning', details: { parts: [{ part: 'SteeringRack' }] } },
      {
        code: 'coupling_not_driven',
        connection: 'SteeringRackSlide',
        count: 1,
        severity: 'error',
        details: {
          actual: { FrontSteering: -23.91, SteeringRackSlide: -2.21 },
          coupling: {
            id: 'RackPinionDrive', kind: 'ratio', driver: 'FrontSteering', follower: 'SteeringRackSlide',
            expected: -4.38, actual: -2.21, error: 2.18,
          },
        },
      },
    ],
  }
  const view = fixture({
    scene: {
      ...scene([]),
      selectedModel: path,
      design,
      validation: { error: null, models: [{ path, sourceHash: 'rev-coupling', status: 'needs_repair', report }] },
    },
  })
  render(view.view('sidebar.right.pane.tab'))
  await settle()

  // Assembled view shows only the coupling error (no print-bed advisories inflating the count) with both parts in error red.
  expect(viewport.observeDiagnosticBeacon).toHaveBeenCalled()
  const pill = screen.getByTestId('diagnostic-pill')
  expect(pill.textContent).toBe('SteeringAxle ↔ SteeringRack · -2.21 / -4.38 mm')
  expect(pill.getAttribute('data-tone')).toBe('error')
  expect(viewport.setDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({
    mode: 'finding',
    tone: 'error',
    role: 'collision',
    redParts: ['SteeringAxle', 'SteeringRack'],
    amberParts: [],
    localize: false,
    beaconLabel: '-2.21 / -4.38 mm',
  }))

  fireEvent.click(pill)
  const card = screen.getByTestId('diagnostic-card')
  expect(card.textContent).toContain(en.diagCouplingTitle)
  expect(card.textContent).toContain('-23.91°')
  expect(card.textContent).toContain('-2.21 mm')
  expect(card.textContent).toContain('-4.38 mm')

  // Switching to disassembled print layout shows only print-plate advisories in the top-end glass pill.
  const onPrintLayout = viewport.create.mock.calls.at(-1)?.[4] as ((state: Record<string, unknown>) => void) | undefined
  expect(typeof onPrintLayout).toBe('function')
  const layout = {
    version: 1,
    identity: printLayoutIdentity(design, { x: 256, y: 256, z: 256 }),
    volume: { x: 256, y: 256, z: 256 },
    gap: 6,
    parts: [
      { id: 'Frame', plate: 0, rotation: [0, 0, 0], position: [0, 0] },
      { id: 'SteeringAxle', plate: 0, rotation: [0, 0, 0], position: [40, 0] },
      { id: 'SteeringRack', plate: 0, rotation: [0, 0, 0], position: [80, 0] },
    ],
  }
  act(() => {
    onPrintLayout!({
      active: true,
      manufacturingMode: 'separate',
      layout,
      plate: 0,
      selected: 'SteeringRack',
      parts: layout.parts.map(item => ({ id: item.id, name: item.id })),
      issues: [],
      canUndo: false,
    })
  })
  await settle()

  const printPill = screen.getByTestId('diagnostic-pill')
  expect(printPill.closest('.pv-diagnostic-host')?.getAttribute('data-placement')).toBe('top-end')
  expect(printPill.getAttribute('data-tone')).toBe('warn')
  expect(printPill.textContent).toContain('Overhangs · Frame (+1 more)')
  expect(printPill.textContent).toContain('1/2')
  expect(viewport.setDiagnostic).toHaveBeenLastCalledWith(null)

  fireEvent.click(printPill)
  expect(screen.queryByRole('button', { name: en.diagXray })).toBeNull()
  expect(screen.queryByRole('button', { name: en.diagPose })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.diagSelectPart }))
  expect(viewport.selectPrintPart).toHaveBeenCalledWith('Frame')
})
