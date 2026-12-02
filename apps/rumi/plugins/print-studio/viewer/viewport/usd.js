/** Load the canonical USD robot into Three.js and project its joints into preview controls. */
import * as THREE from 'three'
import { USDComposer } from 'three/addons/loaders/usd/USDComposer.js'
import { validateUsd } from '../usd.js'
import { validateRobotAssembly } from '../mechanics.js'
import { buildModel } from './model.js'
import { robotMotion } from './assembly-motion.js'
import { createMujocoSolver } from './mujoco-motion.js'
import { parseUsdData } from './usd-parser.js'

function robotDescription(specs, objects) {
  const fields = specs['/']?.fields
  if (fields?.upAxis !== 'Z' || fields?.metersPerUnit !== 1) throw new Error('Publish robot USD in metres with Z up')
  const root = `/${fields.defaultPrim}`
  const attribute = (path, name, fallback) => {
    const field = specs[`${path}.${name}`]?.fields
    if (!field || field.default === undefined) return fallback
    if (field.typeName === 'bool') {
      if (['true', '1', true, 1].includes(field.default)) return true
      if (['false', '0', false, 0].includes(field.default)) return false
      throw new Error('USD boolean attribute must be true or false')
    }
    return field.default
  }
  // Three's USDA parser retains multi-target relationship arrays as one bracketed string.
  const targets = (path, name) => (specs[`${path}.${name}`]?.fields.targetPaths ?? [])
    .flatMap(value => value.startsWith('[') ? value.slice(1, -1).split(',').map(path => path.trim()).filter(Boolean) : [value])
    .filter(path => path !== 'None')
  const hasSchema = (path, schema) => {
    const value = attribute(path, 'apiSchemas', '[]')
    return (Array.isArray(value) ? value : JSON.parse(value)).includes(schema)
  }
  if (!hasSchema(root, 'IsaacRobotAPI')) throw new Error('USD default prim requires IsaacRobotAPI')
  const meshes = Object.entries(specs).filter(([, spec]) => spec.specType === 6 && spec.fields.typeName === 'Mesh').map(([path]) => path)
  const links = targets(root, 'isaac:physics:robotLinks')
  const joints = targets(root, 'isaac:physics:robotJoints')
  if (!links.length || links.length !== meshes.length || new Set(links).size !== links.length || meshes.some(path => !links.includes(path))) {
    throw new Error('Isaac robotLinks must include each physical mesh exactly once')
  }
  const physicsJoints = Object.entries(specs).filter(([, spec]) => spec.specType === 6 && /^Physics.*Joint$/.test(spec.fields.typeName)).map(([path]) => path)
  if (new Set(joints).size !== joints.length || physicsJoints.length !== joints.length || physicsJoints.some(path => !joints.includes(path))) {
    throw new Error('Isaac robotJoints must include every physics joint exactly once')
  }
  const name = path => path.split('/').at(-1)
  for (const path of links) {
    if (!['IsaacLinkAPI', 'PhysicsRigidBodyAPI', 'PhysicsCollisionAPI'].every(schema => hasSchema(path, schema))) {
      throw new Error('Each robot link needs IsaacLinkAPI, rigid body and collision schemas')
    }
    if (!attribute(path, 'physics:rigidBodyEnabled', true) || !attribute(path, 'physics:collisionEnabled', true) || attribute(path, 'physics:kinematicEnabled', false)) {
      throw new Error('Robot links require enabled dynamic rigid bodies and collisions')
    }
  }
  const kinds = { PhysicsFixedJoint: 'fixed', PhysicsRevoluteJoint: 'revolute', PhysicsPrismaticJoint: 'prismatic' }
  const connections = joints.map(path => {
    const kind = kinds[specs[path]?.fields.typeName]
    if (!kind || !hasSchema(path, 'IsaacJointAPI')) throw new Error('Unsupported USD robot joint')
    const parents = targets(path, 'physics:body0'), children = targets(path, 'physics:body1')
    if (parents.length !== 1 || children.length !== 1 || !links.includes(parents[0]) || !links.includes(children[0])) {
      throw new Error('Joint body0 and body1 must each target one robot link')
    }
    if (attribute(path, 'physics:jointEnabled', true) === false) throw new Error('Disabled joint cannot describe a required connection')
    const connection = { id: name(path), parent: name(parents[0]), child: name(children[0]), kind }
    const frames = [parents[0], children[0]].map((body, index) => {
      const object = objects.get(body)
      if (!object) throw new Error('Joint body mesh is not loaded')
      const position = attribute(path, `physics:localPos${index}`, [0, 0, 0])
      const rotation = attribute(path, `physics:localRot${index}`, [0, 0, 0, 1])
      if (position.length !== 3 || rotation.length !== 4 || ![...position, ...rotation].every(Number.isFinite)) throw new Error('Joint frames must be finite')
      const quaternion = new THREE.Quaternion(...rotation)
      if (Math.abs(quaternion.length() - 1) > .00001) throw new Error('Joint frame rotations must be unit quaternions')
      return { object, quaternion, pivot: new THREE.Vector3(...position).applyMatrix4(object.matrixWorld) }
    })
    if (frames[0].pivot.distanceTo(frames[1].pivot) > .001) throw new Error('Joint body frames must meet at the saved rest pose')
    if (kind === 'fixed') {
      for (const axis of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
        const directions = frames.map(frame => new THREE.Vector3(...axis).applyQuaternion(frame.quaternion).transformDirection(frame.object.matrixWorld))
        if (directions[0].distanceTo(directions[1]) > .00001) throw new Error('Fixed joint body frame rotations must agree at the saved rest pose')
      }
      const retainer = attribute(path, 'rumi:retainer')
      const axisName = attribute(path, 'physics:axis')
      const retainerAxis = attribute(path, 'rumi:retainerAxis')
      let axisVector
      if (axisName !== undefined) {
        const localAxis = { X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1] }[axisName]
        if (!localAxis) throw new Error('Joint axis must be X, Y or Z')
        axisVector = new THREE.Vector3(...localAxis).applyQuaternion(frames[0].quaternion).transformDirection(frames[0].object.matrixWorld).toArray()
      } else if (Array.isArray(retainerAxis) && retainerAxis.length === 3 && retainerAxis.every(Number.isFinite)) {
        axisVector = [...retainerAxis]
      }
      const hasPos = attribute(path, 'physics:localPos0') !== undefined
      return {
        ...connection,
        ...(retainer === undefined ? {} : { retainer }),
        ...(axisVector === undefined ? {} : { axis: axisVector }),
        ...(hasPos ? { pivot: frames[0].pivot.toArray() } : {}),
      }
    }
    const parent = frames[0].object
    const axisName = attribute(path, 'physics:axis', 'X')
    const axis = { X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1] }[axisName]
    if (!axis) throw new Error('Joint axis must be X, Y or Z')
    const axes = frames.map(frame => new THREE.Vector3(...axis).applyQuaternion(frame.quaternion).transformDirection(frame.object.matrixWorld))
    if (axes[0].distanceTo(axes[1]) > .00001) throw new Error('Joint body frame axes must agree at the saved rest pose')
    const scale = kind === 'prismatic' ? 1000 : 1
    return { ...connection,
      axis: axes[0].toArray(),
      pivot: new THREE.Vector3(...attribute(path, 'physics:localPos0', [0, 0, 0])).applyMatrix4(parent.matrixWorld).toArray(),
      range: [attribute(path, 'physics:lowerLimit', -Infinity) * scale, attribute(path, 'physics:upperLimit', Infinity) * scale],
      ...(attribute(path, 'rumi:control') === undefined ? {} : { control: attribute(path, 'rumi:control') }),
    }
  })
  const steps = attribute(root, 'rumi:disassembly')
  const controls = attribute(root, 'rumi:motionControls')
  const couplingsRaw = attribute(root, 'rumi:couplings')
  const snapFlexuresRaw = attribute(root, 'rumi:snapFlexures')
  let snapFlexures
  if (typeof snapFlexuresRaw === 'string') {
    try {
      const parsedFlex = JSON.parse(snapFlexuresRaw)
      if (Array.isArray(parsedFlex)) snapFlexures = parsedFlex
    } catch (_error) {
      // Ignore malformed optional snap flexure hints; CAD validator enforces structure.
    }
  }
  const couplings = typeof couplingsRaw === 'string' ? JSON.parse(couplingsRaw) : undefined
  const masses = {}
  for (const path of links) {
    const mass = attribute(path, 'physics:mass')
    const com = attribute(path, 'physics:centerOfMass')
    const inertia = attribute(path, 'physics:diagonalInertia')
    if (Number.isFinite(mass) && mass > 0) {
      masses[name(path)] = {
        mass,
        ...(Array.isArray(com) && com.length === 3 && com.every(Number.isFinite) ? { com: [...com] } : {}),
        ...(Array.isArray(inertia) && inertia.length === 3 && inertia.every(Number.isFinite) ? { inertia: [...inertia] } : {}),
      }
    }
  }
  return { assembly: { version: 1, root: name(links[0]), parts: links.map(path => ({ id: name(path), mesh: name(path) })),
    connections, sequences: JSON.parse(attribute(root, 'rumi:sequences', '[]')),
    ...(couplings === undefined ? {} : { couplings }),
    manufacturing: { mode: attribute(root, 'rumi:manufacturingMode', 'print-in-place'), ...(steps === undefined ? {} : { steps: JSON.parse(steps) }) } },
  ...(Object.keys(masses).length ? { masses } : {}),
  ...(snapFlexures === undefined ? {} : { snapFlexures }),
  presentation: controls === undefined ? undefined : { controls: JSON.parse(controls), joints: new Map(joints.map(path => [path, name(path)])) },
  nodes: meshes.map((path, mesh) => ({ name: name(path), mesh })) }
}

const BREP_FACE_KINDS = new Set(['plane', 'cylinder', 'cone', 'sphere', 'torus', 'freeform'])

function viewerTrianglePermutation(specs, meshPath, faceCounts) {
  let triangleCount = 0
  const offsets = new Int32Array(faceCounts.length)
  for (let i = 0; i < faceCounts.length; i++) {
    offsets[i] = triangleCount
    if (faceCounts[i] >= 3) triangleCount += faceCounts[i] - 2
  }
  const subsetPrefix = `${meshPath}/`
  const subsets = []
  for (const [path, spec] of Object.entries(specs)) {
    if (spec.specType !== 6 || spec.fields?.typeName !== 'GeomSubset') continue
    if (!path.startsWith(subsetPrefix) || path.slice(subsetPrefix.length).includes('/')) continue
    const indices = specs[`${path}.indices`]?.fields?.default
    if (indices && indices.length > 0) subsets.push(indices)
  }
  if (!subsets.length) return null
  const triangleToSubset = new Int32Array(triangleCount).fill(-1)
  for (let si = 0; si < subsets.length; si++) {
    for (const faceIdx of subsets[si]) {
      if (faceIdx < 0 || faceIdx >= faceCounts.length) continue
      const triStart = offsets[faceIdx]
      const triCount = faceCounts[faceIdx] - 2
      for (let t = 0; t < triCount; t++) triangleToSubset[triStart + t] = si
    }
  }
  const order = Array.from({ length: triangleCount }, (_, original) => ({ original, subset: triangleToSubset[original] }))
  order.sort((a, b) => a.subset - b.subset)
  const permutation = new Int32Array(triangleCount)
  for (let i = 0; i < triangleCount; i++) permutation[i] = order[i].original
  return permutation
}

function attachBrepFaces(specs, objects) {
  const vec3 = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
  for (const [path, object] of objects) {
    if (!object?.isMesh) continue
    const raw = specs[`${path}.rumi:brepFaces`]?.fields?.default
    if (typeof raw !== 'string') continue
    let parsed
    try { parsed = JSON.parse(raw) } catch (_error) { continue }
    if (!Array.isArray(parsed) || !parsed.length) continue
    const geometry = object.geometry
    const viewerCount = (geometry.index?.count ?? geometry.getAttribute('position')?.count ?? 0) / 3
    if (!Number.isInteger(viewerCount) || viewerCount <= 0) continue
    const faceCounts = specs[`${path}.faceVertexCounts`]?.fields?.default
    const permutation = faceCounts?.length ? viewerTrianglePermutation(specs, path, faceCounts) : null
    if (permutation && permutation.length !== viewerCount) continue
    const origFaceToBrep = new Int32Array(viewerCount).fill(-1)
    const faces = []
    const byId = new Map()
    let valid = true
    for (const entry of parsed) {
      if (!entry || !Number.isInteger(entry.id) || entry.id < 0 || byId.has(entry.id)
        || !Array.isArray(entry.range) || entry.range.length !== 2
        || !Number.isInteger(entry.range[0]) || !Number.isInteger(entry.range[1])
        || entry.range[0] < 0 || entry.range[1] <= entry.range[0] || entry.range[1] > viewerCount
        || !BREP_FACE_KINDS.has(entry.kind)
        || !Number.isFinite(entry.areaMm2) || entry.areaMm2 < 0
        || !vec3(entry.centerMm) || !vec3(entry.normal)) {
        valid = false
        break
      }
      const radiusMm = entry.radiusMm !== undefined && Number.isFinite(entry.radiusMm) && entry.radiusMm > 0 ? entry.radiusMm : undefined
      const normalized = {
        id: entry.id,
        kind: entry.kind,
        areaMm2: entry.areaMm2,
        centerMm: [...entry.centerMm],
        normal: [...entry.normal],
        ...(radiusMm !== undefined ? { radiusMm } : {}),
      }
      faces.push(normalized)
      byId.set(entry.id, normalized)
      origFaceToBrep.fill(entry.id, entry.range[0], entry.range[1])
    }
    if (!valid || !faces.length) continue
    const faceToBrep = permutation ? new Int32Array(viewerCount) : origFaceToBrep
    if (permutation) {
      for (let i = 0; i < viewerCount; i++) faceToBrep[i] = origFaceToBrep[permutation[i]]
    }
    const metadata = { faces, byId, faceToBrep }
    object.userData.rumiBrepFaces = metadata
    geometry.userData.rumiBrepFaces = metadata
  }
}

/** Parse a self-contained robot USD; malformed joints remain visible but cannot create controls.
 * @param {ArrayBuffer} buffer Immutable ASCII USD bytes.
 * @returns {Promise<object>} Owned millimetre/Z-up model with optional movement controls.
 */
export async function parseUsdModel(buffer) {
  const text = validateUsd(new Uint8Array(buffer))
  const data = parseUsdData(text)
  const specs = data.specsByPath
  const scene = new USDComposer(THREE.DefaultLoadingManager).compose(data, {}, {}, '')
  scene.userData.rumiCoordinateFrame = true
  const root = new THREE.Group()
  root.userData.rumiCoordinateFrame = true
  root.rotation.x = Math.PI / 2
  root.scale.setScalar(1000)
  root.add(scene)
  root.traverse(node => { if (node.type === 'Object3D') node.isGroup = true })
  root.updateMatrixWorld(true)
  const objects = new Map()
  function collect(parent, prefix) {
    for (const child of parent.children) {
      const path = `${prefix}/${child.name}`
      objects.set(path, child)
      collect(child, path)
    }
  }
  collect(scene, '')
  attachBrepFaces(specs, objects)
  let model
  try {
    model = buildModel(() => root)
    const description = robotDescription(specs, objects)
    const metadata = validateRobotAssembly(description)
    const nodeIndices = new Map(description.nodes.map((node, index) => {
      const path = [...objects.keys()].find(path => objects.get(path).isMesh && objects.get(path).name === node.name)
      return [objects.get(path), index]
    }))
    const solver = metadata.assembly?.couplings?.length
      ? await createMujocoSolver(metadata.assembly, description.masses)
      : null
    return {
      ...model,
      robot: metadata,
      ...(description.snapFlexures ? { snapFlexures: description.snapFlexures } : {}),
      ...robotMotion(metadata, description.nodes, root, nodeIndices, undefined, description.presentation, solver),
    }
  } catch (error) {
    if (model) return { ...model, motionIssue: error.message }
    throw error
  }
}
