/** Compact model-visible validation without changing the diagnostic report. */

/**
 * Count passing probes; retain every failed or inconclusive probe and all coverage.
 * @param {object | null} report Current or previous validation report.
 * @returns {object | null} Model-facing report for explicit tool output; the input remains unchanged.
 */
export function summarizeValidationReport(report) {
  if (!report?.mechanics?.connections) return report
  return { ...report, mechanics: { ...report.mechanics,
    connections: report.mechanics.connections.map(connection => {
      const probeCounts = { passed: 0, needs_repair: 0, review: 0 }
      for (const probe of connection.probes) probeCounts[probe.status]++
      return { ...connection, probeCounts, probes: connection.probes.filter(probe => probe.status !== 'passed') }
    }),
  } }
}

/**
 * Compact a validation report for always-injected runtime context (`rumi:mesh-state`).
 * Retains every blocking error and failing or review probe while dropping passing boilerplate,
 * non-blocking warning detail lists, and constant Bullet policy tables to keep prompt size bounded.
 * @param {object | null | undefined} report Current or fallback previous validation report.
 * @returns {object | null} Compact context report, or null when absent.
 */
function summarizeContextReport(report) {
  if (!report) return null
  const checks = Array.isArray(report.checks)
    ? report.checks
        .filter(check => check && check.count > 0)
        .map(check => check.severity === 'error'
          ? check
          : { code: check.code, count: check.count, severity: check.severity })
    : []
  let mechanics
  if (report.mechanics) {
    const compacted = summarizeValidationReport(report).mechanics
    const rawConnections = Array.isArray(compacted.connections) ? compacted.connections : []
    const attentionConnections = rawConnections.filter(
      connection => (connection.probes?.length ?? 0) > 0
        || (connection.probeCounts?.needs_repair ?? 0) > 0
        || (connection.probeCounts?.review ?? 0) > 0,
    )
    const cov = compacted.coverage
    mechanics = {
      status: compacted.status,
      assemblyVerified: compacted.assemblyVerified,
      ...(typeof compacted.elapsedMs === 'number' ? { elapsedMs: compacted.elapsedMs } : {}),
      checks: Array.isArray(compacted.checks) ? compacted.checks : [],
      ...(cov ? {
        coverage: {
          complete: Boolean(cov.complete),
          ...(Array.isArray(cov.parts) ? { partCount: cov.parts.length } : {}),
          ...(Array.isArray(cov.connections) ? { verifiedConnections: cov.connections.length } : {}),
          ...(Array.isArray(cov.assemblySteps) ? { verifiedAssemblySteps: cov.assemblySteps.length } : {}),
        },
      } : {}),
      passedConnections: rawConnections.length - attentionConnections.length,
      ...(attentionConnections.length ? { connections: attentionConnections } : {}),
    }
  }
  return {
    version: report.version,
    status: report.status,
    checks,
    ...(mechanics ? { mechanics } : {}),
    printReady: report.printReady,
  }
}

/**
 * Compact validation state for the logged `rumi:mesh-state` model context.
 * Drops `previousReport` whenever a current `report` is present so snapshots do not double in size.
 * @param {object | undefined} state Validation state, absent before initialization.
 * @returns {object | undefined} Same model identities and statuses with bounded context reports.
 */
export function summarizeValidationState(state) {
  if (!state) return state
  return { ...state, models: state.models.map(({ activeStage: _activeStage, liveProbe: _liveProbe, ...model }) => ({ ...model,
    report: summarizeContextReport(model.report),
    previousReport: model.report ? null : summarizeContextReport(model.previousReport),
  })) }
}
