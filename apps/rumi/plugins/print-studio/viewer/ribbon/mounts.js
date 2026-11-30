/**
 * Lightweight hover label pill for 3D on-mesh shape ribbon mounting pads.
 * Renders zero 2D pin bubbles; only displays one crisp glass label while hovering a pad.
 */

/**
 * Create the single projected hover label component for on-mesh mounting pads.
 * @param {object} React Renderer React instance.
 * @returns {Function} Hover label component.
 */
export function createRibbonMountLabel(React) {
  const h = React.createElement

  return function RibbonMountLabel({ viewport, hidden = false }) {
    const pillRef = React.useRef(null)
    const [info, setInfo] = React.useState(null)

    React.useLayoutEffect(() => {
      if (hidden) {
        setInfo(null)
        return
      }
      return viewport.current?.observeRibbonMountLabel?.(projected => {
        const element = pillRef.current
        if (!projected || projected.x < 3 || projected.x > 97 || projected.y < 8 || projected.y > 92) {
          if (element) element.hidden = true
          setInfo(current => (current === null ? current : null))
          return
        }
        setInfo(current => (current?.id === projected.id && current?.label === projected.label && current?.active === projected.active
          ? current
          : { id: projected.id, label: projected.label, active: projected.active }))
        if (element) {
          element.hidden = false
          element.style.setProperty('--pv-mount-x', `${projected.x.toFixed(2)}%`)
          element.style.setProperty('--pv-mount-y', `${projected.y.toFixed(2)}%`)
        }
      })
    }, [hidden, viewport])

    if (hidden) return null

    return h('div', {
      ref: pillRef,
      className: 'rumi-region-glass pv-mount-pill',
      hidden: !info,
      'data-testid': 'ribbon-mount-label',
      'data-mount-id': info?.id ?? '',
      'data-active': info?.active ? 'true' : 'false',
      'aria-hidden': !info,
    }, info?.label ?? '')
  }
}
