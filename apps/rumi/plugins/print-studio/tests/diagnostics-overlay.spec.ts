/** Pure extraction of grounded 3D diagnostic overlays and live probe state from scene validation reports. */
import { describe, expect, it } from 'vitest'
import { extractDiagnosticOverlay, resolveViewportDiagnostic } from '../viewer/diagnostics-overlay.js'

const PATH = 'models/box_kart/model.usda'

function baseScene(validationModel: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    selectedModel: PATH,
    design: { path: PATH, url: '/box_kart/model.usda', contentHash: 'rev-2' },
    validation: { error: null, models: [{ path: PATH, sourceHash: 'rev-2', ...validationModel }] },
    ...overrides,
  }
}

describe('extractDiagnosticOverlay', () => {
  it('extracts collisions, disassembly interference, clearances, unretained joints, and part-scoped geometry findings sorted by severity and kind', () => {
    const report = {
      status: 'needs_repair',
      checks: [
        { code: 'overhangs', count: 12, severity: 'warning', details: { parts: [{ part: 'Frame' }] } },
        { code: 'unretained_part', connection: 'FrontSteering', count: 1, severity: 'error', details: { maxPivotDriftMm: 2.012 } },
        {
          code: 'insufficient_clearance', count: 1, severity: 'error',
          details: { pairs: [{ a: 'Housing', b: 'Shaft', gapMm: 0.12, positionMm: [1, 2, 3] }] },
        },
        {
          code: 'assembly_path_interference', count: 1, severity: 'error',
          details: {
            part: 'SteeringHubCap', kind: 'translate', offsetMm: [0, 8, 6], maxPenetrationMm: 0.23,
            collision: { parts: ['Frame', 'SteeringHubCap'], positionMm: [-6.6, -19.6, 63.9] },
          },
        },
        {
          code: 'excessive_penetration', connection: 'FrontSteering', count: 1, severity: 'error',
          details: {
            kind: 'movement', actual: { FrontSteering: -14.08 }, maxPenetrationMm: 0.54,
            collision: { parts: ['FrontKnuckleL', 'KingpinCapL'], positionMm: [-50.4, -50.1, 52.2] },
          },
        },
        {
          code: 'intersecting_faces', count: 4, severity: 'error',
          details: { pairs: [{ a: 'Base', b: 'Cap', count: 4, positionMm: [5, 0, 5] }] },
        },
      ],
    }

    const overlay = extractDiagnosticOverlay(baseScene({ status: 'needs_repair', report }), false)
    expect(overlay).not.toBeNull()
    expect(overlay?.repairing).toBe(false)
    expect(overlay?.printMode).toBe(false)
    // Print-orientation advisories (`overhangs`, etc.) stay out of the assembled view and appear only in print mode.
    expect(overlay?.findings.map(item => item.code)).toEqual([
      'excessive_penetration',
      'intersecting_faces',
      'assembly_path_interference',
      'insufficient_clearance',
      'unretained_part',
    ])

    const printOverlay = extractDiagnosticOverlay(baseScene({ status: 'needs_repair', report }), false, { printMode: true })
    expect(printOverlay?.printMode).toBe(true)
    expect(printOverlay?.findings.map(item => item.code)).toEqual(['overhangs'])
    expect(resolveViewportDiagnostic(printOverlay)).toBeNull()

    const movementSpec = resolveViewportDiagnostic(overlay, { xray: true, poseEnabled: true })
    expect(movementSpec).toMatchObject({
      mode: 'finding',
      tone: 'error',
      redParts: ['FrontKnuckleL', 'KingpinCapL'],
      amberParts: [],
      xray: true,
      contactMm: [-50.4, -50.1, 52.2],
      pose: { FrontSteering: -14.08 },
    })

    const disasmFinding = overlay!.findings.find(item => item.code === 'assembly_path_interference')!
    const disasmSpec = resolveViewportDiagnostic(overlay, { selectedId: disasmFinding.id, xray: true })
    expect(disasmSpec).toMatchObject({
      redParts: ['Frame', 'SteeringHubCap'],
      disassembly: { part: 'SteeringHubCap', kind: 'translate', offsetMm: [0, 8, 6], degrees: null },
    })

    const retentionFinding = overlay!.findings.find(item => item.code === 'unretained_part')!
    const retentionSpec = resolveViewportDiagnostic(overlay, { selectedId: retentionFinding.id, xray: false })
    expect(retentionSpec).toMatchObject({
      tone: 'warn',
      redParts: [],
      amberParts: [],
      connection: 'FrontSteering',
      xray: false,
    })
  })

  it('retains prior blocking findings while repairing a newly edited revision and ignores non-blocking prior warnings', () => {
    const blockingPrev = {
      status: 'needs_repair',
      checks: [
        { code: 'overhangs', count: 3, severity: 'warning', details: { parts: [{ part: 'Frame' }] } },
        {
          code: 'excessive_penetration', count: 1, severity: 'error',
          details: { maxPenetrationMm: 0.51, collision: { parts: ['SteeringAxle', 'SteeringHubCap'], positionMm: [3.5, -26.1, 54.7] } },
        },
      ],
    }
    const repairing = extractDiagnosticOverlay(baseScene({
      status: 'changed',
      sourceHash: 'rev-1',
      report: null,
      previousReport: blockingPrev,
    }), true)
    expect(repairing?.repairing).toBe(true)
    expect(repairing?.findings.map(item => item.code)).toEqual(['excessive_penetration'])
    expect(resolveViewportDiagnostic(repairing, { xray: true })).toMatchObject({
      mode: 'repair',
      redParts: ['SteeringAxle', 'SteeringHubCap'],
      pose: null,
    })

    const warnOnlyPrev = {
      status: 'review',
      checks: [{ code: 'overhangs', count: 3, severity: 'warning', details: { parts: [{ part: 'Frame' }] } }],
    }
    expect(extractDiagnosticOverlay(baseScene({
      status: 'changed',
      sourceHash: 'rev-1',
      report: null,
      previousReport: warnOnlyPrev,
    }), true)).toBeNull()
  })

  it('surfaces live Bullet probe telemetry ahead of static findings while mechanics checks run', () => {
    const overlay = extractDiagnosticOverlay(baseScene({
      status: 'checking',
      activeStage: 'mechanics',
      liveProbe: { phase: 'movement', connection: 'FrontSteering', parts: ['Frame', 'SteeringAxle'], actual: { FrontSteering: -12 } },
      previousReport: {
        status: 'needs_repair',
        checks: [{
          code: 'excessive_penetration', count: 1, severity: 'error',
          details: { collision: { parts: ['SteeringAxle', 'SteeringHubCap'], positionMm: [3.5, -26.1, 54.7] } },
        }],
      },
    }), true)
    expect(overlay?.liveProbe).toMatchObject({ phase: 'movement', connection: 'FrontSteering', parts: ['Frame', 'SteeringAxle'] })
    expect(resolveViewportDiagnostic(overlay, { xray: true, poseEnabled: true })).toMatchObject({
      mode: 'probe',
      tone: 'probe',
      probeParts: ['Frame', 'SteeringAxle'],
      connection: 'FrontSteering',
      pose: { FrontSteering: -12 },
    })
    expect(resolveViewportDiagnostic(overlay, { hidden: true })).toBeNull()
  })

  it('surfaces publish-time CAD checks immediately during build iterations without waiting for validation_mechanics', () => {
    const publishChecks = {
      sourceHash: 'rev-2',
      status: 'needs_repair',
      checks: [
        {
          code: 'intersecting_faces', count: 14, severity: 'error',
          details: { pairs: [{ a: 'SteeringAxle', b: 'SteeringRack', count: 14, positionMm: [-0.8, -36, 30.1] }] },
        },
        { code: 'overhangs', count: 200, severity: 'warning', details: { parts: [{ part: 'Frame' }, { part: 'WheelFL' }] } },
      ],
    }
    const overlay = extractDiagnosticOverlay({
      selectedModel: PATH,
      design: { path: PATH, url: '/box_kart/model.usda', contentHash: 'rev-2', publishChecks },
      validation: null,
    }, true)
    expect(overlay?.repairing).toBe(false)
    expect(overlay?.findings.map(item => item.code)).toEqual(['intersecting_faces'])
    expect(resolveViewportDiagnostic(overlay, { xray: true })).toMatchObject({
      mode: 'finding',
      tone: 'error',
      redParts: ['SteeringAxle', 'SteeringRack'],
      contactMm: [-0.8, -36, 30.1],
    })

    // While a new build is still running checks, previousPublishChecks stays visible as a repairing target.
    const repairingFromPublish = extractDiagnosticOverlay({
      selectedModel: PATH,
      design: { path: PATH, url: '/box_kart/model.usda', contentHash: 'rev-3', previousPublishChecks: publishChecks },
      validation: null,
    }, true)
    expect(repairingFromPublish?.repairing).toBe(true)
    expect(repairingFromPublish?.findings.map(item => item.code)).toEqual(['intersecting_faces'])

    // A clean publishChecks does not drop an unresolved prior Bullet mechanics error while repairing.
    const cleanPublish = {
      sourceHash: 'rev-2',
      status: 'review',
      checks: [{ code: 'overhangs', count: 200, severity: 'warning', details: { parts: [{ part: 'Frame' }] } }],
    }
    const keptBulletRepair = extractDiagnosticOverlay({
      selectedModel: PATH,
      design: { path: PATH, url: '/box_kart/model.usda', contentHash: 'rev-2', publishChecks: cleanPublish },
      validation: {
        error: null,
        models: [{
          path: PATH,
          sourceHash: 'rev-1',
          status: 'changed',
          report: null,
          previousReport: {
            status: 'needs_repair',
            checks: [{ code: 'unretained_part', connection: 'SteeringRackCap1Lock', count: 1, severity: 'error', details: { maxPivotDriftMm: 1.62 } }],
          },
        }],
      },
    }, true)
    expect(keptBulletRepair?.repairing).toBe(true)
    expect(keptBulletRepair?.findings.map(item => item.code)).toEqual(['unretained_part'])
  })

  it('restricts print-orientation advisories to disassembled print layout mode and excludes them from assembled view', () => {
    const printBedAdvisoriesOnly = {
      status: 'review',
      checks: [
        { code: 'overhangs', count: 5224, severity: 'warning', details: { parts: [{ part: 'Frame' }, { part: 'WheelFL' }] } },
        { code: 'floating_islands', count: 14, severity: 'warning', details: { parts: [{ part: 'Frame' }, { part: 'FrontKnuckleL' }, { part: 'SteeringRack' }] } },
        { code: 'tip_over_risk', count: 5, severity: 'warning', details: { parts: [{ part: 'Frame' }, { part: 'WheelFL' }] } },
        { code: 'trapped_overhangs', count: 9, severity: 'warning', details: { parts: [{ part: 'Frame' }, { part: 'SteeringAxle' }] } },
        { code: 'small_bed_contact', count: 2, severity: 'warning', details: { parts: [{ part: 'WheelFL' }] } },
      ],
    }
    expect(extractDiagnosticOverlay(baseScene({ status: 'review', report: printBedAdvisoriesOnly }), false)).toBeNull()
    expect(extractDiagnosticOverlay({
      selectedModel: PATH,
      design: { path: PATH, url: '/box_kart/model.usda', contentHash: 'rev-2', publishChecks: { sourceHash: 'rev-2', ...printBedAdvisoriesOnly } },
      validation: null,
    }, false)).toBeNull()

    // Disassembled print mode exposes all five print-plate advisories and omits assembled viewport X-ray specs.
    const printOverlay = extractDiagnosticOverlay(baseScene({ status: 'review', report: printBedAdvisoriesOnly }), false, { printMode: true })
    expect(printOverlay?.printMode).toBe(true)
    expect(printOverlay?.findings.map(item => item.code)).toEqual([
      'overhangs',
      'floating_islands',
      'tip_over_risk',
      'trapped_overhangs',
      'small_bed_contact',
    ])
    expect(resolveViewportDiagnostic(printOverlay)).toBeNull()

    const mixedWarnings = {
      status: 'review',
      checks: [
        { code: 'overhangs', count: 4564, severity: 'warning', details: { parts: [{ part: 'Frame' }] } },
        { code: 'floating_islands', count: 14, severity: 'warning', details: { parts: [{ part: 'Frame' }, { part: 'FrontKnuckleL' }] } },
        { code: 'unprintable_thin_walls', count: 1, severity: 'warning', details: { parts: [{ part: 'WheelFL' }] } },
      ],
    }
    const assembled = extractDiagnosticOverlay(baseScene({ status: 'review', report: mixedWarnings }), false)
    expect(assembled?.findings.map(item => item.code)).toEqual(['unprintable_thin_walls'])
    expect(resolveViewportDiagnostic(assembled)).toMatchObject({ amberParts: ['WheelFL'], localize: false })

    const printMixed = extractDiagnosticOverlay(baseScene({ status: 'review', report: mixedWarnings }), false, { printMode: true })
    expect(printMixed?.findings.map(item => item.code)).toEqual(['overhangs', 'floating_islands'])
  })

  it('resolves both contributing bodies and error red highlighting for coupling_not_driven findings', () => {
    const assembly = {
      root: 'Frame',
      connections: [
        { id: 'FrontSteering', parent: 'Frame', child: 'SteeringAxle', kind: 'revolute' },
        { id: 'SteeringRackSlide', parent: 'Frame', child: 'SteeringRack', kind: 'prismatic' },
        { id: 'FrontSteerL', parent: 'Frame', child: 'FrontKnuckleL', kind: 'revolute' },
      ],
      couplings: [
        { id: 'RackPinionDrive', kind: 'ratio', driver: 'FrontSteering', follower: 'SteeringRackSlide' },
        { id: 'LeftSteeringSlot', kind: 'pin-slot', driver: 'SteeringRackSlide', follower: 'FrontSteerL', pinPart: 'FrontKnuckleL', slotPart: 'SteeringRack' },
      ],
    }
    const report = {
      status: 'needs_repair',
      checks: [
        { code: 'overhangs', count: 100, severity: 'warning', details: { parts: [{ part: 'Frame' }] } },
        {
          code: 'coupling_not_driven',
          connection: 'SteeringRackSlide',
          count: 1,
          severity: 'error',
          details: {
            actual: { FrontSteering: -23.91, SteeringRackSlide: -2.21 },
            coupling: {
              id: 'RackPinionDrive',
              kind: 'ratio',
              driver: 'FrontSteering',
              follower: 'SteeringRackSlide',
              expected: -4.38,
              actual: -2.21,
              error: 2.18,
            },
          },
        },
        {
          code: 'coupling_not_driven',
          connection: 'FrontSteerL',
          count: 1,
          severity: 'error',
          details: {
            coupling: { id: 'LeftSteeringSlot', kind: 'pin-slot', driver: 'SteeringRackSlide', follower: 'FrontSteerL' },
          },
        },
      ],
    }

    const overlay = extractDiagnosticOverlay(baseScene({ status: 'needs_repair', report }), false, { assembly })
    expect(overlay?.findings.map(item => item.id)).toEqual([
      'coupling_not_driven:SteeringRackSlide',
      'coupling_not_driven:FrontSteerL',
    ])
    const rackSpec = resolveViewportDiagnostic(overlay, { xray: true, poseEnabled: true })
    expect(rackSpec).toMatchObject({
      mode: 'finding',
      tone: 'error',
      role: 'collision',
      redParts: ['SteeringAxle', 'SteeringRack'],
      amberParts: [],
      localize: false,
      pose: { FrontSteering: -23.91, SteeringRackSlide: -2.21 },
    })
    expect(rackSpec?.coupling).toMatchObject({
      driver: 'FrontSteering',
      follower: 'SteeringRackSlide',
      driverActual: -23.91,
      driverUnit: 'deg',
      followerUnit: 'mm',
      actual: -2.21,
      expected: -4.38,
    })

    const slotFinding = overlay!.findings[1]
    const slotSpec = resolveViewportDiagnostic(overlay, { selectedId: slotFinding.id })
    expect(slotSpec).toMatchObject({
      tone: 'error',
      role: 'collision',
      redParts: ['FrontKnuckleL', 'SteeringRack'],
      amberParts: [],
      localize: false,
    })
  })
})
