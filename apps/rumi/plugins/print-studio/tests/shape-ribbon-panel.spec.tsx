// @vitest-environment jsdom
/** Vertical right-aligned shape ribbon UI rendering, selection, branching, and dismissal tests. */
import * as React from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createShapeRibbonPanel } from '../viewer/ribbon/panel.js'
import { createRibbonMountLabel } from '../viewer/ribbon/mounts.js'
import { en, zh } from '../viewer/locales.js'

const stubRenderer = () => ({
  draw: vi.fn(() => true),
  clearCache: vi.fn(),
  dispose: vi.fn(),
})
const Panel = createShapeRibbonPanel(React, { createRenderer: stubRenderer })
const MountLabel = createRibbonMountLabel(React)

afterEach(cleanup)

function translator(locale: 'en' | 'zh') {
  const dict = locale === 'en' ? en : zh
  return (key: keyof typeof en, values: Record<string, string | number> = {}) =>
    dict[key].replace(/\{(\w+)\}/g, (_, k: string) => String(values[k]))
}

const sampleRibbon = {
  open: true,
  streaming: false,
  topic: 'Chest handles',
  generation: 1,
  selectedId: null as string | null,
  cards: [
    { index: 1, id: 'c1', label: 'Arch out', note: 'Sticks out', kind: 'catalog', family: 'bars', spec: { kind: 'catalog', preset: 'arch_handle', params: {} } },
    { index: 2, id: 'c2', label: 'Faceted arch', note: 'Chamfered', kind: 'catalog', family: 'bars', spec: { kind: 'catalog', preset: 'arch_handle', params: { edgeStyle: 'chamfered' } } },
  ],
}

it.each(['en', 'zh'] as const)('groups numbered previews in a single vertical ribbon with selection, back, and dismiss in %s', (locale) => {
  const t = translator(locale)
  const onSelect = vi.fn()
  const onHover = vi.fn()
  const onBack = vi.fn()
  const onDismiss = vi.fn()

  const { rerender } = render(
    <Panel ribbon={sampleRibbon} t={t} onSelect={onSelect} onHover={onHover} onBack={onBack} onDismiss={onDismiss} />,
  )

  const aside = screen.getByTestId('shape-ribbon')
  expect(aside.getAttribute('data-orientation')).toBe('vertical')
  const list = screen.getByRole('listbox', { name: t('ribbonLabel') })
  expect(list.getAttribute('aria-orientation')).toBe('vertical')
  expect(list.querySelectorAll('canvas')).toHaveLength(2)
  for (const card of sampleRibbon.cards) {
    const option = within(list).getByRole('option', { name: t('ribbonCardTitle', { index: card.index, label: card.label }) })
    expect(within(option).getByText(String(card.index)).parentElement).toBe(within(option).getByText(card.label).parentElement)
  }
  expect(screen.queryByText('Chest handles')).toBeNull()
  expect(screen.queryByRole('button', { name: t('ribbonBack') })).toBeNull()

  const card2 = screen.getByRole('option', { name: t('ribbonCardTitle', { index: 2, label: 'Faceted arch' }) })
  fireEvent.pointerEnter(card2, { pointerType: 'mouse' })
  expect(onHover).toHaveBeenLastCalledWith('c2')
  expect(onSelect).not.toHaveBeenCalled()
  fireEvent.pointerLeave(card2)
  expect(onHover).toHaveBeenLastCalledWith(null)

  fireEvent.click(card2)
  expect(onSelect).toHaveBeenCalledWith('c2')

  rerender(
    <Panel ribbon={{ ...sampleRibbon, selectedId: 'c2', canGoBack: true }} t={t} onSelect={onSelect} onBack={onBack} onDismiss={onDismiss} />,
  )

  expect(screen.getByRole('option', { selected: true })).toBe(card2)
  expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual([
    t('ribbonBack'), t('ribbonDismiss'),
  ])

  const backBtn = screen.getByRole('button', { name: t('ribbonBack') })
  fireEvent.click(backBtn)
  expect(onBack).toHaveBeenCalledTimes(1)

  fireEvent.keyDown(aside, { key: 'Escape' })
  expect(onSelect).toHaveBeenLastCalledWith(null)

  rerender(
    <Panel ribbon={{ ...sampleRibbon, selectedId: null }} t={t} onSelect={onSelect} onBack={onBack} onDismiss={onDismiss} />,
  )
  fireEvent.keyDown(card2, { key: 'Escape' })
  expect(onDismiss).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: t('ribbonDismiss') }))
  expect(onDismiss).toHaveBeenCalledTimes(2)
})

it('previews with the arrow keys and selects by number only inside the ribbon', () => {
  const onSelect = vi.fn()
  const onHover = vi.fn()
  const t = translator('en')
  render(<Panel ribbon={sampleRibbon} t={t} onSelect={onSelect} onHover={onHover} onDismiss={vi.fn()} />)
  const first = screen.getByRole('option', { name: t('ribbonCardTitle', { index: 1, label: 'Arch out' }) })
  const second = screen.getByRole('option', { name: t('ribbonCardTitle', { index: 2, label: 'Faceted arch' }) })
  React.act(() => { first.focus() })
  fireEvent.keyDown(first, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(second)
  expect(onHover).toHaveBeenLastCalledWith('c2')
  fireEvent.keyDown(second, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(first)
  fireEvent.keyDown(first, { key: 'ArrowUp' })
  expect(document.activeElement).toBe(second)
  fireEvent.keyDown(second, { key: '1', metaKey: true })
  fireEvent.keyDown(second, { key: '3' })
  fireEvent.keyDown(screen.getByTestId('shape-ribbon'), { key: '1' })
  expect(onSelect).not.toHaveBeenCalled()
  fireEvent.keyDown(second, { key: '1' })
  expect(document.activeElement).toBe(first)
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('c1')
})

it('keeps streaming placeholders out of the set of selectable parts', () => {
  const t = translator('en')
  const onHover = vi.fn()
  const { rerender } = render(
    <Panel ribbon={{ ...sampleRibbon, streaming: true, cards: [] }} t={t} onHover={onHover} />,
  )
  expect(screen.getByTestId('shape-ribbon').getAttribute('aria-busy')).toBe('true')
  expect(screen.queryAllByRole('option')).toHaveLength(0)
  rerender(<Panel ribbon={sampleRibbon} t={t} onHover={onHover} />)
  expect(screen.getByTestId('shape-ribbon').getAttribute('aria-busy')).toBe('false')
  expect(screen.getAllByRole('option')).toHaveLength(2)
  const first = screen.getByRole('option', { name: t('ribbonCardTitle', { index: 1, label: 'Arch out' }) })
  fireEvent.pointerEnter(first, { pointerType: 'touch' })
  expect(onHover).toHaveBeenLastCalledWith(null)
})

it('returns a pinned thumbnail to its resting angle after hover', () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(42)
  const cancel = vi.spyOn(window, 'cancelAnimationFrame')
  const angles = new Map<HTMLCanvasElement, number>()
  const Preview = createShapeRibbonPanel(React, {
    createRenderer: () => ({
      ...stubRenderer(),
      draw(canvas: HTMLCanvasElement, _key: string, _spec: object, { yaw }: { yaw: number }) {
        angles.set(canvas, yaw)
      },
    }),
  })
  try {
    render(<Preview ribbon={{ ...sampleRibbon, selectedId: 'c1' }} t={translator('en')} />)
    const selected = screen.getByRole('option', { selected: true })
    const canvas = selected.querySelector('canvas')
    if (!canvas) throw new Error('Missing thumbnail')
    const start = angles.get(canvas)
    expect(start).toBeDefined()
    expect(frames).not.toHaveBeenCalled()
    fireEvent.pointerEnter(selected, { pointerType: 'mouse' })
    const frame = frames.mock.lastCall?.[0]
    if (!frame) throw new Error('Missing preview animation')
    frame(performance.now() + 500)
    expect(angles.get(canvas)).not.toBe(start)
    fireEvent.pointerLeave(selected)
    expect(cancel).toHaveBeenCalledWith(42)
    expect(angles.get(canvas)).toBe(start)
  } finally {
    frames.mockRestore()
    cancel.mockRestore()
  }
})

it('hides cleanly when ribbon is closed', () => {
  const t = translator('en')
  const noop = vi.fn()
  const { rerender } = render(
    <Panel ribbon={{ ...sampleRibbon, selectedId: 'c1' }} t={t} onSelect={noop} onDismiss={noop} />,
  )
  expect(screen.getByTestId('shape-ribbon')).not.toBeNull()

  rerender(<Panel ribbon={null} t={t} onSelect={noop} onDismiss={noop} />)
  expect(screen.queryByTestId('shape-ribbon')).toBeNull()
})

it('shows a single glass hover label only when hovering a 3D on-mesh mount pad and renders zero 2D pin buttons', () => {
  let pushLabel: ((value: { id: string; label: string; active: boolean; x: number; y: number } | null) => void) | null = null
  const viewport = {
    current: {
      observeRibbonMountLabel: vi.fn((draw) => {
        pushLabel = draw
        draw(null)
        return vi.fn()
      }),
    },
  }

  const { rerender, container } = render(<MountLabel viewport={viewport} hidden={false} />)
  // Zero 2D pin buttons over the canvas.
  expect(container.querySelectorAll('button')).toHaveLength(0)
  const pill = screen.getByTestId('ribbon-mount-label')
  expect(pill.hidden).toBe(true)

  React.act(() => {
    pushLabel?.({ id: 'm1', label: 'Around Axle Center', active: true, x: 42.5, y: 54.0 })
  })
  expect(pill.hidden).toBe(false)
  expect(pill.textContent).toBe('Around Axle Center')
  expect(pill.style.getPropertyValue('--pv-mount-x')).toBe('42.50%')
  expect(pill.style.getPropertyValue('--pv-mount-y')).toBe('54.00%')

  React.act(() => { pushLabel?.(null) })
  expect(pill.hidden).toBe(true)

  rerender(<MountLabel viewport={viewport} hidden />)
  expect(screen.queryByTestId('ribbon-mount-label')).toBeNull()
})
