/** Liquid Glass diagnostic finding pill, expandable detail card, and projected 3D contact beacon. */

function formatNumber(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)).toString() : ''
}

function formatQuantity(value, unit, t) {
  if (!Number.isFinite(value)) return ''
  const formatted = formatNumber(value)
  if (unit === 'deg') return t('diagUnitDeg', { value: formatted })
  if (unit === 'mm') return t('diagUnitMm', { value: formatted })
  return formatted
}

const PRINT_TITLE_KEYS = {
  overhangs: 'diagOverhangsTitle',
  floating_islands: 'diagFloatingIslandsTitle',
  tip_over_risk: 'diagTipOverTitle',
  trapped_overhangs: 'diagTrappedOverhangsTitle',
  small_bed_contact: 'diagSmallBedTitle',
}

const PRINT_DETAIL_KEYS = {
  overhangs: 'diagOverhangsDetail',
  floating_islands: 'diagFloatingIslandsDetail',
  tip_over_risk: 'diagTipOverDetail',
  trapped_overhangs: 'diagTrappedOverhangsDetail',
  small_bed_contact: 'diagSmallBedDetail',
}

/**
 * Format a short localized metric label for the 3D contact beacon.
 * @param {object | null} finding Active structured diagnostic finding.
 * @param {Function} t Locale formatter.
 * @returns {string | null} Short localized tag, or null when no numeric metric applies.
 */
export function diagnosticBeaconLabel(finding, t) {
  if (!finding) return null
  if (finding.code === 'coupling_not_driven' && finding.coupling
    && Number.isFinite(finding.coupling.actual) && Number.isFinite(finding.coupling.expected)) {
    const unit = finding.coupling.followerUnit ?? 'mm'
    return t('diagBeaconRatio', {
      actual: formatNumber(finding.coupling.actual),
      expected: formatQuantity(finding.coupling.expected, unit, t),
    })
  }
  if (!Number.isFinite(finding.metricMm)) return null
  const mm = formatNumber(finding.metricMm)
  if (finding.kind === 'clearance') return t('diagBeaconGap', { mm })
  if (finding.kind === 'retention') return t('diagBeaconDrift', { mm })
  return t('diagBeaconOverlap', { mm })
}

function findingTitleKey(finding, repairing) {
  if (repairing) return 'diagRepairTitle'
  if (!finding) return 'diagProbeTitle'
  if (finding.code && PRINT_TITLE_KEYS[finding.code]) return PRINT_TITLE_KEYS[finding.code]
  if (finding.code === 'coupling_not_driven') return 'diagCouplingTitle'
  if (finding.kind === 'collision') return finding.pose ? 'diagCollisionMoveTitle' : 'diagCollisionTitle'
  if (finding.kind === 'disassembly') return 'diagDisassemblyTitle'
  if (finding.kind === 'clearance') return 'diagClearanceTitle'
  if (finding.kind === 'retention') return 'diagRetentionTitle'
  if (finding.kind === 'movement') return 'diagMovementTitle'
  if (finding.kind === 'snap') return 'diagSnapTitle'
  return 'diagGeometryTitle'
}

function summarizeProbe(probe, t) {
  const target = probe.connection ?? probe.part ?? probe.parts[0] ?? probe.sequence ?? ''
  if (probe.phase === 'movement' && target) return t('diagProbeMovement', { target })
  if (probe.phase === 'disassembly' && target) return t('diagProbeDisassembly', { target })
  if (probe.phase === 'retention' && target) return t('diagProbeRetention', { target })
  if (probe.phase === 'sequence' && target) return t('diagProbeSequence', { target })
  return t('diagProbeRest')
}

const PAIRWISE_KINDS = new Set(['collision', 'disassembly', 'clearance', 'snap'])

function isPairwiseFinding(finding) {
  return PAIRWISE_KINDS.has(finding.kind) || finding.code === 'coupling_not_driven'
}

function formatParts(finding, t) {
  if (isPairwiseFinding(finding) && finding.parts.length >= 2) {
    return t('diagPair', { a: finding.parts[0], b: finding.parts[1] })
  }
  if (finding.parts.length >= 2) {
    return t('diagPartList', { first: finding.parts[0], extra: finding.parts.length - 1 })
  }
  return finding.parts[0] ?? finding.connection ?? ''
}

function summarizeFinding(finding, t) {
  if (finding.code && PRINT_TITLE_KEYS[finding.code]) {
    return t('diagPrintSummary', { title: t(PRINT_TITLE_KEYS[finding.code]), parts: formatParts(finding, t) })
  }
  if (finding.code === 'coupling_not_driven' && finding.coupling
    && Number.isFinite(finding.coupling.actual) && Number.isFinite(finding.coupling.expected)) {
    const unit = finding.coupling.followerUnit ?? 'mm'
    const parts = formatParts(finding, t) || finding.connection || t('diagCouplingTitle')
    return t('diagCouplingRatioSummary', {
      parts,
      actual: formatNumber(finding.coupling.actual),
      expected: formatQuantity(finding.coupling.expected, unit, t),
    })
  }
  const mm = formatNumber(finding.metricMm)
  if (isPairwiseFinding(finding) && finding.parts.length >= 2) {
    return mm
      ? t('diagPairMetric', { a: finding.parts[0], b: finding.parts[1], mm })
      : t('diagPair', { a: finding.parts[0], b: finding.parts[1] })
  }
  if (finding.parts.length >= 2) {
    return t('diagPartList', { first: finding.parts[0], extra: finding.parts.length - 1 })
  }
  const name = finding.parts[0] ?? finding.connection ?? t(findingTitleKey(finding, false))
  return mm ? t('diagSingleMetric', { name, mm }) : name
}

function describeFinding(finding, t) {
  const mm = formatNumber(finding.metricMm)
  const partsText = formatParts(finding, t)
  if (finding.code && PRINT_DETAIL_KEYS[finding.code]) {
    return t(PRINT_DETAIL_KEYS[finding.code], { parts: partsText })
  }
  if (finding.kind === 'collision') {
    return mm ? t('diagCollisionDetail', { parts: partsText, mm }) : t('diagCollisionNoMetricDetail', { parts: partsText })
  }
  if (finding.kind === 'disassembly') {
    const moving = finding.disassembly?.part ?? finding.parts[0] ?? ''
    const other = finding.parts.find(part => part !== moving) ?? partsText
    return mm && other
      ? t('diagDisassemblyDetail', { part: moving, parts: other, mm })
      : t('diagDisassemblyNoMetricDetail', { part: moving || partsText })
  }
  if (finding.kind === 'clearance') {
    return t('diagClearanceDetail', { parts: partsText, mm: mm || '0' })
  }
  if (finding.kind === 'retention') {
    const conn = finding.connection ?? partsText
    return mm ? t('diagRetentionDetail', { connection: conn, mm }) : t('diagRetentionNoMetricDetail', { connection: conn })
  }
  if (finding.kind === 'movement') {
    if (finding.code === 'coupling_not_driven' && finding.coupling) {
      const cp = finding.coupling
      if (Number.isFinite(cp.actual) && Number.isFinite(cp.expected)) {
        const followerUnit = cp.followerUnit ?? 'mm'
        const followerName = finding.parts[1] ?? cp.follower ?? finding.connection ?? partsText
        const actual = formatQuantity(cp.actual, followerUnit, t)
        const expected = formatQuantity(cp.expected, followerUnit, t)
        if (Number.isFinite(cp.driverActual) && (finding.parts[0] || cp.driver)) {
          const driverUnit = cp.driverUnit ?? 'deg'
          return t('diagCouplingRatioDetail', {
            driver: finding.parts[0] ?? cp.driver,
            driverVal: formatQuantity(cp.driverActual, driverUnit, t),
            follower: followerName,
            actual,
            expected,
          })
        }
        return t('diagCouplingRatioShortDetail', { follower: followerName, actual, expected })
      }
      return t('diagCouplingDisengagedDetail', { parts: partsText || finding.connection || '' })
    }
    return t('diagMovementDetail', { connection: finding.connection ?? partsText })
  }
  return t('diagPartDetail', { parts: partsText, code: finding.code })
}

/**
 * Create the projected 3D contact beacon component synced to camera projection without re-rendering during orbit.
 * @param {object} React Renderer React instance.
 * @returns {Function} Contact beacon component.
 */
export function createDiagnosticBeacon(React) {
  const h = React.createElement

  return function DiagnosticBeacon({ viewport, hidden = false }) {
    const beaconRef = React.useRef(null)
    const [info, setInfo] = React.useState(null)

    // Use useEffect (not useLayoutEffect) so Stage's parent useLayoutEffect creates viewport.current first.
    React.useEffect(() => {
      if (hidden) {
        setInfo(null)
        return
      }
      return viewport.current?.observeDiagnosticBeacon?.(projected => {
        const element = beaconRef.current
        if (!projected || projected.x < 3 || projected.x > 97 || projected.y < 6 || projected.y > 94) {
          if (element) element.hidden = true
          setInfo(current => (current === null ? current : null))
          return
        }
        setInfo(current => (current?.tone === projected.tone && current?.label === projected.label
          ? current
          : { tone: projected.tone, label: projected.label }))
        if (element) {
          element.hidden = false
          element.style.setProperty('--pv-beacon-x', `${projected.x.toFixed(2)}%`)
          element.style.setProperty('--pv-beacon-y', `${projected.y.toFixed(2)}%`)
        }
      })
    }, [hidden, viewport])

    if (hidden) return null

    return h('div', {
      ref: beaconRef,
      className: 'pv-diagnostic-beacon',
      hidden: !info,
      'data-tone': info?.tone ?? 'error',
      'data-testid': 'diagnostic-beacon',
      'aria-hidden': true,
    },
    h('span', { className: 'pv-diagnostic-ring' }),
    h('span', { className: 'pv-diagnostic-core' }),
    info?.label ? h('span', { className: 'rumi-region-glass pv-diagnostic-tag' }, info.label) : null)
  }
}

/**
 * Create the bottom-right Liquid Glass finding pill and expandable details card.
 * @param {object} React Renderer React instance.
 * @param {object} Button Shared primitive button component.
 * @returns {Function} Diagnostic pill component.
 */
export function createDiagnosticPill(React, Button) {
  const h = React.createElement

  return function DiagnosticPill({
    overlay,
    selectedId,
    xray,
    poseEnabled,
    overlayHidden,
    onSelectFinding,
    onToggleXray,
    onTogglePose,
    onToggleHidden,
    onFocus,
    hidden = false,
    t,
  }) {
    const [expanded, setExpanded] = React.useState(false)
    const containerRef = React.useRef(null)

    React.useEffect(() => {
      setExpanded(false)
    }, [Boolean(overlay), Boolean(overlay?.printMode), hidden])

    React.useEffect(() => {
      if (!expanded) return
      const onKeyDown = event => {
        if (event.key === 'Escape') setExpanded(false)
      }
      const onPointerDown = event => {
        if (containerRef.current && event.target instanceof Node && !containerRef.current.contains(event.target)) {
          setExpanded(false)
        }
      }
      document.addEventListener('keydown', onKeyDown)
      document.addEventListener('pointerdown', onPointerDown, true)
      return () => {
        document.removeEventListener('keydown', onKeyDown)
        document.removeEventListener('pointerdown', onPointerDown, true)
      }
    }, [expanded])

    if (hidden || !overlay) return null

    const isProbe = Boolean(overlay.liveProbe)
    const isPrintMode = Boolean(overlay.printMode)
    const findings = overlay.findings ?? []
    const activeIndex = selectedId ? Math.max(0, findings.findIndex(item => item.id === selectedId)) : 0
    const finding = findings[activeIndex] ?? findings[0] ?? null
    const tone = isProbe ? 'probe' : (finding?.tone ?? 'error')
    const baseSummary = isProbe
      ? summarizeProbe(overlay.liveProbe, t)
      : (finding ? summarizeFinding(finding, t) : t('diagProbeTitle'))
    const summaryText = !isPrintMode && overlayHidden
      ? t('diagHiddenSummary', { summary: baseSummary })
      : (overlay.repairing && !isProbe ? t('diagRepairSummary', { summary: baseSummary }) : baseSummary)
    const counter = !isProbe && findings.length > 1 ? `${activeIndex + 1}/${findings.length}` : null
    const canCycle = !isProbe && findings.length > 1
    const hasPose = Boolean(!isPrintMode && !isProbe && !overlay.repairing && finding?.pose)

    const cycle = delta => {
      if (!canCycle) return
      const next = findings[(activeIndex + delta + findings.length) % findings.length]
      if (next) onSelectFinding(next.id)
    }

    return h('div', {
      className: 'pv-diagnostic-host',
      'data-placement': isPrintMode ? 'top-end' : 'bottom-end',
      ref: containerRef,
    },
      expanded
        ? h('div', {
            className: 'pv-diagnostic-card',
            role: 'dialog',
            'aria-label': t('diagDetailsLabel'),
            'data-testid': 'diagnostic-card',
          },
          h('div', { className: 'pv-diagnostic-card-header' },
            h('div', { className: 'pv-diagnostic-card-title' },
              h('span', { className: 'pv-diagnostic-dot', 'data-tone': tone, 'aria-hidden': true }),
              h('span', { className: 'pv-diagnostic-title-text' }, t(findingTitleKey(isProbe ? null : finding, overlay.repairing && !isProbe)))),
            h('div', { className: 'pv-diagnostic-card-nav' },
              canCycle && h(Button, {
                variant: 'ghost', size: 'sm', className: 'pv-diagnostic-icon-btn',
                'aria-label': t('diagPrevious'), onClick: () => cycle(-1),
              }, '‹'),
              counter && h('span', { className: 'pv-diagnostic-counter' }, counter),
              canCycle && h(Button, {
                variant: 'ghost', size: 'sm', className: 'pv-diagnostic-icon-btn',
                'aria-label': t('diagNext'), onClick: () => cycle(1),
              }, '›'),
              h(Button, {
                variant: 'ghost', size: 'sm', className: 'pv-diagnostic-icon-btn',
                'aria-label': t('diagCollapse'), onClick: () => setExpanded(false),
              }, '✕'))),
          h('p', { className: 'pv-diagnostic-detail' }, isProbe ? t('diagProbeDetail') : (finding ? describeFinding(finding, t) : '')),
          h('div', { className: 'pv-diagnostic-actions' },
            (isPrintMode ? Boolean(onFocus && finding?.parts?.length) : !overlayHidden) && h(Button, {
              variant: 'ghost', size: 'sm', className: 'pv-diagnostic-action pv-diagnostic-primary',
              onClick: () => onFocus(finding),
            }, t(isPrintMode ? 'diagSelectPart' : 'diagFocus')),
            !isPrintMode && !overlayHidden && h(Button, {
              variant: 'ghost', size: 'sm', className: 'pv-diagnostic-action',
              'aria-pressed': xray, onClick: () => onToggleXray(),
            }, t('diagXray')),
            hasPose && !overlayHidden && h(Button, {
              variant: 'ghost', size: 'sm', className: 'pv-diagnostic-action',
              'aria-pressed': poseEnabled, onClick: () => onTogglePose(),
            }, t('diagPose')),
            !isPrintMode && h(Button, {
              variant: 'ghost', size: 'sm', className: 'pv-diagnostic-action',
              'aria-pressed': overlayHidden, onClick: () => onToggleHidden(),
            }, t(overlayHidden ? 'diagShow' : 'diagHide'))))
        : h('button', {
            type: 'button',
            className: 'pv-diagnostic-pill',
            'aria-expanded': false,
            'aria-label': summaryText,
            'data-testid': 'diagnostic-pill',
            'data-tone': tone,
            'data-overlay-hidden': !isPrintMode && overlayHidden ? 'true' : 'false',
            onClick: () => {
              if (!isPrintMode && overlayHidden) { onToggleHidden(); return }
              setExpanded(true)
            },
          },
          h('span', { className: 'pv-diagnostic-dot', 'data-tone': tone, 'data-pulse': isProbe || overlay.repairing ? 'true' : 'false', 'aria-hidden': true }),
          h('span', { className: 'pv-diagnostic-pill-text' }, summaryText),
          counter ? h('span', { className: 'pv-diagnostic-counter' }, counter) : null))
  }
}
