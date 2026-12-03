/** Pure derivation of grounded 3D diagnostic findings and live probe overlays from scene validation state. */

const COLLISION_CODES = new Set(['excessive_penetration', 'initial_interference'])
const RETENTION_CODES = new Set(['unretained_part', 'unstable_at_rest'])
const MOVEMENT_CODES = new Set(['movement_blocked', 'movement_below_tolerance', 'coupling_not_driven'])
const SNAP_CODES = new Set([
  'snap_strain_exceeded',
  'snap_force_too_high',
  'snap_slot_bottom_out',
  'snap_wall_too_thin',
  'snap_layer_line_shear',
  'snap_flexure_unverified',
])
const PART_SCOPED_CODES = new Set([
  'invalid_brep_solid',
  'too_many_colors_per_part',
  'disconnected_body',
  'overhangs',
  'unprintable_thin_walls',
  'small_bed_contact',
  'floating_islands',
  'tip_over_risk',
  'trapped_overhangs',
])
// Per-part print-orientation advisories apply only to the disassembled print-plate layout, not the assembled pose.
const PRINT_ORIENTATION_CODES = new Set([
  'overhangs',
  'floating_islands',
  'tip_over_risk',
  'trapped_overhangs',
  'small_bed_contact',
])

const KIND_PRIORITY = Object.freeze({
  collision: 0,
  disassembly: 1,
  clearance: 2,
  retention: 3,
  movement: 4,
  snap: 5,
  geometry: 6,
})

function finiteVec3(value) {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
    ? [value[0], value[1], value[2]]
    : null
}

function uniqueNames(values) {
  const seen = new Set()
  const out = []
  for (const item of values) {
    if (typeof item === 'string' && item.trim() && !seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

function finitePose(actual) {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return null
  const entries = Object.entries(actual).filter(([key, value]) => typeof key === 'string' && key && Number.isFinite(value))
  return entries.length ? Object.fromEntries(entries) : null
}

function pairId(code, parts, suffix = '') {
  const sorted = [...parts].sort().join('|')
  return `${code}:${sorted}${suffix ? `:${suffix}` : ''}`
}

/**
 * Resolve the physical mesh part names involved in a diagnostic finding from USD assembly metadata.
 * @param {object | null | undefined} finding Structured diagnostic finding.
 * @param {object | null | undefined} assembly Lightweight assembly metadata (`root`, `connections`, `couplings`).
 * @returns {string[]} Unique involved mesh names.
 */
export function resolveFindingParts(finding, assembly) {
  if (!finding) return []
  if (Array.isArray(finding.parts) && finding.parts.length) return uniqueNames(finding.parts)
  if (!assembly || !Array.isArray(assembly.connections)) return []
  if (finding.code === 'coupling_not_driven') {
    const coupling = finding.coupling ?? null
    const declared = Array.isArray(assembly.couplings)
      ? assembly.couplings.find(item => (
          (coupling?.id && item.id === coupling.id)
          || (coupling?.driver && item.driver === coupling.driver && item.follower === (coupling.follower ?? finding.connection))
        )) ?? null
      : null
    if (declared?.kind === 'pin-slot') {
      const slotParts = uniqueNames([declared.pinPart, declared.slotPart])
      if (slotParts.length) return slotParts
    }
    if (declared?.kind === 'connect') {
      const connectParts = uniqueNames([declared.partA, declared.partB])
      if (connectParts.length) return connectParts
    }
    const driverId = coupling?.driver ?? declared?.driver ?? null
    const followerId = coupling?.follower ?? declared?.follower ?? finding.connection ?? null
    const driverConn = driverId ? assembly.connections.find(item => item.id === driverId) : null
    const followerConn = followerId ? assembly.connections.find(item => item.id === followerId) : null
    return uniqueNames([driverConn?.child, followerConn?.child])
  }
  if (finding.connection) {
    const conn = assembly.connections.find(item => item.id === finding.connection)
    if (!conn) return []
    if (conn.parent && conn.child && conn.parent !== assembly.root) return uniqueNames([conn.parent, conn.child])
    return uniqueNames([conn.child])
  }
  return []
}

function extractReportFindings(report, assembly = null) {
  if (!report || !Array.isArray(report.checks)) return []
  const findings = []
  const seenIds = new Set()
  const push = item => {
    if (!item || seenIds.has(item.id)) return
    seenIds.add(item.id)
    findings.push(item)
  }

  for (const check of report.checks) {
    if (!check || !check.count) continue
    const code = check.code
    const severity = check.severity === 'warning' ? 'warning' : 'error'
    const details = check.details && typeof check.details === 'object' ? check.details : {}
    const connection = typeof check.connection === 'string' && check.connection
      ? check.connection
      : (typeof details.connection === 'string' && details.connection ? details.connection : null)

    if (COLLISION_CODES.has(code)) {
      const parts = uniqueNames(Array.isArray(details.collision?.parts) ? details.collision.parts : [])
      const positionMm = finiteVec3(details.collision?.positionMm)
      const pose = details.kind === 'movement' || details.kind === 'sequence' ? finitePose(details.actual) : null
      const metricMm = Number.isFinite(details.maxPenetrationMm) ? details.maxPenetrationMm : null
      if (!parts.length && !connection && !positionMm) continue
      push({
        id: pairId(code, parts.length ? parts : [connection ?? 'model'], pose ? Object.keys(pose).sort().join(',') : ''),
        code,
        kind: 'collision',
        severity,
        tone: 'error',
        role: 'collision',
        parts,
        connection,
        positionMm,
        metricMm,
        pose,
        disassembly: null,
      })
      continue
    }

    if (code === 'assembly_path_interference') {
      const colParts = Array.isArray(details.collision?.parts) ? details.collision.parts : []
      const movingPart = typeof details.part === 'string' && details.part ? details.part : (colParts[0] ?? null)
      const parts = uniqueNames(colParts.length ? colParts : (movingPart ? [movingPart] : []))
      const positionMm = finiteVec3(details.collision?.positionMm)
      const metricMm = Number.isFinite(details.maxPenetrationMm) ? details.maxPenetrationMm : null
      if (!parts.length && !positionMm) continue
      push({
        id: pairId(code, parts.length ? parts : ['model'], movingPart ?? ''),
        code,
        kind: 'disassembly',
        severity,
        tone: 'error',
        role: 'collision',
        parts,
        connection: null,
        positionMm,
        metricMm,
        pose: null,
        disassembly: movingPart
          ? {
              part: movingPart,
              kind: typeof details.kind === 'string' ? details.kind : 'translate',
              offsetMm: finiteVec3(details.offsetMm),
              degrees: Number.isFinite(details.degrees) ? details.degrees : null,
            }
          : null,
      })
      continue
    }

    if (code === 'intersecting_faces') {
      const pairs = Array.isArray(details.pairs) ? details.pairs : []
      for (const pair of pairs) {
        const parts = uniqueNames([pair?.a, pair?.b])
        if (!parts.length) continue
        push({
          id: pairId(code, parts),
          code,
          kind: 'collision',
          severity,
          tone: 'error',
          role: 'collision',
          parts,
          connection: null,
          positionMm: finiteVec3(pair?.positionMm),
          metricMm: null,
          faceCount: Number.isInteger(pair?.count) ? pair.count : null,
          pose: null,
          disassembly: null,
        })
      }
      continue
    }

    if (code === 'insufficient_clearance') {
      const pairs = Array.isArray(details.pairs) ? details.pairs : []
      for (const pair of pairs) {
        const parts = uniqueNames([pair?.a, pair?.b])
        if (!parts.length) continue
        const gapMm = Number.isFinite(pair?.gapMm) ? pair.gapMm : null
        const touching = gapMm !== null && gapMm <= 0.01
        push({
          id: pairId(code, parts),
          code,
          kind: 'clearance',
          severity,
          tone: severity === 'error' ? 'error' : 'warn',
          role: touching ? 'collision' : 'warning',
          parts,
          connection: null,
          positionMm: finiteVec3(pair?.positionMm),
          metricMm: gapMm,
          pose: null,
          disassembly: null,
        })
      }
      continue
    }

    if (RETENTION_CODES.has(code)) {
      if (!connection) continue
      push({
        id: `${code}:${connection}`,
        code,
        kind: 'retention',
        severity,
        tone: 'warn',
        role: 'warning',
        parts: [],
        connection,
        positionMm: null,
        metricMm: Number.isFinite(details.maxPivotDriftMm) ? details.maxPivotDriftMm : null,
        tiltDegrees: Number.isFinite(details.maxOffAxisDegrees) ? details.maxOffAxisDegrees : null,
        pose: null,
        disassembly: null,
      })
      continue
    }

    if (MOVEMENT_CODES.has(code)) {
      if (!connection) continue
      const rawCoupling = details.coupling && typeof details.coupling === 'object' ? details.coupling : null
      const driverId = typeof rawCoupling?.driver === 'string' && rawCoupling.driver ? rawCoupling.driver : null
      const followerId = typeof rawCoupling?.follower === 'string' && rawCoupling.follower ? rawCoupling.follower : connection
      const driverConn = driverId ? assembly?.connections?.find(item => item.id === driverId) : null
      const followerConn = followerId ? assembly?.connections?.find(item => item.id === followerId) : null
      const coupling = rawCoupling
        ? {
            id: typeof rawCoupling.id === 'string' && rawCoupling.id ? rawCoupling.id : null,
            kind: typeof rawCoupling.kind === 'string' && rawCoupling.kind ? rawCoupling.kind : null,
            driver: driverId,
            follower: followerId,
            expected: Number.isFinite(rawCoupling.expected) ? rawCoupling.expected : null,
            actual: Number.isFinite(rawCoupling.actual) ? rawCoupling.actual : null,
            error: Number.isFinite(rawCoupling.error) ? rawCoupling.error : null,
            driverActual: driverId && Number.isFinite(details.actual?.[driverId]) ? details.actual[driverId] : null,
            driverUnit: driverConn?.kind === 'revolute' ? 'deg' : (driverConn?.kind === 'prismatic' ? 'mm' : null),
            followerUnit: followerConn?.kind === 'revolute' ? 'deg' : (followerConn?.kind === 'prismatic' ? 'mm' : null),
          }
        : null
      const finding = {
        id: `${code}:${connection}`,
        code,
        kind: 'movement',
        severity,
        tone: severity === 'error' ? 'error' : 'warn',
        role: severity === 'error' ? 'collision' : 'warning',
        parts: [],
        connection,
        coupling,
        positionMm: null,
        metricMm: null,
        pose: finitePose(details.actual),
        disassembly: null,
      }
      finding.parts = resolveFindingParts(finding, assembly)
      push(finding)
      continue
    }

    if (SNAP_CODES.has(code)) {
      const snaps = Array.isArray(details.snaps) ? details.snaps : []
      for (const snap of snaps) {
        const parts = uniqueNames([snap?.part, snap?.mate])
        if (!parts.length) continue
        push({
          id: pairId(code, parts),
          code,
          kind: 'snap',
          severity,
          tone: severity === 'error' ? 'error' : 'warn',
          role: severity === 'error' ? 'collision' : 'warning',
          parts,
          connection: null,
          positionMm: null,
          metricMm: null,
          pose: null,
          disassembly: null,
        })
      }
      continue
    }

    if (PART_SCOPED_CODES.has(code)) {
      const rawParts = Array.isArray(details.parts)
        ? details.parts.map(entry => (typeof entry === 'string' ? entry : entry?.part))
        : []
      const parts = uniqueNames(rawParts)
      if (!parts.length) continue
      const printOnly = PRINT_ORIENTATION_CODES.has(code)
      push({
        id: pairId(code, parts),
        code,
        kind: 'geometry',
        severity,
        printOnly,
        advisory: severity !== 'error' && printOnly,
        tone: severity === 'error' ? 'error' : 'warn',
        role: severity === 'error' ? 'collision' : 'warning',
        parts,
        connection: null,
        positionMm: null,
        metricMm: null,
        pose: null,
        disassembly: null,
      })
    }
  }

  findings.sort((left, right) => {
    const sevDiff = (left.severity === 'error' ? 0 : 1) - (right.severity === 'error' ? 0 : 1)
    if (sevDiff !== 0) return sevDiff
    const advDiff = (left.advisory ? 1 : 0) - (right.advisory ? 1 : 0)
    if (advDiff !== 0) return advDiff
    return (KIND_PRIORITY[left.kind] ?? 9) - (KIND_PRIORITY[right.kind] ?? 9)
  })
  return findings
}

function normalizeLiveProbe(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.phase !== 'string') return null
  const part = typeof raw.part === 'string' && raw.part ? raw.part : null
  const parts = uniqueNames(Array.isArray(raw.parts) ? raw.parts : (part ? [part] : []))
  return {
    phase: raw.phase,
    parts,
    part,
    connection: typeof raw.connection === 'string' && raw.connection ? raw.connection : null,
    sequence: typeof raw.sequence === 'string' && raw.sequence ? raw.sequence : null,
    actionKind: typeof raw.kind === 'string' && raw.kind ? raw.kind : null,
    actual: finitePose(raw.actual),
    offsetMm: finiteVec3(raw.offsetMm),
    degrees: Number.isFinite(raw.degrees) ? raw.degrees : null,
  }
}

/**
 * Derive structured diagnostic findings and live probe state for the active loaded design.
 * Keeps prior blocking findings visible while the agent edits and rebuilds so the user sees
 * the exact constraint being repaired until the next validation pass clears or updates it.
 * Print-orientation advisories (overhangs, floating islands, tip-over risk, trapped overhangs,
 * small bed contact) are scoped exclusively to the disassembled print-layout view (`printMode: true`).
 * @param {object | null | undefined} scene Current viewer scene snapshot.
 * @param {boolean} [working] Whether the agent or validator is actively working on this model.
 * @param {{ printMode?: boolean, assembly?: object | null }} [options] View mode and optional USD assembly metadata.
 * @returns {object | null} Normalized diagnostic overlay state, or null when nothing actionable applies.
 */
export function extractDiagnosticOverlay(scene, working = false, { printMode = false, assembly = null } = {}) {
  if (!scene?.design || !scene.selectedModel) return null
  const item = scene.validation?.models?.find(model => model.path === scene.selectedModel) ?? null

  const liveProbe = !printMode && item?.status === 'checking' ? normalizeLiveProbe(item.liveProbe) : null
  const activeStage = !printMode && item?.status === 'checking' && typeof item.activeStage === 'string' ? item.activeStage : null
  const currentMatches = Boolean(item && item.sourceHash === scene.design.contentHash && item.status !== 'changed')

  const formalReport = currentMatches ? item.report : null
  const publishReport = !formalReport && scene.design.publishChecks?.sourceHash === scene.design.contentHash
    ? scene.design.publishChecks
    : null

  if (printMode) {
    const sourceReport = formalReport ?? publishReport
    const printFindings = sourceReport
      ? extractReportFindings(sourceReport, assembly).filter(finding => finding.printOnly)
      : []
    if (!printFindings.length) return null
    return {
      sourceHash: scene.design.contentHash ?? null,
      repairing: false,
      printMode: true,
      activeStage: null,
      liveProbe: null,
      findings: printFindings,
    }
  }

  const assembledFindings = source => (source ? extractReportFindings(source, assembly).filter(finding => !finding.printOnly) : [])
  const publishFindings = assembledFindings(publishReport)
  const publishHasBlocking = publishFindings.some(finding => finding.severity === 'error')

  let report = null
  let findings = []
  let repairing = false

  if (formalReport) {
    report = formalReport
    findings = assembledFindings(formalReport)
  } else if (publishHasBlocking) {
    report = publishReport
    findings = publishFindings
  }
  if (!report && item?.previousReport) {
    const prevFindings = assembledFindings(item.previousReport)
    const hasBlockingPrev = prevFindings.some(finding => finding.severity === 'error')
    if (hasBlockingPrev && (working || item.status === 'checking' || item.status === 'changed')) {
      report = item.previousReport
      findings = prevFindings
      repairing = true
    }
  }
  if (!report && scene.design.previousPublishChecks && working) {
    const prevFindings = assembledFindings(scene.design.previousPublishChecks)
    if (prevFindings.some(finding => finding.severity === 'error')) {
      report = scene.design.previousPublishChecks
      findings = prevFindings
      repairing = true
    }
  }

  if (!report && publishReport) {
    // Publish-time sidecars only auto-activate the overlay for blocking CAD errors.
    const actionablePublish = publishFindings.filter(finding => finding.severity === 'error')
    if (actionablePublish.length) {
      report = publishReport
      findings = actionablePublish
    }
  }

  // While idle with a clean pass or only non-blocking warnings on a changed revision, stay quiet.
  if (!findings.length && !liveProbe) return null
  // During active work, only keep blocking errors visible as repair targets (not low-priority warnings).
  const visibleFindings = repairing ? findings.filter(finding => finding.severity === 'error') : findings
  if (!liveProbe && !visibleFindings.length) return null

  return {
    sourceHash: scene.design.contentHash ?? null,
    repairing: repairing && working,
    printMode: false,
    activeStage,
    liveProbe,
    findings: visibleFindings,
  }
}

/**
 * Select the single active viewport diagnostic target (live Bullet probe or selected finding).
 * @param {object | null} overlay Result from `extractDiagnosticOverlay`.
 * @param {{ selectedId?: string | null, xray?: boolean, poseEnabled?: boolean, hidden?: boolean }} [options] User display preferences.
 * @returns {object | null} Concrete viewport overlay spec, or null when hidden/inactive.
 */
export function resolveViewportDiagnostic(overlay, {
  selectedId = null,
  xray = true,
  poseEnabled = true,
  hidden = false,
} = {}) {
  if (!overlay || hidden || overlay.printMode) return null
  if (overlay.liveProbe) {
    const probe = overlay.liveProbe
    return {
      mode: 'probe',
      tone: 'probe',
      role: 'probe',
      redParts: [],
      amberParts: [],
      probeParts: probe.parts,
      connection: probe.connection,
      coupling: null,
      xray,
      localize: true,
      contactMm: null,
      beaconLabel: null,
      pose: poseEnabled ? probe.actual : null,
      disassembly: probe.phase === 'disassembly' && probe.part
        ? { part: probe.part, kind: probe.actionKind ?? 'translate', offsetMm: probe.offsetMm, degrees: probe.degrees }
        : null,
    }
  }
  const selected = selectedId ? overlay.findings.find(item => item.id === selectedId) ?? null : null
  const finding = selected ?? overlay.findings[0] ?? null
  if (!finding) return null
  const isRepair = Boolean(overlay.repairing)
  return {
    mode: isRepair ? 'repair' : 'finding',
    tone: finding.tone,
    role: finding.role,
    finding,
    redParts: finding.role === 'collision' ? finding.parts : [],
    amberParts: finding.role === 'warning' ? finding.parts : [],
    probeParts: [],
    connection: finding.connection,
    coupling: finding.coupling ?? null,
    xray,
    localize: (finding.kind !== 'geometry' && finding.code !== 'coupling_not_driven') || Boolean(finding.positionMm),
    contactMm: finding.positionMm,
    pose: poseEnabled && !isRepair ? finding.pose : null,
    disassembly: !isRepair ? finding.disassembly : null,
  }
}
