/**
 * The Print Studio ribbon previews numbered parts with one shared WebGL renderer.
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
 * @param {object} primitives Optional `createRenderer` override for thumbnail rendering.
 * @returns {Function} Localized vertical right-aligned shape ribbon component.
 */
export function createShapeRibbonPanel(React, { createRenderer = createRibbonRenderer }) {
  const h = React.createElement

  function BackIcon() {
    return h('svg', {
      width: 11, height: 11, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true',
    }, h('path', {
      d: 'M7.5 2.25L3.75 6L7.5 9.75',
      stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    }))
  }

  function CloseIcon() {
    return h('svg', {
      width: 11, height: 11, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true',
    }, h('path', {
      d: 'M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5',
      stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
    }))
  }

  return function ShapeRibbonPanel({ ribbon, t, onSelect, onHover, onBack, onDismiss }) {
    const [hoveredId, setHoveredId] = React.useState(null)
    const rendererRef = React.useRef(null)
    const canvasesRef = React.useRef(new Map())
    const cards = ribbon?.cards ?? []
    const selectedId = ribbon?.selectedId ?? null
    const selectedCard = cards.find(card => card.id === selectedId) ?? null
    const open = Boolean(ribbon?.open)

    React.useEffect(() => () => {
      rendererRef.current?.dispose()
      rendererRef.current = null
      canvasesRef.current.clear()
    }, [])

    React.useEffect(() => {
      if (!open) setHoveredId(null)
    }, [open, ribbon?.generation])

    React.useEffect(() => {
      onHover?.(open ? hoveredId : null)
    }, [open, hoveredId, onHover])

    React.useEffect(() => () => { onHover?.(null) }, [onHover])

    const drawCard = React.useCallback((card, yaw) => {
      const canvas = canvasesRef.current.get(card.id)
      if (!canvas) return
      if (!rendererRef.current) rendererRef.current = createRenderer()
      const key = `${ribbon?.generation ?? 0}:${card.id}`
      rendererRef.current.draw(canvas, key, card.spec, { yaw })
    }, [ribbon?.generation])

    // Return idle parts to the same viewing angle for side-by-side comparison.
    React.useEffect(() => {
      if (!open || cards.length === 0) return
      for (const card of cards) drawCard(card, BASE_YAW)
      const active = cards.find(card => card.id === hoveredId)
      if (!active || prefersReducedMotion()) return
      const start = performance.now()
      const step = now => {
        drawCard(active, BASE_YAW + (now - start) * SPIN_RAD_PER_SEC / 1000)
        frameId = requestAnimationFrame(step)
      }
      let frameId = requestAnimationFrame(step)
      return () => cancelAnimationFrame(frameId)
    }, [open, hoveredId, cards, drawCard])

    if (!open) return null

    const skeletonCount = ribbon.streaming ? Math.max(0, 4 - cards.length) : 0

    const bindCanvas = cardId => element => {
      if (element) {
        canvasesRef.current.set(cardId, element)
      } else {
        canvasesRef.current.delete(cardId)
      }
    }

    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setHoveredId(null)
        if (selectedCard) onSelect(null)
        else onDismiss()
        return
      }
      if (event.altKey || event.ctrlKey || event.metaKey || !event.target.dataset.cardId) return
      const index = cards.findIndex(card => card.id === event.target.dataset.cardId)
      let next
      switch (event.key) {
        case 'ArrowDown': next = (index + 1) % cards.length; break
        case 'ArrowUp': next = (index + cards.length - 1) % cards.length; break
        case 'Home': next = 0; break
        case 'End': next = cards.length - 1; break
        default:
          next = cards.findIndex(card => String(card.index) === event.key)
          if (next < 0) return
          if (!event.repeat && cards[next].id !== selectedId) onSelect(cards[next].id)
      }
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.querySelectorAll('[role="option"]')[next].focus()
      setHoveredId(cards[next].id)
    }

    return h('aside', {
      className: 'pv-ribbon',
      'aria-label': t('ribbonLabel'),
      'aria-busy': Boolean(ribbon.streaming),
      'data-testid': 'shape-ribbon',
      'data-orientation': 'vertical',
      'data-streaming': ribbon.streaming ? 'true' : 'false',
      onKeyDown,
    },
    h('div', { className: 'pv-ribbon-column' },
      h('div', { className: 'pv-ribbon-top-controls' },
        ribbon.canGoBack && onBack && h('button', {
          type: 'button', className: 'pv-ribbon-glass pv-ribbon-icon-btn pv-ribbon-back',
          'aria-label': t('ribbonBack'), title: t('ribbonBack'),
          onClick: onBack,
        }, h(BackIcon)),
        h('button', {
          type: 'button', className: 'pv-ribbon-glass pv-ribbon-icon-btn pv-ribbon-close',
          'aria-label': t('ribbonDismiss'), title: t('ribbonDismiss'),
          onClick: onDismiss,
        }, h(CloseIcon))),
      h('div', { className: 'pv-ribbon-tray' },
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
            'aria-label': t('ribbonCardTitle', { index: card.index, label: card.label }),
            'data-card-id': card.id,
            'data-card-index': card.index,
            title: tooltip,
            onClick: () => onSelect(card.id),
            onPointerEnter: event => { if (event.pointerType !== 'touch') setHoveredId(card.id) },
            onPointerLeave: () => setHoveredId(current => (current === card.id ? null : current)),
            onFocus: event => { if (event.currentTarget.matches(':focus-visible')) setHoveredId(card.id) },
            onBlur: () => setHoveredId(current => (current === card.id ? null : current)),
          },
          h('canvas', { className: 'pv-ribbon-canvas', 'aria-hidden': 'true', ref: bindCanvas(card.id) }),
          h('span', { className: 'pv-ribbon-caption' },
            h('span', { className: 'pv-ribbon-badge', 'aria-hidden': 'true' }, card.index),
            h('span', { className: 'pv-ribbon-label' }, card.label)))
        }),
        Array.from({ length: skeletonCount }, (_, idx) => h('div', {
          key: `skeleton-${idx}`,
          className: 'pv-ribbon-skeleton',
          'aria-hidden': 'true',
        }))))))
  }
}
