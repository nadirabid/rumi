/** MuJoCo WASM coupled-mechanism solver tests (MJCF compilation, real WASM solve, and USD round-trip). */
import * as THREE from 'three'
import { expect, it } from 'vitest'
import { validateUsd } from '../viewer/usd.js'
import { disposeModel } from '../viewer/viewport/model.js'
import { buildAssemblyMjcf, createMujocoSolver } from '../viewer/viewport/mujoco-motion.js'
import { parseUsdModel } from '../viewer/viewport/usd.js'
import { robotUsd } from './fixtures/robot-usd.js'

const steeringAssembly = {
  version: 1,
  root: 'Frame',
  parts: [
    { id: 'Frame', mesh: 'Frame' },
    { id: 'SteeringAxle', mesh: 'SteeringAxle' },
    { id: 'SteeringWheel', mesh: 'SteeringWheel' },
    { id: 'SteeringRack', mesh: 'SteeringRack' },
    { id: 'FrontKnuckleL', mesh: 'FrontKnuckleL' },
    { id: 'FrontKnuckleR', mesh: 'FrontKnuckleR' },
    { id: 'WheelFL', mesh: 'WheelFL' },
    { id: 'WheelFR', mesh: 'WheelFR' },
  ],
  connections: [
    { id: 'FrontSteering', parent: 'Frame', child: 'SteeringAxle', kind: 'revolute', pivot: [0, -14.7, 25], axis: [0, 0, 1], range: [-18, 18], label: 'Steering wheel' },
    { id: 'WheelOnAxle', parent: 'SteeringAxle', child: 'SteeringWheel', kind: 'fixed' },
    { id: 'SteeringRackSlide', parent: 'Frame', child: 'SteeringRack', kind: 'prismatic', pivot: [0, -35.8, 19], axis: [1, 0, 0], range: [-4.4, 4.4], label: 'Steering rack' },
    { id: 'FrontSteerL', parent: 'Frame', child: 'FrontKnuckleL', kind: 'revolute', pivot: [-44.5, -50, 19], axis: [0, 0, 1], range: [-18, 18], label: 'Left steering' },
    { id: 'FrontSteerR', parent: 'Frame', child: 'FrontKnuckleR', kind: 'revolute', pivot: [44.5, -50, 19], axis: [0, 0, 1], range: [-18, 18], label: 'Right steering' },
    { id: 'WheelFLFixed', parent: 'FrontKnuckleL', child: 'WheelFL', kind: 'fixed' },
    { id: 'WheelFRFixed', parent: 'FrontKnuckleR', child: 'WheelFR', kind: 'fixed' },
  ],
  couplings: [
    { id: 'RackPinionDrive', kind: 'ratio', driver: 'FrontSteering', follower: 'SteeringRackSlide', ratio: (14.0 * Math.PI) / 180.0 },
    { id: 'LeftSteeringSlot', kind: 'pin-slot', driver: 'SteeringRackSlide', follower: 'FrontSteerL', pinPart: 'FrontKnuckleL', slotPart: 'SteeringRack', anchor: [-44.5, -35.8, 19], slotAxis: [0, 1, 0], slotRange: [-3, 3] },
    { id: 'RightSteeringSlot', kind: 'pin-slot', driver: 'SteeringRackSlide', follower: 'FrontSteerR', pinPart: 'FrontKnuckleR', slotPart: 'SteeringRack', anchor: [44.5, -35.8, 19], slotAxis: [0, 1, 0], slotRange: [-3, 3] },
  ],
  manufacturing: { mode: 'separate' },
}

it('compiles coupled assemblies to MJCF and solves rack-and-pinion + dual pin-in-slot via MuJoCo WASM', async () => {
  const compiled = buildAssemblyMjcf(steeringAssembly)
  expect(compiled).not.toBeNull()
  expect([...compiled!.actuators.keys()]).toEqual(['FrontSteering'])
  expect(compiled!.xml).toContain('integrator="implicitfast"')
  expect(compiled!.xml).toContain('joint1="SteeringRackSlide" joint2="FrontSteering"')
  expect(compiled!.xml).toContain('body1="FrontKnuckleL" body2="_slot_LeftSteeringSlot"')

  const solver = await createMujocoSolver(steeringAssembly)
  expect(solver).not.toBeNull()
  try {
    const pos = solver!.solve(new Map([['FrontSteering', 15]]))
    expect(pos.get('FrontSteering')).toBeCloseTo(15, 1)
    const expectedRack = 15 * ((14.0 * Math.PI) / 180.0)
    // Pin sits at +14.2 mm in +Y from each knuckle pivot; pushing the rack +X rotates the knuckles -Z.
    const expectedAngle = -Math.asin(expectedRack / 14.2) * (180 / Math.PI)
    expect(pos.get('SteeringRackSlide')).toBeCloseTo(expectedRack, 2)
    expect(pos.get('FrontSteerL')).toBeCloseTo(expectedAngle, 1)
    expect(pos.get('FrontSteerR')).toBeCloseTo(expectedAngle, 1)

    const neg = solver!.solve(new Map([['FrontSteering', -15]]))
    expect(neg.get('FrontSteering')).toBeCloseTo(-15, 1)
    expect(neg.get('SteeringRackSlide')).toBeCloseTo(-expectedRack, 2)
    expect(neg.get('FrontSteerL')).toBeCloseTo(-expectedAngle, 1)
    expect(neg.get('FrontSteerR')).toBeCloseTo(-expectedAngle, 1)
  } finally {
    solver!.dispose()
  }
})

it('parses rumi:couplings in USD, hides follower sliders, and moves coupled parts together', async () => {
  const base = validateUsd(robotUsd())
  const mesh = base.slice(base.indexOf('    def Mesh "Door"'), base.indexOf('    def Mesh "Body"')).replace('"Door"', '"Slide"')
  const joint = base.slice(base.indexOf('    def PhysicsRevoluteJoint'), base.lastIndexOf('}'))
    .replace('PhysicsRevoluteJoint "DoorHinge"', 'PhysicsPrismaticJoint "SlideJoint"')
    .replace('</Model/Door>', '</Model/Slide>').replace('"Door"', '"Slide"')
    .replace('upperLimit = 90', 'upperLimit = 0.02').replace('axis = "Z"', 'axis = "X"')
  const couplings = [
    { id: 'RackDrive', kind: 'ratio', driver: 'DoorHinge', follower: 'SlideJoint', ratio: 0.2 },
  ]
  const coupledUsd = base
    .replace('token rumi:manufacturingMode',
      `string rumi:couplings = ${JSON.stringify(JSON.stringify(couplings))}\n    token rumi:manufacturingMode`)
    .replace('robotJoints = </Model/DoorHinge>', 'robotJoints = [</Model/DoorHinge>, </Model/SlideJoint>]')
    .replace('</Model/Body>,', '</Model/Body>, </Model/Slide>,')
    .replace(/}\s*$/, `${mesh}${joint}}`)

  const model = await parseUsdModel(new TextEncoder().encode(coupledUsd).buffer)
  const parent = new THREE.Group()
  parent.add(model.root)
  try {
    expect(model.motionIssue).toBeUndefined()
    // Only the root driver gets a slider; the coupled follower is hidden from standalone controls.
    expect(model.motionDefinitions.map((c: { label: string }) => c.label)).toEqual(['Door'])
    const restSlide = new THREE.Box3().setFromObject(model.root.getObjectByName('Slide')!).getCenter(new THREE.Vector3())
    const preview = model.createMotionPreview(parent)
    try {
      preview.update({ joint0: 50 })
      parent.updateMatrixWorld(true)
      const movedSlide = new THREE.Box3().setFromObject(preview.root.getObjectByName('Slide')!).getCenter(new THREE.Vector3())
      // 50 deg * 0.2 mm/deg = 10 mm along +X
      expect(movedSlide.x - restSlide.x).toBeCloseTo(10, 1)
    } finally { preview.dispose() }
  } finally {
    model.disposeMotion?.()
    disposeModel(model.root)
  }
})
