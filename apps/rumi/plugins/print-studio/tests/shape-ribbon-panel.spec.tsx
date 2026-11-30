// @vitest-environment jsdom
/** Vertical right-aligned shape ribbon UI rendering, selection, branching, and dismissal tests. */
import * as React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createShapeRibbonPanel } from '../viewer/ribbon/panel.js'
import { en, zh } from '../viewer/locales.js'

const Button = ({ children, variant: _variant, size: _size, ...props }: React.ComponentProps<'button'> & { variant?: string; size?: string }) => (
  <button type="button" {...props}>{children}</button>
)
const stubRenderer = () => ({
  draw: vi.fn(() => true),
  clearCache: vi.fn(),
  dispose: vi.fn(),
})
const Panel = createShapeRibbonPanel(React, { Button, createRenderer: stubRenderer })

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

it.each(['en', 'zh'] as const)('renders vertical right-aligned floating glass cards and handles selection, back, and dismiss in %s', (locale) => {
  const t = translator(locale)
  const onSelect = vi.fn()
  const onVary = vi.fn()
  const onUse = vi.fn()
  const onBack = vi.fn()
  const onDismiss = vi.fn()

  const { rerender, container } = render(
    <Panel ribbon={sampleRibbon} working={false} busy={false} t={t} onSelect={onSelect} onVary={onVary} onUse={onUse} onBack={onBack} onDismiss={onDismiss} />,
  )

  const aside = screen.getByTestId('shape-ribbon')
  expect(aside.getAttribute('data-orientation')).toBe('vertical')
  expect(screen.getByRole('listbox').getAttribute('aria-orientation')).toBe('vertical')
  expect(screen.queryByText('Chest handles')).toBeNull()
  // Cards float individually with Liquid Glass; the outer tray carries no glass background panel.
  expect(container.querySelector('.pv-ribbon-tray')?.classList.contains('pv-ribbon-glass')).toBe(false)
  expect(container.querySelector('.pv-ribbon-card')?.classList.contains('pv-ribbon-glass')).toBe(true)
  expect(screen.queryByRole('button', { name: t('ribbonBack') })).toBeNull()

  // Action dock stays hidden until a card is picked.
  expect(screen.queryByRole('button', { name: t('ribbonMoreLike') })).toBeNull()

  fireEvent.click(screen.getByRole('option', { name: t('ribbonCardTitle', { index: 2, label: 'Faceted arch' }) }))
  expect(onSelect).toHaveBeenCalledWith('c2')

  rerender(
    <Panel ribbon={{ ...sampleRibbon, selectedId: 'c2', canGoBack: true }} working={false} busy={false} t={t} onSelect={onSelect} onVary={onVary} onUse={onUse} onBack={onBack} onDismiss={onDismiss} />,
  )

  const backBtn = screen.getByRole('button', { name: t('ribbonBack') })
  fireEvent.click(backBtn)
  expect(onBack).toHaveBeenCalledTimes(1)

  const useBtn = screen.getByRole('button', { name: t('ribbonUse', { index: 2 }) })
  const varyBtn = screen.getByRole('button', { name: t('ribbonMoreLike') })
  fireEvent.click(varyBtn)
  expect(onVary).toHaveBeenCalledWith('c2')
  fireEvent.click(useBtn)
  expect(onUse).toHaveBeenCalledWith('c2')

  // Escape clears selection first; second Escape dismisses.
  fireEvent.keyDown(aside, { key: 'Escape' })
  expect(onSelect).toHaveBeenLastCalledWith(null)

  rerender(
    <Panel ribbon={{ ...sampleRibbon, selectedId: null }} working={false} busy={false} t={t} onSelect={onSelect} onVary={onVary} onUse={onUse} onBack={onBack} onDismiss={onDismiss} />,
  )
  fireEvent.click(screen.getByRole('button', { name: t('ribbonDismiss') }))
  expect(onDismiss).toHaveBeenCalledTimes(1)
})

it('disables Use while the agent is working and hides when closed', () => {
  const t = translator('en')
  const noop = vi.fn()
  const { rerender } = render(
    <Panel ribbon={{ ...sampleRibbon, selectedId: 'c1' }} working busy={false} t={t} onSelect={noop} onVary={noop} onUse={noop} onDismiss={noop} />,
  )
  expect(screen.getByRole('button', { name: t('ribbonUse', { index: 1 }) }).hasAttribute('disabled')).toBe(true)

  rerender(<Panel ribbon={null} working={false} busy={false} t={t} onSelect={noop} onVary={noop} onUse={noop} onDismiss={noop} />)
  expect(screen.queryByTestId('shape-ribbon')).toBeNull()
})
