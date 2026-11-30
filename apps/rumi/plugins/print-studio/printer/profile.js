/**
 * Generic printer, material, and assembly-ergonomics profile interface.
 *
 * Currently ships the Bambu Lab H2D printer stub alongside PLA (default), PETG,
 * and TPU material profiles. Future printer/filament configuration plugs into
 * `resolvePrintProfile()` without changing joint recipes or validators.
 */

export const DEFAULT_PRINTER_ID = 'bambu-h2d'
export const DEFAULT_MATERIAL_ID = 'PLA'

/** Registered printer hardware profiles (stubbed to Bambu Lab H2D for now). */
export const PRINTER_PROFILES = Object.freeze({
  'bambu-h2d': Object.freeze({
    id: 'bambu-h2d',
    name: 'Bambu Lab H2D',
    nozzleMm: 0.4,
    layerHeightMm: 0.2,
    xyToleranceMm: 0.15,
    minWallPerimeters: 3,
    buildVolumeMm: Object.freeze({ x: 300, y: 320, z: 320 }),
  }),
})

/** FDM material mechanical and clearance profiles for snap-fit and moving joints. */
export const MATERIAL_PROFILES = Object.freeze({
  PLA: Object.freeze({
    id: 'PLA',
    youngsModulusMpa: 2400,
    poissonRatio: 0.35,
    maxStrain: 0.02,
    friction: 0.25,
    minMovingClearanceMm: 0.32,
    slotMarginMm: 0.5,
  }),
  PETG: Object.freeze({
    id: 'PETG',
    youngsModulusMpa: 1700,
    poissonRatio: 0.37,
    maxStrain: 0.035,
    friction: 0.25,
    minMovingClearanceMm: 0.35,
    slotMarginMm: 0.55,
  }),
  TPU: Object.freeze({
    id: 'TPU',
    youngsModulusMpa: 45,
    poissonRatio: 0.45,
    maxStrain: 0.2,
    friction: 0.5,
    minMovingClearanceMm: 0.3,
    slotMarginMm: 0.4,
  }),
})

/** Kid- and adult-friendly hand-assembly force limits (in Newtons). */
export const DEFAULT_ASSEMBLY_LIMITS = Object.freeze({
  targetSnapForceN: 20,
  maxSnapForceN: 35,
})

/**
 * Resolve a normalized v1 print profile from optional printer, material, and force overrides.
 * @param {object} [overrides] - Optional profile selections (`printer`, `material`, `nozzleMm`, `targetSnapForceN`, `maxSnapForceN`).
 * @returns {object} Complete serializable v1 print profile consumed by CAD recipes and `cad/validate.py`.
 */
export function resolvePrintProfile(overrides = {}) {
  const printerKey = typeof overrides?.printer === 'string' && overrides.printer in PRINTER_PROFILES
    ? overrides.printer
    : DEFAULT_PRINTER_ID
  const materialKey = typeof overrides?.material === 'string' && overrides.material.toUpperCase() in MATERIAL_PROFILES
    ? overrides.material.toUpperCase()
    : DEFAULT_MATERIAL_ID

  const basePrinter = PRINTER_PROFILES[printerKey]
  const baseMaterial = MATERIAL_PROFILES[materialKey]
  const nozzleMm = Number.isFinite(overrides?.nozzleMm) && overrides.nozzleMm > 0
    ? Number(overrides.nozzleMm)
    : basePrinter.nozzleMm
  const targetSnapForceN = Number.isFinite(overrides?.targetSnapForceN) && overrides.targetSnapForceN > 0
    ? Number(overrides.targetSnapForceN)
    : DEFAULT_ASSEMBLY_LIMITS.targetSnapForceN
  const maxSnapForceN = Number.isFinite(overrides?.maxSnapForceN) && overrides.maxSnapForceN > 0
    ? Math.max(targetSnapForceN, Number(overrides.maxSnapForceN))
    : Math.max(targetSnapForceN, DEFAULT_ASSEMBLY_LIMITS.maxSnapForceN)

  return {
    version: 1,
    printer: {
      ...basePrinter,
      nozzleMm,
      buildVolumeMm: { ...basePrinter.buildVolumeMm },
    },
    material: { ...baseMaterial },
    assembly: {
      targetSnapForceN,
      maxSnapForceN,
    },
  }
}
