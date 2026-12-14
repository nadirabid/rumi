// @vitest-environment jsdom
/** The gallery lists projects; opening one starts a session in the project directory. */
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { HostObservable, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DesktopUpdatePresentation } from '../../../src/ipc.ts'

type Loaded = {
  id: string
  factory: (require: (name: string) => unknown) => { inject: string[]; apply: (ctx: object) => void }
}

let loaded: Loaded | undefined
const disposers: (() => void | Promise<void>)[] = []
const buildScript = resolve(import.meta.dirname, '../../../scripts/build-plugins.mjs')
const clientBundle = resolve(import.meta.dirname, '../lib/client.js')

beforeAll(() => {
  execFileSync(process.execPath, [buildScript, 'projects'])
  window.__ModuleLoader__ = { load: (entry: Loaded) => { loaded = entry } }
  new Function('window', readFileSync(clientBundle, 'utf8'))(window)
})

beforeEach(() => { vi.useFakeTimers() })
afterEach(async () => {
  cleanup()
  document.documentElement.removeAttribute('data-rightbar-fullscreen')
  document.documentElement.removeAttribute('data-rightbar-collapsed')
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
afterAll(() => { delete window.__ModuleLoader__ })

function translate(key: string, params?: Record<string, unknown>) {
  const template = COPY[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

const COPY: Record<string, string> = {
  title: 'Projects', new: 'New', plugins: 'Plugins', back: 'All projects', goBack: 'Back',
  openPreview: 'Open sidebar', closePreview: 'Close sidebar', fullPreview: 'Full view', regularPreview: 'Regular view',
  empty: 'No projects yet.', emptyHint: 'Make one, then ask Rumi to help build it.',
  lastActive: 'Last active {when}', failed: 'That did not work. Try again.', untitled: 'Untitled project',
  count: '{count} projects',
  open: 'Open', delete: 'Delete', deleteTitle: 'Delete "{name}"?',
  deleteMessage: "You can't get it back after this.", cancel: 'Cancel',
  updateDownloading: 'Downloading update', updateVerifying: 'Verifying',
  updateRestarting: 'Restarting…', updateRestart: 'Restart', updateRestartLabel: 'Restart to update',
}

const project = (overrides: Record<string, unknown> = {}) => ({
  id: 'p1', name: 'Dragon cup', path: '/Users/me/.rumi/workspace/p1',
  sessionIds: [], activeSessionId: null,
  createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-02T10:00:00.000Z',
  ...overrides,
})

const Icon = () => null

/** Apply the plugin into a fake context and return its handles. */
function fixture(host: {
  projects?: ReturnType<typeof project>[]
  knownSessions?: Record<string, object>
  activePanelId?: string | null
  associationOk?: boolean
  deleteOk?: boolean
  dockTab?: { id: string; kind: string }
  sidebarExpanded?: boolean
  toolbar?: (slot: string, props: { openPage: (id: string, title: string) => void }) => React.ReactNode
} = {}) {
  const sessionList = { byId: host.knownSessions ?? {} }
  type Injection = {
    hooks: { sidebar?: HostObservable<string>; sessions?: HostObservable<typeof sessionList> }
    toggleSidebar?: () => void
    toggleMode?: () => void
    openPlugins?: () => void
  }
  const injections = new Map<string, () => Injection>()
  const entries = new Map<string, React.ComponentType<Record<string, unknown>>>()
  const register = () => () => {}
  const posts: { url: string; body: unknown }[] = []
  const deletes: string[] = []
  let listed = host.projects ?? []
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      deletes.push(String(url))
      if (host.deleteOk === false) return { ok: false, status: 500, json: async () => ({}) }
      const id = new URL(String(url), 'http://rumi').searchParams.get('projectId')
      listed = listed.filter(item => item.id !== id)
      return { ok: true, status: 204, json: async () => ({}) }
    }
    if (init?.method === 'POST') {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      posts.push({ url: String(url), body })
      if (String(url).endsWith('/session')) {
        if (host.associationOk === false) return { ok: false, status: 500, json: async () => ({}) }
        const existing = listed.find(item => item.id === body.projectId)!
        const opened = { ...existing, activeSessionId: body.sessionId, updatedAt: new Date().toISOString() }
        listed = listed.map(item => item.id === opened.id ? opened : item)
        return { ok: true, status: 200, json: async () => ({ project: opened }) }
      }
      const created = project({ id: 'p2', name: 'Untitled 1' })
      listed = [created, ...listed]
      return { ok: true, json: async () => ({ project: created }) }
    }
    return { ok: true, json: async () => ({ projects: listed }) }
  }))
  const panelInfo: HostObservable<{ activePanelId: string | null }> = {
    subscribe: () => () => {},
    getSnapshot: () => ({ activePanelId: host.activePanelId ?? null }),
  }
  const handles = {
    createWorkspace: vi.fn(async () => ({ workspaceId: 'workspace-1', path: '/Users/me/.rumi/workspace/p1', title: 'p1' })),
    renameWorkspace: vi.fn(async () => ({ workspaceId: 'workspace-1', title: 'Dragon cup' })),
    renameSession: vi.fn(async (_title: string) => {}),
    connect: vi.fn(async () => 'session-new'),
    openSession: vi.fn(),
    selectPanel: vi.fn((panelId: string | null) => { host.activePanelId = panelId }),
    toggleSidebar: vi.fn(),
  }
  let expanded = host.sidebarExpanded ?? true
  const mounted = { getSnapshot: () => host.activePanelId === 'projects' ? undefined : 'session-1', subscribe: () => () => {} }
  const sidebar = {
    mounted, isExpanded: () => expanded,
    openTabIn: vi.fn(),
    tabsIn: vi.fn(() => host.dockTab === undefined ? [] : [host.dockTab]),
    toggleExpanded: vi.fn(() => { expanded = !expanded; document.documentElement.toggleAttribute('data-rightbar-collapsed', !expanded) }),
    commandTarget: vi.fn(() => ({ sessionId: 'session-1', ...(host.dockTab && { tabId: host.dockTab.id }) })),
    toggleFullscreen: vi.fn(() => { document.documentElement.toggleAttribute('data-rightbar-fullscreen') }),
  }
  const ctx = {
    sidebarRight: sidebar,
    locale: { bind: () => translate, register },
    effect: (effect: () => (() => void | Promise<void>)) => { const dispose = effect(); disposers.push(dispose); return dispose },
    slots: {
      inject: (_name: string, registerEntry: () => (() => void)) => registerEntry(),
      register: (
        options: { name: string; key?: string; inject?: () => Injection },
        component: React.ComponentType<Record<string, unknown>>,
      ) => {
        const key = options.key === undefined ? options.name : `${options.name}:${options.key}`
        if (options.inject) injections.set(key, options.inject)
        entries.set(key, component)
        return () => { entries.delete(key); injections.delete(key) }
      },
    },
    layout: { selectPanel: handles.selectPanel, toggleSidebar: handles.toggleSidebar, panelInfo },
    sessions: {
      using: vi.fn(async (
        _id: string,
        _options: object,
        callback: (reference: { binding: { session: { rename: typeof handles.renameSession } } }) => Promise<void>,
      ) => {
        await callback({ binding: { session: { rename: handles.renameSession } } })
        return { ok: true }
      }),
      list: { subscribe: () => () => {}, getSnapshot: () => sessionList },
    },
    workspaces: { create: handles.createWorkspace, rename: handles.renameWorkspace },
    uiWorkspace: { openSession: handles.openSession, connectWorkspace: handles.connect },
  }
  const definition = loaded!.factory(name => name === 'react' ? React : name === 'react-dom' ? ReactDOM : { IconPlusOutlineRegular: Icon, IconDownloadOutlineRegular: Icon, IconFolderOpenOutlineRegular: Icon, IconTrashOutlineRegular: Icon, IconChevronLeftOutlineRegular: Icon, IconPanelLeftOutlineRegular: Icon, Tooltip: ({ children }: { children: React.ReactNode }) => children })
  definition.apply(ctx)
  return {
    ...handles, posts, deletes, sidebar,
    view: (key: string) => {
      const component = entries.get(key)!
      const usePanelInfo = ((selector: (value: { activePanelId: string | null }) => unknown) =>
        selector(panelInfo.getSnapshot())) satisfies SnapshotSelectorHook<{ activePanelId: string | null }>
      const injected = injections.get(key)?.()
      const sidebarSource = injected?.hooks.sidebar
      const sessionsSource = injected?.hooks.sessions
      const useSidebar = (selector: (value: string) => unknown) =>
        selector(React.useSyncExternalStore(sidebarSource!.subscribe, sidebarSource!.getSnapshot))
      const useSessions = (selector: (value: typeof sessionList) => unknown) =>
        selector(React.useSyncExternalStore(sessionsSource!.subscribe, sessionsSource!.getSnapshot))
      return React.createElement(component, { t: translate, usePanelInfo, useSidebar, useSessions,
        renderSlot: host.toolbar ?? (() => null), ...injected })
    },
  }
}

async function settle(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

it('lists projects with their recency and opens one on click', async () => {
  const view = fixture({ projects: [project()] })
  render(view.view('main:projects'))
  await settle()
  expect(screen.getByText('Dragon cup')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Dragon cup' }))
  await settle()
  expect(view.createWorkspace).toHaveBeenCalledWith({ path: '/Users/me/.rumi/workspace/p1' })
  expect(view.renameWorkspace).not.toHaveBeenCalled()
  expect(view.connect).toHaveBeenCalledWith('workspace-1')
  expect(view.openSession).toHaveBeenCalledWith('session-new')
  expect(view.sidebar.openTabIn).toHaveBeenCalledWith('session-new', 'print-studio')
  expect(view.selectPanel).toHaveBeenCalledWith(null)
  expect(view.posts.at(-1)?.body).toEqual({ projectId: 'p1', sessionId: 'session-new', workspaceId: 'workspace-1' })
})

it('reuses the session a project already recorded', async () => {
  const known = project({ sessionIds: ['session-1'], activeSessionId: 'session-1' })
  const view = fixture({ projects: [known], knownSessions: { 'session-1': { sessionId: 'session-1' } } })
  render(view.view('main:projects'))
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Dragon cup' }))
  await settle()
  expect(view.connect).not.toHaveBeenCalled()
  expect(view.openSession).toHaveBeenCalledWith('session-1')
  expect(view.sidebar.openTabIn).toHaveBeenCalledWith('session-1', 'print-studio')
})

it('orders projects by session activity and moves a reopened project to the front', async () => {
  const editingTime = new Date('2026-10-04T10:00:00.000Z')
  vi.setSystemTime(new Date('2026-10-05T10:00:00.000Z'))
  const reopened = project({ sessionIds: ['session-1'], activeSessionId: 'session-1' })
  const created = project({ id: 'p2', name: 'New cup', updatedAt: '2026-10-03T10:00:00.000Z' })
  const edited = project({ id: 'p3', name: 'Marble run', sessionIds: ['session-3'] })
  const view = fixture({
    projects: [created, reopened, edited],
    knownSessions: { 'session-1': {}, 'session-3': { updatedAt: editingTime.valueOf() } },
  })
  render(view.view('main:projects'))
  await settle()
  const order = () => screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))
  expect(order()).toEqual(['Marble run', 'New cup', 'Dragon cup'])
  expect(screen.getByText(`Last active ${editingTime.toLocaleDateString()}`)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Dragon cup' }))
  await settle()
  expect(view.posts.at(-1)?.body).toEqual({ projectId: 'p1', sessionId: 'session-1' })
  expect(order()).toEqual(['Dragon cup', 'Marble run', 'New cup'])
})

it.each([true, false])('reopens a recorded project with its sidebar expanded=%s', async (expanded) => {
  const known = project({ sessionIds: ['session-1'], activeSessionId: 'session-1' })
  const view = fixture({
    projects: [known], knownSessions: { 'session-1': { sessionId: 'session-1' } },
    dockTab: { id: 'preview', kind: 'print-studio' }, sidebarExpanded: expanded,
  })
  render(view.view('main:projects'))
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Dragon cup' }))
  await settle()
  expect(view.selectPanel).toHaveBeenCalledWith(null)
  expect(view.sidebar.openTabIn).toHaveBeenCalledTimes(expanded ? 0 : 1)
})

it('shows an empty gallery with an invitation', async () => {
  const view = fixture({ projects: [] })
  render(view.view('main:projects'))
  await settle()
  expect(screen.getByText(COPY.empty)).toBeTruthy()
  expect(screen.getByText(COPY.emptyHint)).toBeTruthy()
})

it('creates a project from the New control and leaves its session unpinned for automatic naming', async () => {
  const view = fixture({ projects: [], activePanelId: 'projects' })
  render(view.view('shell.leading'))
  await settle()
  fireEvent.click(screen.getByRole('button', { name: COPY.new }))
  await settle()
  expect(view.posts[0]?.body).toEqual({})
  expect(view.renameSession).not.toHaveBeenCalled()
  expect(view.openSession).toHaveBeenCalled()
  expect(view.sidebar.openTabIn).toHaveBeenCalledWith('session-new', 'print-studio')
})

it('updates the header and gallery live when the host publishes an automatic project rename', async () => {
  const listeners = new Map<string, ((event: { data: string }) => void)[]>()
  const close = vi.fn()
  class FakeEventSource {
    constructor(public url: string) {}
    addEventListener(type: string, listener: (event: { data: string }) => void) {
      const list = listeners.get(type) ?? []
      list.push(listener)
      listeners.set(type, list)
    }
    removeEventListener(type: string, listener: (event: { data: string }) => void) {
      listeners.set(type, (listeners.get(type) ?? []).filter(item => item !== listener))
    }
    close = close
  }
  vi.stubGlobal('EventSource', FakeEventSource)

  const untitled = project({ id: 'p-auto', name: 'Untitled 1', nameSource: 'default', thumbnailVersion: '7' })
  const view = fixture({ projects: [untitled] })
  render(<>{view.view('main:projects')}{view.view('shell.leading')}</>)
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Untitled 1' }))
  await settle()
  expect(document.querySelector('.rumi-header-title')?.textContent).toBe('Untitled 1')

  act(() => {
    for (const listener of listeners.get('project-updated') ?? []) {
      listener({ data: JSON.stringify({ project: { id: 'p-auto', name: 'Spinning Mars Rover', nameSource: 'auto' } }) })
    }
  })

  expect(document.querySelector('.rumi-header-title')?.textContent).toBe('Spinning Mars Rover')
  expect(screen.getByRole('button', { name: 'Spinning Mars Rover' })).toBeTruthy()
  expect(document.querySelector('.rumi-project-cover img')?.getAttribute('src')).toBe('/api/rumi-projects/thumbnail?projectId=p-auto&v=7')
})

it('returns to the gallery without ending the session', async () => {
  const view = fixture({ projects: [project()] })
  render(view.view('shell.leading'))
  await settle()
  fireEvent.click(screen.getByRole('button', { name: COPY.back }))
  expect(view.selectPanel).toHaveBeenCalledWith('projects')
})

it('collapses the navigation column and opens home once the frame exists', async () => {
  const frame = document.createElement('div')
  frame.setAttribute('data-shell-overlay', '')
  document.body.append(frame)
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 0 })
  const view = fixture()
  expect(view.toggleSidebar).toHaveBeenCalledOnce()
  expect(view.selectPanel).toHaveBeenCalledWith('projects')
  frame.remove()
})

it('leaves an already collapsed column alone', async () => {
  const frame = document.createElement('div')
  frame.setAttribute('data-shell-overlay', '')
  frame.setAttribute('data-sidebar-collapsed', '')
  document.body.append(frame)
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 0 })
  const view = fixture()
  expect(view.toggleSidebar).not.toHaveBeenCalled()
  expect(view.selectPanel).toHaveBeenCalledWith('projects')
  frame.remove()
})

it('opens projects even when their display name is already a workspace title', async () => {
  const view = fixture({ projects: [project({ name: 'Untitled project' })] })
  view.renameWorkspace.mockRejectedValue(new Error('workspace/name-conflict'))
  render(view.view('main:projects'))
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Untitled project' }))
  await settle()
  expect(view.openSession).toHaveBeenCalledWith('session-new')
  expect(view.sidebar.openTabIn).toHaveBeenCalledWith('session-new', 'print-studio')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps the gallery open when saving the session association fails', async () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const view = fixture({ projects: [project()], associationOk: false })
    render(view.view('main:projects'))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Dragon cup' }))
    await settle()
    expect(view.openSession).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe(COPY.failed)
    expect(report).toHaveBeenCalled()
  } finally {
    report.mockRestore()
  }
})

it('leaves project selection on the home page instead of the conversation hero', () => {
  const view = fixture({ projects: [] })
  render(view.view('conversation.hero.workspace'))
  expect(document.body.textContent).toBe('')
  expect(screen.queryByRole('combobox')).toBeNull()
})

it('shows the opened project name in the header and keeps New available', async () => {
  const view = fixture({ projects: [project({ name: 'Dragon cup' })] })
  render(<>{view.view('main:projects')}{view.view('shell.leading')}</>)
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Dragon cup' }))
  await settle()
  expect(document.querySelector('.rumi-header-title')?.textContent).toBe('Dragon cup')
  expect(screen.getByRole('button', { name: COPY.new })).toBeTruthy()
  expect(screen.getByRole('button', { name: COPY.back })).toBeTruthy()
})

it('keeps sidebar controls before New and reopens the collapsed sidebar', async () => {
  const view = fixture({ projects: [project()] })
  render(view.view('shell.leading'))
  expect([...document.querySelectorAll('.rumi-header-actions button')].map(button => button.getAttribute('aria-label')))
    .toEqual(['Full view', 'Close sidebar', 'Plugins', 'New'])
  fireEvent.click(screen.getByRole('button', { name: 'Full view' }))
  await settle()
  expect(view.sidebar.toggleFullscreen).toHaveBeenCalledWith({ sessionId: 'session-1' })
  fireEvent.click(screen.getByRole('button', { name: 'Regular view' }))
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Close sidebar' }))
  await settle()
  expect(screen.getByRole('button', { name: 'Full view' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Open sidebar' }))
  await settle()
  expect(screen.getByRole('button', { name: 'Close sidebar' }).getAttribute('aria-expanded')).toBe('true')
  expect(view.sidebar.toggleExpanded).toHaveBeenCalledTimes(2)
})

it('shows background update progress and restarts directly only after verification', async () => {
  let publish: (value: DesktopUpdatePresentation) => void = () => {}
  let initial: (value: DesktopUpdatePresentation) => void = () => {}
  const restart = vi.fn(async () => {})
  const dispose = vi.fn()
  vi.stubGlobal('dshDesktop', { updates: {
    status: () => new Promise<DesktopUpdatePresentation>(resolve => { initial = resolve }),
    subscribe: (listener: typeof publish) => { publish = listener; return dispose },
    restart,
  } })
  const view = fixture({ activePanelId: 'projects' })
  const toolbar = render(view.view('shell.leading'))

  act(() => { publish({ phase: 'downloading', percent: 64 }) })
  await act(async () => { initial({ phase: 'idle' }) })
  expect(screen.getByRole('progressbar', { name: 'Downloading update' }).getAttribute('aria-valuenow')).toBe('64')
  expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull()

  act(() => { publish({ phase: 'verifying', percent: 100 }) })
  expect(screen.getByRole('status', { name: 'Verifying' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull()

  act(() => { publish({ phase: 'ready' }) })
  const button = screen.getByRole('button', { name: 'Restart to update' })
  expect(button.textContent).toBe('Restart')
  expect(button.nextElementSibling).toBe(screen.getByRole('button', { name: COPY.plugins }))
  expect(restart).not.toHaveBeenCalled()
  fireEvent.click(button)
  expect(restart).toHaveBeenCalledOnce()

  act(() => { publish({ phase: 'installing' }) })
  expect(screen.getByRole('status', { name: 'Restarting…' }).textContent).toBe('Restarting…')
  expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull()

  act(() => { publish({ phase: 'error', version: '1.0.2', failure: 'install' }) })
  const retryButton = screen.getByRole('button', { name: 'Restart to update' })
  expect(retryButton.textContent).toBe('Restart')
  fireEvent.click(retryButton)
  expect(restart).toHaveBeenCalledTimes(2)

  act(() => { publish({ phase: 'error', version: '1.0.2', failure: 'download' }) })
  expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull()

  toolbar.unmount()
  expect(dispose).toHaveBeenCalledOnce()
})

it.each(['projects', null])('opens Plugins from the glass toolbar on panel %s', (activePanelId) => {
  const view = fixture({ activePanelId })
  render(view.view('shell.leading'))
  const plugins = screen.getByRole('button', { name: COPY.plugins })
  const create = screen.getByRole('button', { name: COPY.new })
  expect(plugins.classList.contains('rumi-glass')).toBe(true)
  expect(create.classList.contains('rumi-glass')).toBe(true)
  expect(plugins.nextElementSibling).toBe(create)
  fireEvent.click(plugins)
  expect(view.selectPanel).toHaveBeenCalledWith('plugins')
  expect(view.connect).not.toHaveBeenCalled()
  expect(view.posts).toEqual([])
})

it.each(['projects', null])('returns from a toolbar page to its opening panel %s', activePanelId => {
  const view = fixture({ activePanelId, toolbar: (slot, { openPage }) => {
    expect(slot).toBe('rumi.projects.toolbar')
    return <button aria-label="Badges" onClick={() => openPage('print-studio-badges', 'Badges')} />
  } })
  render(view.view('shell.leading'))
  const actions = [...document.querySelectorAll('.rumi-header-actions button')].map(button => button.getAttribute('aria-label'))
  expect(actions.slice(-3)).toEqual(['Badges', 'Plugins', 'New'])
  fireEvent.click(screen.getByRole('button', { name: 'Badges' }))
  expect(view.selectPanel).toHaveBeenLastCalledWith('print-studio-badges')
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(view.selectPanel).toHaveBeenLastCalledWith(activePanelId)
})

it('omits sidebar controls on the project gallery', () => {
  const view = fixture({ activePanelId: 'projects' })
  render(view.view('shell.leading'))
  expect(screen.queryByRole('button', { name: 'Open sidebar' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Close sidebar' })).toBeNull()
  expect(screen.getByRole('button', { name: 'New' })).toBeTruthy()
})

it('loads saved covers as lazy images and falls back when a cover cannot be read', async () => {
  const view = fixture({ projects: [project({ thumbnailVersion: '42' })] })
  const { container } = render(view.view('main:projects'))
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  const image = container.querySelector('.rumi-project-cover img')!
  expect(image.getAttribute('src')).toBe('/api/rumi-projects/thumbnail?projectId=p1&v=42')
  expect(image.getAttribute('loading')).toBe('lazy')
  expect(container.querySelector('canvas')).toBeNull()
  fireEvent.error(image)
  expect(container.querySelector('.rumi-project-cover img')).toBeNull()
  expect(container.querySelector('.rumi-project-initial')).not.toBeNull()
})

async function askToDelete(view: ReturnType<typeof fixture>, name = 'Dragon cup') {
  render(view.view('main:projects'))
  await settle()
  fireEvent.contextMenu(screen.getByRole('button', { name }), { clientX: 40, clientY: 60 })
  fireEvent.click(screen.getByRole('menuitem', { name: COPY.delete }))
}

it('opens a context menu on right-click with Open focused first', async () => {
  const view = fixture({ projects: [project()] })
  render(view.view('main:projects'))
  await settle()
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Dragon cup' }), { clientX: 40, clientY: 60 })
  const items = screen.getAllByRole('menuitem')
  expect(screen.getByRole('menu')).toBeTruthy()
  expect(items.map(item => item.textContent)).toEqual([COPY.open, COPY.delete])
  expect(document.activeElement).toBe(items[0])
  fireEvent.keyDown(items[0], { key: 'ArrowUp' })
  expect(document.activeElement).toBe(items[1])
  fireEvent.keyDown(items[1], { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dragon cup' }))
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Dragon cup' }))
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('menu')).toBeNull()
})

it('asks before deleting and leaves the project when cancelled', async () => {
  const view = fixture({ projects: [project()] })
  await askToDelete(view)
  const alert = screen.getByRole('alertdialog')
  expect(alert.getAttribute('aria-modal')).toBe('true')
  expect(screen.getByText('Delete "Dragon cup"?')).toBeTruthy()
  expect(alert.getAttribute('aria-describedby')).not.toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: COPY.cancel }))
  fireEvent.click(screen.getByRole('button', { name: COPY.cancel }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(screen.getByRole('button', { name: 'Dragon cup' })).toBeTruthy()
  expect(view.deletes).toEqual([])
})

it('deletes the project once confirmed', async () => {
  const view = fixture({ projects: [project()] })
  await askToDelete(view)
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: COPY.delete }))
  await settle()
  expect(view.deletes).toEqual(['/api/rumi-projects?projectId=p1'])
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Dragon cup' })).toBeNull()
})

it('keeps the project and reports the failure when deleting fails', async () => {
  const view = fixture({ projects: [project()], deleteOk: false })
  await askToDelete(view)
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: COPY.delete }))
  await settle()
  expect(view.deletes).toHaveLength(1)
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(screen.getByRole('button', { name: 'Dragon cup' })).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toBe(COPY.failed)
})
