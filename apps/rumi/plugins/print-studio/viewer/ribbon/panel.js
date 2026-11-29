/**
 * Vertical right-aligned Apple Liquid Glass 3D shape ribbon UI for the Print Studio viewer.
 * Renders streaming 3D piece cards through a single shared WebGL turntable renderer.
 */
import { createRibbonRenderer } from './renderer.js'

const BASE_YAW = -0.62
const SPIN_RAD_PER_SEC = 0.85

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Bind the vertical shape ribbon component to the shell's React runtime and UI primitives.
 * @param {object} React Shell React instance.
 * @param {object} primitives Shared UI primitives (`Button`) and optional `createRenderer` override.
 * @returns {Function} Localized vertical right-aligned shape ribbon component.
 */
export function createShapeRibbonPanel(React, { Button, createRenderer = createRibbonRenderer }) {
  const h = React.createElement

  function CloseIcon() {
    return h('svg', {
      width: 11, height: 11, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true',
    }, h('path', {
      d: 'M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5',
      stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
    }))
  }

  return function ShapeRibbonPanel({ ribbon, working = false, busy = false, t, onSelect, onVary, onUse, onDismiss }) {
    const [hoveredId, setHoveredId] = React.useState(null)
    const rendererRef = React.useRef(null)
    const canvasesRef = React.useRef(new Map())
    const yawsRef = React.useRef(new Map())
    const cards = ribbon?.cards ?? []
    const selectedId = ribbon?.selectedId ?? null
    const selectedCard = cards.find(card => card.id === selectedId) ?? null
    const open = Boolean(ribbon?.open)

    React.useEffect(() => () => {
      rendererRef.current?.dispose()
      rendererRef.current = null
      canvasesRef.current.clear()
      yawsRef.current.clear()
    }, [])

    React.useEffect(() => {
      if (!open) setHoveredId(null)
    }, [open, ribbon?.generation])

    const drawCard = React.useCallback((card, yaw) => {
      const canvas = canvasesRef.current.get(card.id)
      if (!canvas) return
      if (!rendererRef.current) rendererRef.current = createRenderer()
      const key = `${ribbon?.generation ?? 0}:${card.id}`
      rendererRef.current.draw(canvas, key, card.spec, { yaw, selected: card.id === selectedId })
    }, [ribbon?.generation, selectedId])

    // Draw every visible card whenever streaming adds cards or selection changes.
    React.useEffect(() => {
      if (!open || cards.length === 0) return
      for (const card of cards) {
        const yaw = yawsRef.current.get(card.id) ?? BASE_YAW
        drawCard(card, yaw)
      }
    }, [open, cards, selectedId, ribbon?.generation, drawCard])

    // Run a single turntable loop only while a card is hovered or selected.
    React.useEffect(() => {
      if (!open || prefersReducedMotion()) return
      const activeIds = new Set()
      if (hoveredId) activeIds.add(hoveredId)
      if (selectedId) activeIds.add(selectedId)
      const activeCards = cards.filter(card => activeIds.has(card.id))
      if (activeCards.length === 0) return
      let frameId = null
      let lastTime = performance.now()
      const step = now => {
        const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000))
        lastTime = now
        for (const card of activeCards) {
          const nextYaw = (yawsRef.current.get(card.id) ?? BASE_YAW) + dt * SPIN_RAD_PER_SEC
          yawsRef.current.set(card.id, nextYaw)
          drawCard(card, nextYaw)
        }
        frameId = requestAnimationFrame(step)
      }
      frameId = requestAnimationFrame(step)
      return () => { if (frameId !== null) cancelAnimationFrame(frameId) }
    }, [open, hoveredId, selectedId, cards, drawCard])

    if (!open) return null

    const topic = ribbon.topic || t('ribbonMatching')
    const skeletonCount = ribbon.streaming ? Math.max(0, 4 - cards.length) : 0

    const bindCanvas = cardId => element => {
      if (element) {
        canvasesRef.current.set(cardId, element)
        const card = cards.find(item => item.id === cardId)
        if (card) drawCard(card, yawsRef.current.get(cardId) ?? BASE_YAW)
      } else {
        canvasesRef.current.delete(cardId)
      }
    }

    const onKeyDown = event => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (selectedCard) onSelect(null)
      else onDismiss()
    }

    return h('aside', {
      className: 'pv-ribbon',
      'aria-label': t('ribbonLabel'),
      'data-testid': 'shape-ribbon',
      'data-orientation': 'vertical',
      onKeyDown,
    },
    selectedCard && h('div', {
      className: 'pv-ribbon-glass pv-ribbon-actions',
      role: 'group',
      'aria-label': t('ribbonSelected', { index: selectedCard.index, label: selectedCard.label }),
    },
    h('div', { className: 'pv-ribbon-selected-meta' },
      h('span', { className: 'pv-ribbon-selected-num', 'aria-hidden': 'true' }, selectedCard.index),
      h('span', { className: 'pv-ribbon-selected-name', title: selectedCard.note || selectedCard.label }, selectedCard.label)),
    h(Button, {
      variant: 'primary', size: 'sm', className: 'pv-ribbon-btn pv-ribbon-btn-primary',
      disabled: working || busy,
      onClick: () => onUse(selectedCard.id),
    }, t('ribbonUse', { index: selectedCard.index })),
    h(Button, {
      variant: 'ghost', size: 'sm', className: 'pv-ribbon-btn',
      disabled: busy || ribbon.streaming,
      onClick: () => onVary(selectedCard.id),
    }, t('ribbonMoreLike'))),
    h('div', { className: 'pv-ribbon-glass pv-ribbon-tray' },
      h('div', { className: 'pv-ribbon-header' },
        h('span', { className: 'pv-ribbon-dot', 'data-streaming': ribbon.streaming ? 'true' : 'false', 'aria-hidden': 'true' }),
        h('span', { className: 'pv-ribbon-topic', title: topic }, topic),
        h('button', {
          type: 'button', className: 'pv-ribbon-close',
          'aria-label': t('ribbonDismiss'), title: t('ribbonDismiss'),
          onClick: onDismiss,
        }, h(CloseIcon))),
      h('div', {
        className: 'pv-ribbon-track',
        role: 'listbox',
        'aria-label': t('ribbonLabel'),
        'aria-orientation': 'vertical',
      },
      cards.map(card => {
        const isSelected = card.id === selectedId
        const tooltip = card.note ? `${card.label} — ${card.note}` : card.label
        return h('button', {
          key: card.id,
          type: 'button',
          className: 'pv-ribbon-card',
          role: 'option',
          'aria-selected': isSelected,
          'aria-pressed': isSelected,
          'aria-label': t('ribbonCardTitle', { index: card.index, label: card.label }),
          'data-card-id': card.id,
          'data-card-index': card.index,
          title: tooltip,
          onClick: () => onSelect(card.id),
          onMouseEnter: () => setHoveredId(card.id),
          onMouseLeave: () => setHoveredId(current => (current === card.id ? null : current)),
          onFocus: () => setHoveredId(card.id),
          onBlur: () => setHoveredId(current => (current === card.id ? null : current)),
        },
        h('span', { className: 'pv-ribbon-badge', 'aria-hidden': 'true' }, card.index),
        h('canvas', { className: 'pv-ribbon-canvas', 'aria-hidden': 'true', ref: bindCanvas(card.id) }),
        h('span', { className: 'pv-ribbon-label' }, card.label))
      }),
      Array.from({ length: skeletonCount }, (_, idx) => h('div', {
        key: `skeleton-${idx}`,
        className: 'pv-ribbon-skeleton',
        'aria-hidden': 'true',
      })))))
  }
}
