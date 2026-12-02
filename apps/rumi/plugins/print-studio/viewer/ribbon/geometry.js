/**
 * Pure Three.js procedural geometry builder for canonical shape ribbon op trees.
 * Builds revolve, sweep, loft, extrude, and compose groups in 1–3 ms per piece.
 */
import * as THREE from 'three'
import { VIEWER_PALETTE } from '../palette.js'
import { expandPieceSpec } from './catalog.js'

const DEG = Math.PI / 180

function sectionLoop(shape, rx, ry, sides = 16, polySides = 6) {
  const pts = []
  if (shape === 'rect') {
    return [[-rx, -ry], [rx, -ry], [rx, ry], [-rx, ry]]
  }
  if (shape === 'oct' || shape === 'chamfer_rect') {
    const cx = rx * 0.34, cy = ry * 0.34
    return [
      [-rx + cx, -ry], [rx - cx, -ry], [rx, -ry + cy], [rx, ry - cy],
      [rx - cx, ry], [-rx + cx, ry], [-rx, ry - cy], [-rx, -ry + cy],
    ]
  }
  if (shape === 'hex' || shape === 'poly') {
    const n = shape === 'hex' ? 6 : Math.max(3, Math.min(12, polySides))
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2
      pts.push([Math.cos(a) * rx, Math.sin(a) * ry])
    }
    return pts
  }
  const n = Math.max(8, sides)
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2
    const c = Math.cos(a), s = Math.sin(a)
    if (shape === 'airfoil') {
      const u = (1 - c) * 0.5
      const thick = (0.2969 * Math.sqrt(Math.max(u, 0)) - 0.126 * u - 0.3516 * u * u + 0.2843 * u * u * u - 0.1015 * u * u * u * u) * 5
      pts.push([(u - 0.4) * 2 * rx, (s >= 0 ? thick : -thick) * ry])
    } else if (shape === 'rounded_rect') {
      const k = Math.pow(Math.abs(c), 4) + Math.pow(Math.abs(s), 4)
      const r = Math.pow(k, -0.25)
      pts.push([c * r * rx, s * r * ry])
    } else {
      pts.push([c * rx, s * ry])
    }
  }
  return pts
}

function buildRevolveGeometry(node) {
  const pts = node.profile.map(([r, z]) => new THREE.Vector2(Math.max(0.005, r), z))
  const arc = (node.arcDeg ?? 360) * DEG
  const segs = Math.max(12, Math.round((node.arcDeg ?? 360) / 14))
  // THREE.LatheGeometry revolves around Y; rotate +90° X to convert to Rumi's Z-up frame.
  const geom = new THREE.LatheGeometry(pts, segs, 0, arc)
  geom.rotateX(Math.PI / 2)
  geom.computeVertexNormals()
  return geom
}

function buildSweepGeometry(node) {
  const rawPts = node.path.map(([x, y, z]) => new THREE.Vector3(x, y, z))
  let sampled
  if (rawPts.length >= 3 && node.smooth !== false) {
    const curve = new THREE.CatmullRomCurve3(rawPts, false, 'centripetal', 0.4)
    sampled = curve.getPoints(Math.min(40, Math.max(12, rawPts.length * 4)))
  } else {
    sampled = rawPts
  }
  const secShape = node.section ?? 'circle'
  const baseLoop = sectionLoop(secShape, 1, secShape === 'oval' ? 0.68 : 1, secShape === 'circle' || secShape === 'oval' ? 16 : 8)
  const loopN = baseLoop.length

  // Parallel-transport (Bishop) frames along sampled 3D path prevent twist flips.
  const frames = []
  let prevT = new THREE.Vector3().subVectors(sampled[1], sampled[0]).normalize()
  if (prevT.lengthSq() < 1e-8) prevT.set(0, 0, 1)
  const ref = Math.abs(prevT.z) < 0.85 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0)
  let N = new THREE.Vector3().crossVectors(prevT, ref).normalize()
  let B = new THREE.Vector3().crossVectors(prevT, N).normalize()

  for (let i = 0; i < sampled.length; i++) {
    const T = i === 0
      ? new THREE.Vector3().subVectors(sampled[1], sampled[0]).normalize()
      : i === sampled.length - 1
        ? new THREE.Vector3().subVectors(sampled[i], sampled[i - 1]).normalize()
        : new THREE.Vector3().subVectors(sampled[i + 1], sampled[i - 1]).normalize()
    if (T.lengthSq() < 1e-8) T.copy(prevT)
    const axis = new THREE.Vector3().crossVectors(prevT, T)
    const axisLen = axis.length()
    if (axisLen > 1e-5) {
      const ang = Math.acos(Math.max(-1, Math.min(1, prevT.dot(T))))
      axis.multiplyScalar(1 / axisLen)
      N.applyAxisAngle(axis, ang).normalize()
      B.crossVectors(T, N).normalize()
    }
    prevT = T
    const u = i / (sampled.length - 1)
    const r = node.rStart + (node.rEnd - node.rStart) * u
    frames.push({ p: sampled[i], N: N.clone(), B: B.clone(), r })
  }

  const positions = []
  const pushTri = (a, b, c) => positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
  const ringOf = (frame, scale = 1) => baseLoop.map(([lx, ly]) =>
    frame.p.clone().addScaledVector(frame.N, lx * frame.r * scale).addScaledVector(frame.B, ly * frame.r * scale),
  )

  const outerRings = frames.map(f => ringOf(f, 1))
  for (let i = 0; i < outerRings.length - 1; i++) {
    const r0 = outerRings[i], r1 = outerRings[i + 1]
    for (let s = 0; s < loopN; s++) {
      const s1 = (s + 1) % loopN
      pushTri(r0[s], r1[s], r1[s1])
      pushTri(r0[s], r1[s1], r0[s1])
    }
  }

  if (node.hollow) {
    const innerRings = frames.map(f => ringOf(f, 0.68))
    for (let i = 0; i < innerRings.length - 1; i++) {
      const r0 = innerRings[i], r1 = innerRings[i + 1]
      for (let s = 0; s < loopN; s++) {
        const s1 = (s + 1) % loopN
        pushTri(r0[s], r1[s1], r1[s])
        pushTri(r0[s], r0[s1], r1[s1])
      }
    }
    // Annular end rims
    for (const [oRing, iRing, flip] of [[outerRings[0], innerRings[0], true], [outerRings.at(-1), innerRings.at(-1), false]]) {
      for (let s = 0; s < loopN; s++) {
        const s1 = (s + 1) % loopN
        if (flip) { pushTri(oRing[s], oRing[s1], iRing[s1]); pushTri(oRing[s], iRing[s1], iRing[s]) }
        else { pushTri(oRing[s], iRing[s1], oRing[s1]); pushTri(oRing[s], iRing[s], iRing[s1]) }
      }
    }
  } else {
    const first = outerRings[0], last = outerRings.at(-1)
    const c0 = frames[0].p, c1 = frames.at(-1).p
    for (let s = 0; s < loopN; s++) {
      const s1 = (s + 1) % loopN
      pushTri(c0, first[s1], first[s])
      pushTri(c1, last[s], last[s1])
    }
  }

  const geom = new THREE.BufferGeometry()
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geom.computeVertexNormals()
  return geom
}

function buildLoftGeometry(node) {
  const segs = 24
  const sampleSection = (sec, scale = 1) => {
    const raw = sectionLoop(sec.shape, sec.rx * scale, sec.ry * scale, segs, sec.sides ?? 6)
    // Resample to uniform vertex count `segs` so different section shapes loft cleanly together.
    const out = []
    const m = raw.length
    const rot = (sec.rotDeg ?? 0) * DEG
    const cr = Math.cos(rot), sr = Math.sin(rot)
    for (let i = 0; i < segs; i++) {
      const f = (i / segs) * m
      const i0 = Math.floor(f) % m, i1 = (i0 + 1) % m, t = f - Math.floor(f)
      const lx = raw[i0][0] + (raw[i1][0] - raw[i0][0]) * t
      const ly = raw[i0][1] + (raw[i1][1] - raw[i0][1]) * t
      out.push(new THREE.Vector3(
        lx * cr - ly * sr + (sec.x ?? 0),
        lx * sr + ly * cr + (sec.y ?? 0),
        sec.z,
      ))
    }
    return out
  }

  const rings = node.sections.map(sec => sampleSection(sec, 1))
  const positions = []
  const pushTri = (a, b, c) => positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
  for (let i = 0; i < rings.length - 1; i++) {
    const r0 = rings[i], r1 = rings[i + 1]
    for (let s = 0; s < segs; s++) {
      const s1 = (s + 1) % segs
      pushTri(r0[s], r0[s1], r1[s1])
      pushTri(r0[s], r1[s1], r1[s])
    }
  }
  const first = node.sections[0], last = node.sections.at(-1)
  const c0 = new THREE.Vector3(first.x ?? 0, first.y ?? 0, first.z)
  const c1 = new THREE.Vector3(last.x ?? 0, last.y ?? 0, last.z)
  for (let s = 0; s < segs; s++) {
    const s1 = (s + 1) % segs
    pushTri(c0, rings[0][s1], rings[0][s])
    pushTri(c1, rings.at(-1)[s], rings.at(-1)[s1])
  }

  const geom = new THREE.BufferGeometry()
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geom.computeVertexNormals()
  return geom
}

function buildExtrudeGeometry(node) {
  const shape = new THREE.Shape()
  const pts = node.points
  shape.moveTo(pts[0][0], pts[0][1])
  for (let i = 1; i < pts.length; i++) shape.lineTo(pts[i][0], pts[i][1])
  shape.closePath()
  const bevel = Math.min(node.bevel ?? 0.02, node.depth * 0.25)
  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: node.depth,
    bevelEnabled: bevel > 0.002,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 8,
  })
  geom.translate(0, 0, -node.depth * 0.5)
  if (node.axis === 'y') geom.rotateX(Math.PI / 2)
  else if (node.axis === 'x') { geom.rotateY(Math.PI / 2); geom.rotateX(Math.PI / 2) }
  geom.computeVertexNormals()
  return geom
}

function applyTransform(object, node) {
  if (node.pos) object.position.set(node.pos[0], node.pos[1], node.pos[2])
  if (node.rot) object.rotation.set(node.rot[0] * DEG, node.rot[1] * DEG, node.rot[2] * DEG)
}

function cloneWithSymmetry(object, node) {
  const out = new THREE.Group()
  out.add(object)
  if (node.repeat && node.repeat.count >= 2) {
    const axis = node.repeat.axis === 'x' ? new THREE.Vector3(1, 0, 0)
      : node.repeat.axis === 'y' ? new THREE.Vector3(0, 1, 0)
      : new THREE.Vector3(0, 0, 1)
    for (let i = 1; i < node.repeat.count; i++) {
      const copy = object.clone()
      copy.rotateOnWorldAxis(axis, (i / node.repeat.count) * Math.PI * 2)
      out.add(copy)
    }
  }
  if (node.mirror) {
    const mirrored = object.clone()
    if (node.mirror === 'x') mirrored.scale.x *= -1
    if (node.mirror === 'y') mirrored.scale.y *= -1
    if (node.mirror === 'z') mirrored.scale.z *= -1
    out.add(mirrored)
  }
  return out
}

function buildOpTree(node, materials, geometries) {
  if (!node) return null
  if (node.op === 'compose') {
    const group = new THREE.Group()
    for (const child of node.children ?? []) {
      const built = buildOpTree(child, materials, geometries)
      if (built) group.add(built)
    }
    applyTransform(group, node)
    return cloneWithSymmetry(group, node)
  }
  let geom = null
  if (node.op === 'revolve') geom = buildRevolveGeometry(node)
  else if (node.op === 'sweep') geom = buildSweepGeometry(node)
  else if (node.op === 'loft') geom = buildLoftGeometry(node)
  else if (node.op === 'extrude') geom = buildExtrudeGeometry(node)
  if (!geom) return null
  geometries.push(geom)
  const mat = node.role === 'cutout' ? materials.cutout : materials.solid
  const mesh = new THREE.Mesh(geom, mat)
  applyTransform(mesh, node)
  return cloneWithSymmetry(mesh, node)
}

function findMountWall(node) {
  if (!node || typeof node !== 'object') return null
  if (node.mountWall && node.mountWall !== 'none') return node.mountWall
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findMountWall(child)
      if (found) return found
    }
  }
  return null
}

/**
 * Build a Three.js `Group` for one ribbon piece spec (catalog or dynamic custom op).
 * @param {object} spec Normalized ribbon card spec.
 * @param {{ solidColor?: number, ghost?: boolean, showMountWall?: boolean }} [options] Appearance options.
 * @returns {{ group: THREE.Group, dispose: () => void, bounds: THREE.Box3 } | null} Owned group and disposer.
 */
export function buildRibbonPieceGroup(spec, options = {}) {
  const expanded = expandPieceSpec(spec)
  if (!expanded) return null
  const geometries = []
  const solid = options.ghost
    ? new THREE.MeshStandardMaterial({
      color: VIEWER_PALETTE.ribbonGhost, roughness: 0.38, metalness: 0.04,
      transparent: true, opacity: 0.62, side: THREE.DoubleSide, depthWrite: false,
    })
    : new THREE.MeshStandardMaterial({
      color: options.solidColor ?? VIEWER_PALETTE.ribbonSolid, roughness: 0.56, metalness: 0.06, side: THREE.DoubleSide,
    })
  const cutout = new THREE.MeshStandardMaterial({
    color: options.ghost ? VIEWER_PALETTE.ribbonGhostCutout : VIEWER_PALETTE.ribbonCutout, roughness: 0.82, metalness: 0.02,
    transparent: true, opacity: options.ghost ? 0.45 : 0.72, side: THREE.DoubleSide,
  })
  const wallMat = new THREE.MeshStandardMaterial({
    color: VIEWER_PALETTE.ribbonWall, roughness: 0.75, metalness: 0.02,
    transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false,
  })
  const materials = { solid, cutout }

  const body = buildOpTree(expanded, materials, geometries)
  if (!body) { solid.dispose(); cutout.dispose(); wallMat.dispose(); return null }

  const root = new THREE.Group()
  root.add(body)
  root.updateMatrixWorld(true)
  const bounds = new THREE.Box3().setFromObject(body)
  const space = expanded.space === 'mount_mm' || expanded.space === 'model_mm' ? expanded.space : 'unit'

  // Add a faint reference surface behind wall-mounted pieces so flat vs. sticking-out orientation reads instantly.
  const rawMountWall = findMountWall(expanded)
  const mountWall = options.showMountWall === false ? null : rawMountWall
  if (!options.ghost && (mountWall || space === 'mount_mm')) {
    const size = bounds.getSize(new THREE.Vector3())
    const center = bounds.getCenter(new THREE.Vector3())
    const wallSpan = space === 'mount_mm'
      ? Math.max(size.x, size.z, 12) * 1.18
      : 1.85
    const wallGeom = new THREE.PlaneGeometry(wallSpan, wallSpan)
    geometries.push(wallGeom)
    const wall = new THREE.Mesh(wallGeom, wallMat)
    wall.rotation.x = Math.PI / 2
    if (space === 'mount_mm') {
      wall.position.set(center.x, -0.2, center.z)
    } else {
      wall.position.y = mountWall === 'flat' ? 0.14 : 0.04
    }
    root.add(wall)
  }

  return {
    group: root,
    bounds,
    mountWall: rawMountWall,
    space,
    dispose() {
      for (const g of geometries) g.dispose()
      solid.dispose()
      cutout.dispose()
      wallMat.dispose()
    },
  }
}
