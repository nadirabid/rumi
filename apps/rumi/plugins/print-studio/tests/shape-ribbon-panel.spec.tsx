// @vitest-environment jsdom
/** Vertical right-aligned shape ribbon UI rendering, selection, branching, and dismissal tests. */
import * as React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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

it.each(['en', 'zh'] as const)('renders vertical right-aligned floating glass cards with no action dock and handles selection, back, and dismiss in %s', (locale) => {
  const t = translator(locale)
  const onSelect = vi.fn()
  const onHover = vi.fn()
  const onBack = vi.fn()
  const onDismiss = vi.fn()

  const { rerender, container } = render(
    <Panel ribbon={sampleRibbon} t={t} onSelect={onSelect} onHover={onHover} onBack={onBack} onDismiss={onDismiss} />,
  )

  const aside = screen.getByTestId('shape-ribbon')
  expect(aside.getAttribute('data-orientation')).toBe('vertical')
  expect(screen.getByRole('listbox').getAttribute('aria-orientation')).toBe('vertical')
  expect(screen.queryByText('Chest handles')).toBeNull()
  // Cards float individually with Liquid Glass; the outer tray carries no glass background panel.
  expect(container.querySelector('.pv-ribbon-tray')?.classList.contains('pv-ribbon-glass')).toBe(false)
  expect(container.querySelector('.pv-ribbon-card')?.classList.contains('pv-ribbon-glass')).toBe(true)
  expect(screen.queryByRole('button', { name: t('ribbonBack') })).toBeNull()

  const card2 = screen.getByRole('option', { name: t('ribbonCardTitle', { index: 2, label: 'Faceted arch' }) })
  fireEvent.mouseEnter(card2)
  expect(onHover).toHaveBeenLastCalledWith('c2')
  fireEvent.mouseLeave(card2)
  expect(onHover).toHaveBeenLastCalledWith(null)

  fireEvent.click(card2)
  expect(onSelect).toHaveBeenCalledWith('c2')

  rerender(
    <Panel ribbon={{ ...sampleRibbon, selectedId: 'c2', canGoBack: true }} t={t} onSelect={onSelect} onBack={onBack} onDismiss={onDismiss} />,
  )

  // No floating Use / More like this action pill renders when a card is selected.
  expect(screen.queryByRole('button', { name: t('ribbonUse', { index: 2 }) })).toBeNull()
  expect(screen.queryByRole('button', { name: t('ribbonMoreLike') })).toBeNull()

  const backBtn = screen.getByRole('button', { name: t('ribbonBack') })
  fireEvent.click(backBtn)
  expect(onBack).toHaveBeenCalledTimes(1)

  // Escape clears selection first; second Escape dismisses.
  fireEvent.keyDown(aside, { key: 'Escape' })
  expect(onSelect).toHaveBeenLastCalledWith(null)

  rerender(
    <Panel ribbon={{ ...sampleRibbon, selectedId: null }} t={t} onSelect={onSelect} onBack={onBack} onDismiss={onDismiss} />,
  )
  fireEvent.click(screen.getByRole('button', { name: t('ribbonDismiss') }))
  expect(onDismiss).toHaveBeenCalledTimes(1)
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
      observeRibbonMountLabel: vi.fn(draw => {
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
