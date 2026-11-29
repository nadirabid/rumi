/** Zoom-driven facet and recursive sub-cell addressing with exact triangle clipping. */
import * as THREE from 'three'
import { modelLocalPartMatrix, modelPartPath } from './cursor-geometry.js'
import { createSurfaceIndex } from './surfaces.js'

export const MIN_FACET_PIXELS = 88
export const MIN_SUBCELL_PIXELS = 76
export const MIN_CELL_MM = 0.25
export const MAX_SUBDIVISION_DEPTH = 8
const MIN_NESTED_ZOOM_RATIO = 1.25
const AXIS_ASPECT_LIMIT = 3
const CLIP_EPSILON = 1e-6

const SUBCELL_STEPS = new Set(['00', '10', '01', '11', 'u0', 'u1', 'v0', 'v1'])
const DIRECTION_TOKENS = new Set(['top', 'bottom', 'upper', 'lower', 'left', 'right', 'front', 'back', 'rear', 'center', 'middle'])

const round = (value, decimals = 4) => {
  const factor = 10 ** decimals
  const rounded = Math.round(value * factor) / factor
  return Object.is(rounded, -0) ? 0 : rounded
}

function readFaceCorners(geometry, faceIndex, a, b, c) {
  const position = geometry.getAttribute('position')
  const index = geometry.index
  const i0 = index ? index.getX(faceIndex * 3) : faceIndex * 3
  const i1 = index ? index.getX(faceIndex * 3 + 1) : faceIndex * 3 + 1
  const i2 = index ? index.getX(faceIndex * 3 + 2) : faceIndex * 3 + 2
  a.fromBufferAttribute(position, i0)
  b.fromBufferAttribute(position, i1)
  c.fromBufferAttribute(position, i2)
}

function tangentBasis(normal) {
  const uAxis = new THREE.Vector3()
  const vAxis = new THREE.Vector3()
  const horizontal = Math.abs(normal.z) >= 0.85
  if (!horizontal) {
    vAxis.set(0, 0, 1).addScaledVector(normal, -normal.z)
    if (vAxis.lengthSq() < 1e-10) vAxis.set(0, 1, 0)
    else vAxis.normalize()
    // Facing the outward normal with +Z up, cross(vAxis, normal) points to viewer right.
    uAxis.crossVectors(vAxis, normal).normalize()
  } else {
    uAxis.set(1, 0, 0).addScaledVector(normal, -normal.x)
    if (uAxis.lengthSq() < 1e-10) uAxis.set(0, 1, 0)
    else uAxis.normalize()
    vAxis.crossVectors(normal, uAxis).normalize()
  }
  return { uAxis, vAxis, horizontal }
}

/**
 * Compute model-local outward unit normal for one triangle on a saved mesh.
 * @param {THREE.Mesh} node Saved mesh.
 * @param {THREE.Object3D | null} placement Viewer placement group to exclude.
 * @param {number} faceIndex Triangle index on `node.geometry`.
 * @returns {number[] | null} Unit normal `[nx, ny, nz]` in model-local space, or null if degenerate.
 */
export function triangleModelLocalNormal(node, placement, faceIndex) {
  if (!node?.geometry || !Number.isInteger(faceIndex) || faceIndex < 0) return null
  const position = node.geometry.getAttribute('position')
  const count = (node.geometry.index?.count ?? position?.count ?? 0) / 3
  if (faceIndex >= count) return null
  const modelLocal = modelLocalPartMatrix(node, placement)
  if (!modelLocal) return null
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3()
  readFaceCorners(node.geometry, faceIndex, a, b, c)
  a.applyMatrix4(modelLocal)
  b.applyMatrix4(modelLocal)
  c.applyMatrix4(modelLocal)
  const normal = new THREE.Vector3()
  if (modelLocal.determinant() < 0) THREE.Triangle.getNormal(a, c, b, normal)
  else THREE.Triangle.getNormal(a, b, c, normal)
  if (normal.lengthSq() < 1e-12) return null
  normal.normalize()
  return [round(normal.x, 5), round(normal.y, 5), round(normal.z, 5)]
}

/**
 * Look up optional analytic B-Rep face metadata for a triangle on a saved mesh.
 * @param {THREE.Mesh} node Saved mesh.
 * @param {number} faceIndex Triangle index on `node.geometry`.
 * @returns {object | null} Detached B-Rep face summary or null when unavailable.
 */
export function brepFaceForTriangle(node, faceIndex) {
  const brep = node?.userData?.rumiBrepFaces ?? node?.geometry?.userData?.rumiBrepFaces
  if (!brep || !Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex >= brep.faceToBrep.length) return null
  const id = brep.faceToBrep[faceIndex]
  if (id < 0) return null
  const face = brep.byId.get(id)
  if (!face) return null
  return {
    id: face.id,
    kind: face.kind,
    areaMm2: face.areaMm2,
    centerMm: [...face.centerMm],
    normal: [...face.normal],
    ...(face.radiusMm !== undefined ? { radiusMm: face.radiusMm } : {}),
  }
}

function buildPartFacets(node, placement, allowedFaces, surfaceIndexes) {
  const geometry = node.geometry
  const position = geometry.getAttribute('position')
  const count = (geometry.index?.count ?? position.count) / 3
  const modelLocal = modelLocalPartMatrix(node, placement)
  if (!modelLocal) return null
  const brep = node.userData.rumiBrepFaces ?? geometry.userData.rumiBrepFaces
  let spatial = null
  if (!brep) {
    spatial = geometry.userData.rumiSurfaceIndex ?? surfaceIndexes.get(geometry)
    if (!spatial) { spatial = createSurfaceIndex(geometry); surfaceIndexes.set(geometry, spatial) }
  }
  const byKey = new Map()
  const faceToKey = new Array(count).fill(null)
  for (let face = 0; face < count; face++) {
    if (allowedFaces && !allowedFaces[face]) continue
    let key, brepFace = null, surfaceId = null
    if (brep && face < brep.faceToBrep.length && brep.faceToBrep[face] >= 0) {
      const bid = brep.faceToBrep[face]
      brepFace = brep.byId.get(bid) ?? null
      key = `b${bid}`
    } else {
      if (!spatial) {
        spatial = geometry.userData.rumiSurfaceIndex ?? surfaceIndexes.get(geometry)
        if (!spatial) { spatial = createSurfaceIndex(geometry); surfaceIndexes.set(geometry, spatial) }
      }
      surfaceId = spatial.surface(face)
      key = `s${surfaceId}`
    }
    faceToKey[face] = key
    let bucket = byKey.get(key)
    if (!bucket) {
      bucket = { key, node, modelLocal, brepFace, surfaceId, faces: [] }
      byKey.set(key, bucket)
    }
    bucket.faces.push(face)
  }

  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3()
  const ab = new THREE.Vector3(), ac = new THREE.Vector3(), cross = new THREE.Vector3()
  const flip = modelLocal.determinant() < 0
  const facets = new Map()
  for (const [key, bucket] of byKey) {
    let area = 0
    const weightedCenter = new THREE.Vector3()
    const weightedNormal = new THREE.Vector3()
    const bounds = new THREE.Box3()
    const localBounds = new THREE.Box3()
    for (const face of bucket.faces) {
      readFaceCorners(geometry, face, a, b, c)
      localBounds.expandByPoint(a).expandByPoint(b).expandByPoint(c)
      a.applyMatrix4(modelLocal)
      b.applyMatrix4(modelLocal)
      c.applyMatrix4(modelLocal)
      bounds.expandByPoint(a).expandByPoint(b).expandByPoint(c)
      if (flip) { ab.subVectors(c, a); ac.subVectors(b, a) }
      else { ab.subVectors(b, a); ac.subVectors(c, a) }
      cross.crossVectors(ab, ac)
      const triArea = 0.5 * cross.length()
      area += triArea
      weightedNormal.add(cross)
      weightedCenter.x += ((a.x + b.x + c.x) / 3) * triArea
      weightedCenter.y += ((a.y + b.y + c.y) / 3) * triArea
      weightedCenter.z += ((a.z + b.z + c.z) / 3) * triArea
    }
    const center = area > 1e-12 ? weightedCenter.multiplyScalar(1 / area) : bounds.getCenter(new THREE.Vector3())
    const normal = new THREE.Vector3()
    if (bucket.brepFace?.kind === 'plane') normal.fromArray(bucket.brepFace.normal)
    else if (weightedNormal.lengthSq() > 1e-12) normal.copy(weightedNormal)
    else if (bucket.brepFace) normal.fromArray(bucket.brepFace.normal)
    else normal.set(0, 0, 1)
    if (normal.lengthSq() > 1e-12) normal.normalize()
    else normal.set(0, 0, 1)

    const { uAxis, vAxis, horizontal } = tangentBasis(normal)
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity
    for (const face of bucket.faces) {
      readFaceCorners(geometry, face, a, b, c)
      for (const corner of [a, b, c]) {
        corner.applyMatrix4(modelLocal)
        const u = corner.dot(uAxis), v = corner.dot(vAxis)
        if (u < uMin) uMin = u
        if (u > uMax) uMax = u
        if (v < vMin) vMin = v
        if (v > vMax) vMax = v
      }
    }
    facets.set(key, {
      key,
      node,
      modelLocal,
      partPath: modelPartPath(node, placement),
      brepFace: bucket.brepFace,
      surfaceId: bucket.surfaceId,
      faces: bucket.faces,
      areaMm2: area,
      center,
      normal,
      uAxis,
      vAxis,
      horizontal,
      uMin,
      uMax,
      vMin,
      vMax,
      bounds,
      localSize: localBounds.getSize(new THREE.Vector3()),
      clipCache: new Map(),
    })
  }
  return { facets, faceToKey }
}

function clipPolygonPlane(poly, normal, offset, keepGreater) {
  if (!poly.length) return poly
  const out = []
  const signed = vertex => {
    const d = vertex.m[0] * normal.x + vertex.m[1] * normal.y + vertex.m[2] * normal.z - offset
    return keepGreater ? d : -d
  }
  let prev = poly[poly.length - 1]
  let prevD = signed(prev)
  for (let i = 0; i < poly.length; i++) {
    const curr = poly[i]
    const currD = signed(curr)
    const prevIn = prevD >= -CLIP_EPSILON
    const currIn = currD >= -CLIP_EPSILON
    if (currIn !== prevIn) {
      const denom = prevD - currD
      const t = Math.abs(denom) > 1e-15 ? Math.max(0, Math.min(1, prevD / denom)) : 0.5
      out.push({
        m: [
          prev.m[0] + (curr.m[0] - prev.m[0]) * t,
          prev.m[1] + (curr.m[1] - prev.m[1]) * t,
          prev.m[2] + (curr.m[2] - prev.m[2]) * t,
        ],
        l: [
          prev.l[0] + (curr.l[0] - prev.l[0]) * t,
          prev.l[1] + (curr.l[1] - prev.l[1]) * t,
          prev.l[2] + (curr.l[2] - prev.l[2]) * t,
        ],
      })
    }
    if (currIn) out.push(curr)
    prev = curr
    prevD = currD
  }
  return out
}

/**
 * Clip a subset of triangles on `node` against model-local half-planes.
 * @param {THREE.Mesh} node Source mesh.
 * @param {number[]} faceIndices Triangle indices to clip.
 * @param {THREE.Matrix4} modelLocal Affine matrix from node-local to model-local mm.
 * @param {{ normal: THREE.Vector3, offset: number, keepGreater: boolean }[]} planes Half-plane constraints.
 * @returns {{ nodeLocalPositions: Float32Array, modelLocalPositions: Float32Array, boundsMm: number[], centerMm: number[], areaMm2: number } | null} Clipped triangles and measurements, or null when empty.
 */
export function clipTrianglesByPlanes(node, faceIndices, modelLocal, planes) {
  const geometry = node.geometry
  const flip = modelLocal.determinant() < 0
  const nodeVerts = []
  const modelVerts = []
  const la = new THREE.Vector3(), lb = new THREE.Vector3(), lc = new THREE.Vector3()
  const ma = new THREE.Vector3(), mb = new THREE.Vector3(), mc = new THREE.Vector3()
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), cross = new THREE.Vector3()
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  let areaMm2 = 0, cx = 0, cy = 0, cz = 0

  for (let idx = 0; idx < faceIndices.length; idx++) {
    readFaceCorners(geometry, faceIndices[idx], la, lb, lc)
    ma.copy(la).applyMatrix4(modelLocal)
    mb.copy(lb).applyMatrix4(modelLocal)
    mc.copy(lc).applyMatrix4(modelLocal)

    let outside = false
    let allInside = true
    for (let p = 0; p < planes.length; p++) {
      const { normal, offset, keepGreater } = planes[p]
      const sign = keepGreater ? 1 : -1
      const da = sign * (ma.dot(normal) - offset)
      const db = sign * (mb.dot(normal) - offset)
      const dc = sign * (mc.dot(normal) - offset)
      if (da < -CLIP_EPSILON && db < -CLIP_EPSILON && dc < -CLIP_EPSILON) { outside = true; break }
      if (da < CLIP_EPSILON || db < CLIP_EPSILON || dc < CLIP_EPSILON) allInside = false
    }
    if (outside) continue

    let poly
    if (allInside) {
      poly = [
        { m: [ma.x, ma.y, ma.z], l: [la.x, la.y, la.z] },
        { m: [mb.x, mb.y, mb.z], l: [lb.x, lb.y, lb.z] },
        { m: [mc.x, mc.y, mc.z], l: [lc.x, lc.y, lc.z] },
      ]
    } else {
      poly = [
        { m: [ma.x, ma.y, ma.z], l: [la.x, la.y, la.z] },
        { m: [mb.x, mb.y, mb.z], l: [lb.x, lb.y, lb.z] },
        { m: [mc.x, mc.y, mc.z], l: [lc.x, lc.y, lc.z] },
      ]
      for (let p = 0; p < planes.length && poly.length >= 3; p++) {
        poly = clipPolygonPlane(poly, planes[p].normal, planes[p].offset, planes[p].keepGreater)
      }
    }
    if (poly.length < 3) continue
    const v0 = poly[0]
    for (let k = 1; k < poly.length - 1; k++) {
      const v1 = poly[k], v2 = poly[k + 1]
      e1.set(v1.m[0] - v0.m[0], v1.m[1] - v0.m[1], v1.m[2] - v0.m[2])
      e2.set(v2.m[0] - v0.m[0], v2.m[1] - v0.m[1], v2.m[2] - v0.m[2])
      const triArea = 0.5 * cross.crossVectors(e1, e2).length()
      if (triArea <= 1e-10) continue
      areaMm2 += triArea
      cx += ((v0.m[0] + v1.m[0] + v2.m[0]) / 3) * triArea
      cy += ((v0.m[1] + v1.m[1] + v2.m[1]) / 3) * triArea
      cz += ((v0.m[2] + v1.m[2] + v2.m[2]) / 3) * triArea
      for (const v of [v0, v1, v2]) {
        if (v.m[0] < minX) minX = v.m[0]
        if (v.m[1] < minY) minY = v.m[1]
        if (v.m[2] < minZ) minZ = v.m[2]
        if (v.m[0] > maxX) maxX = v.m[0]
        if (v.m[1] > maxY) maxY = v.m[1]
        if (v.m[2] > maxZ) maxZ = v.m[2]
      }
      // Node-local keeps original mesh winding; model-local flips on negative determinant.
      nodeVerts.push(...v0.l, ...v1.l, ...v2.l)
      if (flip) modelVerts.push(...v0.m, ...v2.m, ...v1.m)
      else modelVerts.push(...v0.m, ...v1.m, ...v2.m)
    }
  }
  if (!modelVerts.length) return null
  const centerMm = areaMm2 > 1e-12
    ? [round(cx / areaMm2), round(cy / areaMm2), round(cz / areaMm2)]
    : [round((minX + maxX) / 2), round((minY + maxY) / 2), round((minZ + maxZ) / 2)]
  return {
    nodeLocalPositions: new Float32Array(nodeVerts),
    modelLocalPositions: new Float32Array(modelVerts),
    boundsMm: [round(minX), round(minY), round(minZ), round(maxX), round(maxY), round(maxZ)],
    centerMm,
    areaMm2: round(areaMm2, 3),
  }
}

function clipFacetCell(facet, cellKey, uMin, uMax, vMin, vMax) {
  const cached = facet.clipCache.get(cellKey)
  if (cached !== undefined) return cached
  const planes = [
    { normal: facet.uAxis, offset: uMin, keepGreater: true },
    { normal: facet.uAxis, offset: uMax, keepGreater: false },
    { normal: facet.vAxis, offset: vMin, keepGreater: true },
    { normal: facet.vAxis, offset: vMax, keepGreater: false },
  ]
  const clipped = clipTrianglesByPlanes(facet.node, facet.faces, facet.modelLocal, planes)
  if (facet.clipCache.size > 64) facet.clipCache.clear()
  facet.clipCache.set(cellKey, clipped)
  return clipped
}

function facetLabel(facet, cameraAxes) {
  const n = facet.normal
  if (facet.brepFace?.kind === 'cylinder') return 'curved surface'
  if (facet.brepFace?.kind === 'sphere' || facet.brepFace?.kind === 'torus' || facet.brepFace?.kind === 'cone') return 'curved surface'
  if (n.z > 0.72) return 'top face'
  if (n.z < -0.72) return 'bottom face'
  if (n.z > 0.35) return 'upper slope'
  if (n.z < -0.35) return 'lower slope'
  if (cameraAxes?.toCamera && cameraAxes?.right) {
    const facing = n.dot(cameraAxes.toCamera)
    const rightDot = n.dot(cameraAxes.right)
    if (facing > 0.5) return 'front face'
    if (facing < -0.5) return 'back face'
    if (rightDot > 0.45) return 'right side'
    if (rightDot < -0.45) return 'left side'
  }
  return 'side face'
}

function stepWords(facet, step, cameraAxes) {
  // Determine which canonical axis maps to viewer-right and viewer-up for intuitive labels.
  let uRightSign = 1
  let vUpSign = 1
  let swapped = false
  if (facet.horizontal && cameraAxes?.right && cameraAxes?.up) {
    const ru = facet.uAxis.dot(cameraAxes.right), rv = facet.vAxis.dot(cameraAxes.right)
    const uu = facet.uAxis.dot(cameraAxes.up), uv = facet.vAxis.dot(cameraAxes.up)
    if (Math.abs(ru) >= Math.abs(rv)) {
      uRightSign = ru >= 0 ? 1 : -1
      vUpSign = uv >= 0 ? 1 : -1
    } else {
      swapped = true
      uRightSign = rv >= 0 ? 1 : -1
      vUpSign = uu >= 0 ? 1 : -1
    }
  }
  const uChoice = step === 'u0' || step === '00' || step === '01' ? -1
    : step === 'u1' || step === '10' || step === '11' ? 1 : 0
  const vChoice = step === 'v0' || step === '00' || step === '10' ? -1
    : step === 'v1' || step === '01' || step === '11' ? 1 : 0
  const horiz = swapped ? vChoice * uRightSign : uChoice * uRightSign
  const vert = swapped ? uChoice * vUpSign : vChoice * vUpSign
  const parts = []
  if (vert > 0) parts.push('upper')
  else if (vert < 0) parts.push('lower')
  if (horiz < 0) parts.push('left')
  else if (horiz > 0) parts.push('right')
  return parts.join('-') || 'section'
}

function worldScaleAlong(axis, modelToWorld) {
  const e = modelToWorld.elements
  const wx = e[0] * axis.x + e[4] * axis.y + e[8] * axis.z
  const wy = e[1] * axis.x + e[5] * axis.y + e[9] * axis.z
  const wz = e[2] * axis.x + e[6] * axis.y + e[10] * axis.z
  return Math.hypot(wx, wy, wz)
}

function worldBreadth(localSize, matrixWorld) {
  const e = matrixWorld.elements
  const width = localSize.x * Math.hypot(e[0], e[1], e[2])
  const height = localSize.y * Math.hypot(e[4], e[5], e[6])
  const depth = localSize.z * Math.hypot(e[8], e[9], e[10])
  return Math.max(Math.min(width, height), Math.min(width, depth), Math.min(height, depth))
}

/**
 * Create a cached sub-region resolver bound to one loaded model and its named region index.
 * @param {THREE.Object3D | null} placement Viewer placement group (or null in headless workers).
 * @param {WeakMap<THREE.BufferGeometry, object>} surfaceIndexes Shared surface index cache.
 * @returns {object} Zoom-based refinement and agent sub-region selector resolution.
 */
export function createSubRegionResolver(placement, surfaceIndexes) {
  const partCache = new WeakMap()

  function getFacets(entry, node) {
    let byNode = partCache.get(entry)
    if (!byNode) { byNode = new WeakMap(); partCache.set(entry, byNode) }
    let data = byNode.get(node)
    if (!data) {
      data = buildPartFacets(node, placement, entry.selectors.get(node), surfaceIndexes)
      byNode.set(node, data)
    }
    return data
  }

  function totalFacetCount(entry) {
    let total = 0
    for (const [node] of entry.selectors) {
      total += getFacets(entry, node)?.facets.size ?? 0
    }
    return total
  }

  /**
   * Refine a leaf named surface region into its hovered facet and recursive sub-cells as zoom increases.
   * @param {object} entry Leaf named region entry.
   * @param {THREE.Mesh} savedNode Saved mesh under the cursor.
   * @param {number} faceIndex Triangle index under the cursor.
   * @param {THREE.Vector3} hitModelLocal Hit point in model-local mm.
   * @param {THREE.Matrix4} objectMatrixWorld Displayed mesh world matrix.
   * @param {THREE.Matrix4} placementMatrixWorld Placement group world matrix (model-local to world).
   * @param {number} worldUnitsPerPixel World units per CSS pixel at hit depth.
   * @param {number} parentBreadth World breadth already used to reveal `entry`.
   * @param {{ right?: THREE.Vector3, up?: THREE.Vector3, toCamera?: THREE.Vector3 } | null} cameraAxes Model-local camera axes for intuitive labels.
   * @returns {object | null} Refined sub-region payload, or null when the leaf region should stay whole.
   */
  function refine(entry, savedNode, faceIndex, hitModelLocal, objectMatrixWorld, placementMatrixWorld, worldUnitsPerPixel, parentBreadth, cameraAxes) {
    if (!entry?.selectors || entry.children.length > 0 || !savedNode) return null
    const data = getFacets(entry, savedNode)
    if (!data) return null
    const facetKey = data.faceToKey[faceIndex]
    if (!facetKey) return null
    const facet = data.facets.get(facetKey)
    if (!facet) return null

    const multiFacet = totalFacetCount(entry) > 1
    const facetWorldBreadth = worldBreadth(facet.localSize, objectMatrixWorld)
    const revealFacetBreadth = Math.min(facetWorldBreadth, parentBreadth / MIN_NESTED_ZOOM_RATIO)
    const facetMinWorld = MIN_FACET_PIXELS * worldUnitsPerPixel
    const showFacet = multiFacet && revealFacetBreadth >= facetMinWorld

    const uScale = worldScaleAlong(facet.uAxis, placementMatrixWorld)
    const vScale = worldScaleAlong(facet.vAxis, placementMatrixWorld)
    let uMin = facet.uMin, uMax = facet.uMax, vMin = facet.vMin, vMax = facet.vMax
    const hitU = hitModelLocal.dot(facet.uAxis)
    const hitV = hitModelLocal.dot(facet.vAxis)
    const steps = []

    // Subdivide recursively whenever a child cell remains larger than MIN_SUBCELL_PIXELS and MIN_CELL_MM.
    // On multi-facet leaves, keep a zoom interval for the whole facet before splitting it into sub-cells.
    const canSubdivide = !multiFacet || (showFacet && revealFacetBreadth >= facetMinWorld * MIN_NESTED_ZOOM_RATIO)
    const minSubWorld = MIN_SUBCELL_PIXELS * worldUnitsPerPixel
    for (let depth = 0; canSubdivide && depth < MAX_SUBDIVISION_DEPTH; depth++) {
      const uSpan = uMax - uMin
      const vSpan = vMax - vMin
      const uScreenHalf = (uSpan * 0.5) * uScale
      const vScreenHalf = (vSpan * 0.5) * vScale
      let splitU = uSpan * 0.5 >= MIN_CELL_MM && uScreenHalf >= minSubWorld
      let splitV = vSpan * 0.5 >= MIN_CELL_MM && vScreenHalf >= minSubWorld
      if (splitU && splitV) {
        if (uSpan > vSpan * AXIS_ASPECT_LIMIT) splitV = false
        else if (vSpan > uSpan * AXIS_ASPECT_LIMIT) splitU = false
      }
      if (!splitU && !splitV) break
      let uHi = false, vHi = false
      if (splitU) {
        const mid = (uMin + uMax) * 0.5
        if (hitU >= mid) { uMin = mid; uHi = true }
        else uMax = mid
      }
      if (splitV) {
        const mid = (vMin + vMax) * 0.5
        if (hitV >= mid) { vMin = mid; vHi = true }
        else vMax = mid
      }
      if (splitU && splitV) steps.push(`${uHi ? '1' : '0'}${vHi ? '1' : '0'}`)
      else if (splitU) steps.push(uHi ? 'u1' : 'u0')
      else steps.push(vHi ? 'v1' : 'v0')
    }

    if (!showFacet && steps.length === 0) return null

    const cellKey = steps.length ? steps.join('/') : 'whole'
    const clipped = steps.length
      ? clipFacetCell(facet, cellKey, uMin, uMax, vMin, vMax)
      : clipFacetCell(facet, 'whole', facet.uMin - 1, facet.uMax + 1, facet.vMin - 1, facet.vMax + 1)
    if (!clipped) return null

    const fLabel = facetLabel(facet, cameraAxes)
    const stepLabels = steps.map(step => stepWords(facet, step, cameraAxes))
    let suffix
    if (!stepLabels.length) {
      suffix = fLabel
    } else if (stepLabels.length === 1) {
      suffix = multiFacet ? `${fLabel} · ${stepLabels[0]}` : stepLabels[0]
    } else if (stepLabels.every(label => label === stepLabels[0])) {
      suffix = multiFacet
        ? `${fLabel} · ${stepLabels[0]} (×${stepLabels.length})`
        : `${stepLabels[0]} (×${stepLabels.length})`
    } else {
      const tail = stepLabels.slice(-2).join(' › ')
      suffix = multiFacet ? `${fLabel} · ${tail}` : tail
    }
    const label = `${entry.region.name} · ${suffix}`
    const localAddress = steps.length ? `${facet.key}/${steps.join('/')}` : facet.key
    const address = `${entry.region.id}/${localAddress}`

    return {
      key: `${entry.region.id}:${facet.partPath?.join('/') ?? ''}:${localAddress}`,
      address,
      localAddress,
      label,
      level: steps.length ? 'subcell' : 'facet',
      depth: steps.length,
      partPath: facet.partPath ?? [],
      node: savedNode,
      surfaceId: facet.surfaceId,
      brepFace: facet.brepFace ? {
        id: facet.brepFace.id,
        kind: facet.brepFace.kind,
        areaMm2: facet.brepFace.areaMm2,
        centerMm: [...facet.brepFace.centerMm],
        normal: [...facet.brepFace.normal],
        ...(facet.brepFace.radiusMm !== undefined ? { radiusMm: facet.brepFace.radiusMm } : {}),
      } : undefined,
      normal: [round(facet.normal.x, 5), round(facet.normal.y, 5), round(facet.normal.z, 5)],
      uAxis: [round(facet.uAxis.x, 5), round(facet.uAxis.y, 5), round(facet.uAxis.z, 5)],
      vAxis: [round(facet.vAxis.x, 5), round(facet.vAxis.y, 5), round(facet.vAxis.z, 5)],
      boundsMm: clipped.boundsMm,
      centerMm: clipped.centerMm,
      sizeMm: [round(uMax - uMin, 3), round(vMax - vMin, 3)],
      areaMm2: clipped.areaMm2,
      nodeLocalPositions: clipped.nodeLocalPositions,
      modelLocalPositions: clipped.modelLocalPositions,
      parentEntry: entry,
    }
  }

  /**
   * Resolve an agent-supplied `subRegion` selector on a saved surface region for instant highlighting.
   * Accepts either a canonical address (`b14`, `b14/01/01`, `s12/u0`, optionally prefixed with `<regionId>/`)
   * or directional shorthand (`upper-left`, `top`, `front-right`, `center`, etc.).
   * @param {object} entry Resolved named region entry.
   * @param {string} spec Sub-region address or directional shorthand.
   * @param {{ right?: THREE.Vector3, up?: THREE.Vector3, toCamera?: THREE.Vector3 } | null} [cameraAxes] Optional camera axes for view-aligned left/right/front/back shorthand.
   * @returns {{ region: object, label: string, parts: { node: THREE.Mesh, nodeLocalPositions: Float32Array }[], boundsMm: number[], centerMm: number[] } | null} Resolved clipped geometry or null.
   */
  function resolveSpec(entry, spec, cameraAxes = null) {
    if (!entry?.selectors || typeof spec !== 'string') return null
    let trimmed = spec.trim().toLowerCase()
    if (!trimmed) return null
    if (trimmed.startsWith(`${entry.region.id}/`)) trimmed = trimmed.slice(entry.region.id.length + 1)

    // Form A: Canonical facet / subcell address (`b14`, `b14/01/11`, `s3/u0`)
    const segments = trimmed.split('/').filter(Boolean)
    if (segments.length >= 1 && segments.length <= MAX_SUBDIVISION_DEPTH + 1
      && /^[bs]\d+$/u.test(segments[0])
      && segments.slice(1).every(step => SUBCELL_STEPS.has(step))) {
      const facetKey = segments[0]
      let facet = null
      for (const [node] of entry.selectors) {
        const candidate = getFacets(entry, node)?.facets.get(facetKey)
        if (candidate) { facet = candidate; break }
      }
      if (!facet) return null
      let uMin = facet.uMin, uMax = facet.uMax, vMin = facet.vMin, vMax = facet.vMax
      const steps = segments.slice(1)
      for (const step of steps) {
        if (step === '00' || step === '01' || step === 'u0') uMax = (uMin + uMax) * 0.5
        if (step === '10' || step === '11' || step === 'u1') uMin = (uMin + uMax) * 0.5
        if (step === '00' || step === '10' || step === 'v0') vMax = (vMin + vMax) * 0.5
        if (step === '01' || step === '11' || step === 'v1') vMin = (vMin + vMax) * 0.5
      }
      const clipped = steps.length
        ? clipFacetCell(facet, steps.join('/'), uMin, uMax, vMin, vMax)
        : clipFacetCell(facet, 'whole', facet.uMin - 1, facet.uMax + 1, facet.vMin - 1, facet.vMax + 1)
      if (!clipped) return null
      const fLabel = facetLabel(facet, cameraAxes)
      const stepLabels = steps.map(step => stepWords(facet, step, cameraAxes))
      const suffix = stepLabels.length ? `${fLabel} · ${stepLabels.slice(-2).join(' › ')}` : fLabel
      return {
        region: entry.region,
        label: `${entry.region.name} · ${suffix}`,
        parts: [{ node: facet.node, nodeLocalPositions: clipped.nodeLocalPositions }],
        boundsMm: clipped.boundsMm,
        centerMm: clipped.centerMm,
      }
    }

    // Form B: Directional shorthand (`upper-left`, `front-top`, `left`, `center`, etc.)
    const tokens = trimmed.split(/[\s_-]+/u).filter(Boolean)
    if (!tokens.length || tokens.length > 4 || tokens.some(token => !DIRECTION_TOKENS.has(token))) return null

    // Measure full named region model-local bounding box across its constituent meshes.
    const box = new THREE.Box3()
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3()
    const partFaceLists = []
    for (const [node, mask] of entry.selectors) {
      const modelLocal = modelLocalPartMatrix(node, placement)
      if (!modelLocal) continue
      const faces = []
      for (let f = 0; f < mask.length; f++) {
        if (!mask[f]) continue
        faces.push(f)
        readFaceCorners(node.geometry, f, a, b, c)
        box.expandByPoint(a.applyMatrix4(modelLocal))
        box.expandByPoint(b.applyMatrix4(modelLocal))
        box.expandByPoint(c.applyMatrix4(modelLocal))
      }
      if (faces.length) partFaceLists.push({ node, modelLocal, faces })
    }
    if (box.isEmpty() || !partFaceLists.length) return null

    // Snap horizontal camera right/front onto model X/Y axes so cuts align crisply with the model.
    let rightAxis = new THREE.Vector3(0, 1, 0)
    let frontAxis = new THREE.Vector3(1, 0, 0)
    if (cameraAxes?.right) {
      const rx = cameraAxes.right.x, ry = cameraAxes.right.y
      if (Math.hypot(rx, ry) > 1e-4) {
        if (Math.abs(rx) >= Math.abs(ry)) rightAxis.set(Math.sign(rx), 0, 0)
        else rightAxis.set(0, Math.sign(ry), 0)
      }
    }
    if (cameraAxes?.toCamera) {
      const fx = cameraAxes.toCamera.x, fy = cameraAxes.toCamera.y
      // Keep frontAxis orthogonal to rightAxis in the horizontal plane.
      if (rightAxis.x !== 0) frontAxis.set(0, Math.abs(fy) > 1e-4 ? Math.sign(fy) : 1, 0)
      else frontAxis.set(Math.abs(fx) > 1e-4 ? Math.sign(fx) : 1, 0, 0)
    }
    const upAxis = new THREE.Vector3(0, 0, 1)

    const rangeAlong = axis => {
      const corners = [
        [box.min.x, box.min.y, box.min.z], [box.max.x, box.min.y, box.min.z],
        [box.min.x, box.max.y, box.min.z], [box.max.x, box.max.y, box.min.z],
        [box.min.x, box.min.y, box.max.z], [box.max.x, box.min.y, box.max.z],
        [box.min.x, box.max.y, box.max.z], [box.max.x, box.max.y, box.max.z],
      ]
      let lo = Infinity, hi = -Infinity
      for (const [x, y, z] of corners) {
        const d = x * axis.x + y * axis.y + z * axis.z
        if (d < lo) lo = d
        if (d > hi) hi = d
      }
      return [lo, hi]
    }

    const planes = []
    const [zLo, zHi] = rangeAlong(upAxis)
    const [rLo, rHi] = rangeAlong(rightAxis)
    const [fLo, fHi] = rangeAlong(frontAxis)
    const flatHorizontal = (zHi - zLo) < Math.max(rHi - rLo, fHi - fLo) * 0.05
    const zMid = (zLo + zHi) * 0.5, rMid = (rLo + rHi) * 0.5, fMid = (fLo + fHi) * 0.5

    for (const token of tokens) {
      if (token === 'upper' || token === 'top') {
        if (flatHorizontal && token === 'upper') planes.push({ normal: frontAxis, offset: fMid, keepGreater: false })
        else if (!flatHorizontal) planes.push({ normal: upAxis, offset: zMid, keepGreater: true })
      } else if (token === 'lower' || token === 'bottom') {
        if (flatHorizontal && token === 'lower') planes.push({ normal: frontAxis, offset: fMid, keepGreater: true })
        else if (!flatHorizontal) planes.push({ normal: upAxis, offset: zMid, keepGreater: false })
      } else if (token === 'right') planes.push({ normal: rightAxis, offset: rMid, keepGreater: true })
      else if (token === 'left') planes.push({ normal: rightAxis, offset: rMid, keepGreater: false })
      else if (token === 'front') planes.push({ normal: frontAxis, offset: fMid, keepGreater: true })
      else if (token === 'back' || token === 'rear') planes.push({ normal: frontAxis, offset: fMid, keepGreater: false })
      else if (token === 'center' || token === 'middle') {
        planes.push({ normal: rightAxis, offset: rLo + (rHi - rLo) * 0.25, keepGreater: true })
        planes.push({ normal: rightAxis, offset: rLo + (rHi - rLo) * 0.75, keepGreater: false })
        if (flatHorizontal) {
          planes.push({ normal: frontAxis, offset: fLo + (fHi - fLo) * 0.25, keepGreater: true })
          planes.push({ normal: frontAxis, offset: fLo + (fHi - fLo) * 0.75, keepGreater: false })
        } else {
          planes.push({ normal: upAxis, offset: zLo + (zHi - zLo) * 0.25, keepGreater: true })
          planes.push({ normal: upAxis, offset: zLo + (zHi - zLo) * 0.75, keepGreater: false })
        }
      }
    }

    const parts = []
    let minX = Infinity, minY = Infinity, minZ = Infinity
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
    let totalArea = 0, cx = 0, cy = 0, cz = 0
    for (const { node, modelLocal, faces } of partFaceLists) {
      const clipped = clipTrianglesByPlanes(node, faces, modelLocal, planes)
      if (!clipped) continue
      parts.push({ node, nodeLocalPositions: clipped.nodeLocalPositions })
      minX = Math.min(minX, clipped.boundsMm[0]); minY = Math.min(minY, clipped.boundsMm[1]); minZ = Math.min(minZ, clipped.boundsMm[2])
      maxX = Math.max(maxX, clipped.boundsMm[3]); maxY = Math.max(maxY, clipped.boundsMm[4]); maxZ = Math.max(maxZ, clipped.boundsMm[5])
      totalArea += clipped.areaMm2
      cx += clipped.centerMm[0] * clipped.areaMm2
      cy += clipped.centerMm[1] * clipped.areaMm2
      cz += clipped.centerMm[2] * clipped.areaMm2
    }
    if (!parts.length) return null
    const centerMm = totalArea > 1e-12
      ? [round(cx / totalArea), round(cy / totalArea), round(cz / totalArea)]
      : [round((minX + maxX) / 2), round((minY + maxY) / 2), round((minZ + maxZ) / 2)]
    return {
      region: entry.region,
      label: `${entry.region.name} · ${tokens.join('-')}`,
      parts,
      boundsMm: [round(minX), round(minY), round(minZ), round(maxX), round(maxY), round(maxZ)],
      centerMm,
    }
  }

  return { refine, resolveSpec }
}

/**
 * Validate an agent-supplied `subRegion` selector string at the tool boundary.
 * @param {unknown} value Candidate sub-region selector.
 * @returns {string} Normalized selector string.
 */
export function normalizeSubRegionSpec(value) {
  if (typeof value !== 'string') throw new Error('Supply a subRegion string such as "upper-left" or "b14/01"')
  const trimmed = value.trim().toLowerCase()
  if (!trimmed || trimmed.length > 128) throw new Error('Supply a subRegion selector between 1 and 128 characters')
  const segments = trimmed.split('/')
  // Canonical address: optional `<regionId>/`, then `<b|s><int>`, then 0..MAX_SUBDIVISION_DEPTH cell steps.
  const first = segments[0]
  const offset = /^[a-z0-9][a-z0-9-]{0,47}$/u.test(first) && segments.length >= 2 && /^[bs]\d+$/u.test(segments[1]) ? 1 : 0
  const body = segments.slice(offset)
  if (body.length >= 1 && body.length <= MAX_SUBDIVISION_DEPTH + 1
    && /^[bs]\d+$/u.test(body[0])
    && body.slice(1).every(step => SUBCELL_STEPS.has(step))) {
    return trimmed
  }
  const tokens = trimmed.split(/[\s_-]+/u).filter(Boolean)
  if (tokens.length >= 1 && tokens.length <= 4 && tokens.every(token => DIRECTION_TOKENS.has(token))) {
    return tokens.join('-')
  }
  throw new Error('Use a subRegion address from viewer_cursor_snapshot (e.g. "b14/01") or directional words (e.g. "upper-left", "top", "front")')
}
