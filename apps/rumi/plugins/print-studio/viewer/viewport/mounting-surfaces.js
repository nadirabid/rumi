/**
 * Extract rigid planar B-Rep mounting surfaces (with exact model-local corners,
 * orthonormal tangent frames, region ownership, and facing direction) from a loaded USD.
 */
import * as THREE from 'three'

const MAX_SURFACES = 24
const MIN_AREA_MM2 = 120
const MIN_WIDTH_MM = 8
const MIN_HEIGHT_MM = 6

const round1 = value => Math.round(value * 10) / 10
const round3 = value => Math.round(value * 1000) / 1000

function pointInTri2D(px, py, ax, ay, bx, by, cx, cy) {
  const v0x = cx - ax, v0y = cy - ay
  const v1x = bx - ax, v1y = by - ay
  const v2x = px - ax, v2y = py - ay
  const dot00 = v0x * v0x + v0y * v0y
  const dot01 = v0x * v1x + v0y * v1y
  const dot02 = v0x * v2x + v0y * v2y
  const dot11 = v1x * v1x + v1y * v1y
  const dot12 = v1x * v2x + v1y * v2y
  const denom = dot00 * dot11 - dot01 * dot01
  if (Math.abs(denom) < 1e-10) return false
  const inv = 1 / denom
  const u = (dot11 * dot02 - dot01 * dot12) * inv
  const v = (dot00 * dot12 - dot01 * dot02) * inv
  return u >= -1e-4 && v >= -1e-4 && u + v <= 1 + 1e-4
}

function closestPointOnTri2D(px, py, ax, ay, bx, by, cx, cy) {
  if (pointInTri2D(px, py, ax, ay, bx, by, cx, cy)) return [px, py, 0]
  const edges = [[ax, ay, bx, by], [bx, by, cx, cy], [cx, cy, ax, ay]]
  let bestX = ax, bestY = ay, bestD2 = Infinity
  for (const [x0, y0, x1, y1] of edges) {
    const dx = x1 - x0, dy = y1 - y0
    const len2 = dx * dx + dy * dy
    const t = len2 > 1e-10 ? Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / len2)) : 0
    const qx = x0 + dx * t, qy = y0 + dy * t
    const d2 = (px - qx) ** 2 + (py - qy) ** 2
    if (d2 < bestD2) { bestD2 = d2; bestX = qx; bestY = qy }
  }
  return [bestX, bestY, bestD2]
}

function snapToFace2D(tu, tv, tris2D) {
  let bestU = tu, bestV = tv, bestD2 = Infinity
  for (const [au, av, bu, bv, cu, cv] of tris2D) {
    const [qu, qv, d2] = closestPointOnTri2D(tu, tv, au, av, bu, bv, cu, cv)
    if (d2 < bestD2) {
      bestD2 = d2
      bestU = qu
      bestV = qv
      if (d2 === 0) break
    }
  }
  return [bestU, bestV]
}

/**
 * Infer the model's horizontal front axis from named regions (e.g. front vs back/rear).
 * @param {object[]} regions Summarized named regions.
 * @param {number[]} modelCenter Model bounding-box center.
 * @returns {{ vec: number[], label: string } | null} Front unit direction vector and axis label.
 */
export function inferFrontAxis(regions, modelCenter) {
  if (!Array.isArray(regions) || !regions.length) return null
  let fx = 0, fy = 0, count = 0
  for (const region of regions) {
    const name = `${region.id ?? ''} ${region.name ?? ''}`.toLowerCase()
    const dx = region.centerMm[0] - modelCenter[0]
    const dy = region.centerMm[1] - modelCenter[1]
    if (/\b(front|face|nose)\b/u.test(name) && !/\b(rear|back|tail)\b/u.test(name)) {
      fx += dx; fy += dy; count++
    } else if (/\b(rear|back|tail)\b/u.test(name) && !/\bfront\b/u.test(name)) {
      fx -= dx; fy -= dy; count++
    }
  }
  if (count === 0 || Math.hypot(fx, fy) < 2) return null
  if (Math.abs(fy) >= Math.abs(fx)) {
    return fy < 0 ? { vec: [0, -1, 0], label: '-y' } : { vec: [0, 1, 0], label: '+y' }
  }
  return fx < 0 ? { vec: [-1, 0, 0], label: '-x' } : { vec: [1, 0, 0], label: '+x' }
}

function classifyFacing(normal, frontVec) {
  if (normal[2] > 0.72) return 'top'
  if (normal[2] < -0.72) return 'bottom'
  if (frontVec) {
    const dotF = normal[0] * frontVec[0] + normal[1] * frontVec[1]
    if (dotF > 0.65) return 'front'
    if (dotF < -0.65) return 'back'
    // With Z up and front along frontVec, viewer-facing right (or +X when front is -Y) is cross(up, front) = (-front.y, front.x, 0).
    const rx = -frontVec[1], ry = frontVec[0]
    const dotR = normal[0] * rx + normal[1] * ry
    if (dotR > 0.65) return 'right'
    if (dotR < -0.65) return 'left'
  }
  if (normal[1] < -0.65) return 'front'
  if (normal[1] > 0.65) return 'back'
  if (normal[0] < -0.65) return 'left'
  if (normal[0] > 0.65) return 'right'
  return 'angled'
}

function regionOwnerForTriangles(node, triIndices, namedEntries) {
  if (!namedEntries?.length || !triIndices?.length) return null
  let best = null
  for (const entry of namedEntries) {
    const faces = entry.selectors?.get(node)
    if (!faces) continue
    let overlap = 0
    for (const tri of triIndices) {
      if (faces[tri]) overlap++
    }
    if (overlap === 0) continue
    const ratio = overlap / triIndices.length
    // Prefer specific child regions (deeper path) with strong triangle coverage.
    const depth = entry.path?.length ?? 1
    const score = ratio * 10 + depth * 2
    if (!best || score > best.score) {
      best = { id: entry.region.id, name: entry.region.name, score }
    }
  }
  return best ? { id: best.id, name: best.name } : null
}

/**
 * Extract the top rigid planar B-Rep mounting surfaces from a loaded USD design hierarchy.
 * @param {object} deps `root`, `placement`, `movingMeshNames`, `modelBounds`, `regions`, optional `namedEntries`.
 * @returns {{ frontAxis: string | null, surfaces: object[] }} Mounting surfaces in model-local mm (Z up).
 */
export function extractMountingSurfaces({
  root,
  placement,
  movingMeshNames = new Set(),
  modelBounds,
  regions = [],
  namedEntries = [],
}) {
  if (!root || !modelBounds?.min || !modelBounds?.max) return { frontAxis: null, surfaces: [] }
  placement.updateWorldMatrix(true, true)
  const invPlacement = placement.matrixWorld.clone().invert()
  const nodeToModel = new THREE.Matrix4()
  const mMin = modelBounds.min, mMax = modelBounds.max
  const mCenter = [(mMin[0] + mMax[0]) * 0.5, (mMin[1] + mMax[1]) * 0.5, (mMin[2] + mMax[2]) * 0.5]
  const front = inferFrontAxis(regions, mCenter)

  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3()
  const ab = new THREE.Vector3(), ac = new THREE.Vector3(), cross = new THREE.Vector3()
  const normalVec = new THREE.Vector3(), uAxis = new THREE.Vector3(), vAxis = new THREE.Vector3()
  const upZ = new THREE.Vector3(0, 0, 1), axisX = new THREE.Vector3(1, 0, 0)
  const rel = new THREE.Vector3(), cornerPt = new THREE.Vector3()
  const candidates = []

  root.traverse(node => {
    if (!node.isMesh) return
    if (movingMeshNames.has(node.name)) return
    const brep = node.userData?.rumiBrepFaces
    const pos = node.geometry?.getAttribute('position')
    if (!pos) return
    const index = node.geometry.index
    const triCount = (index ? index.count : pos.count) / 3
    if (triCount <= 0) return
    nodeToModel.multiplyMatrices(invPlacement, node.matrixWorld)

    // Group viewer triangles by planar B-Rep face id when available; otherwise cluster coplanar triangles.
    const planarBuckets = []
    if (brep?.faces?.length && brep.faceToBrep) {
      const planarById = new Map()
      for (const face of brep.faces) {
        if (face.kind === 'plane' && Number.isFinite(face.areaMm2) && face.areaMm2 >= MIN_AREA_MM2) {
          planarById.set(face.id, { faceId: face.id, areaMm2: face.areaMm2, tris: [] })
        }
      }
      const faceToBrep = brep.faceToBrep
      const limit = Math.min(triCount, faceToBrep.length)
      for (let tri = 0; tri < limit; tri++) {
        const bucket = planarById.get(faceToBrep[tri])
        if (bucket) bucket.tris.push(tri)
      }
      for (const bucket of planarById.values()) {
        if (bucket.tris.length) planarBuckets.push(bucket)
      }
    } else {
      // Fallback for meshes without B-Rep metadata (e.g. STL): cluster coplanar triangles by (normal, plane offset).
      const clusters = new Map()
      for (let tri = 0; tri < triCount; tri++) {
        const i0 = index ? index.getX(tri * 3) : tri * 3
        const i1 = index ? index.getX(tri * 3 + 1) : tri * 3 + 1
        const i2 = index ? index.getX(tri * 3 + 2) : tri * 3 + 2
        a.fromBufferAttribute(pos, i0).applyMatrix4(nodeToModel)
        b.fromBufferAttribute(pos, i1).applyMatrix4(nodeToModel)
        c.fromBufferAttribute(pos, i2).applyMatrix4(nodeToModel)
        ab.subVectors(b, a)
        ac.subVectors(c, a)
        cross.crossVectors(ab, ac)
        const area2 = cross.length()
        if (area2 < 1e-4) continue
        normalVec.copy(cross).multiplyScalar(1 / area2)
        const d = normalVec.dot(a)
        const key = `${Math.round(normalVec.x * 20)},${Math.round(normalVec.y * 20)},${Math.round(normalVec.z * 20)},${Math.round(d * 2)}`
        let cluster = clusters.get(key)
        if (!cluster) {
          cluster = { faceId: null, areaMm2: 0, tris: [] }
          clusters.set(key, cluster)
        }
        cluster.areaMm2 += area2 * 0.5
        cluster.tris.push(tri)
      }
      let syntheticId = 0
      for (const cluster of clusters.values()) {
        if (cluster.areaMm2 >= MIN_AREA_MM2 && cluster.tris.length) {
          planarBuckets.push({ ...cluster, syntheticId: syntheticId++ })
        }
      }
    }

    for (const bucket of planarBuckets) {
      const { faceId, areaMm2, tris, syntheticId } = bucket

      const normalSum = new THREE.Vector3()
      const box = new THREE.Box3()
      const tris3D = []
      for (const tri of tris) {
        const i0 = index ? index.getX(tri * 3) : tri * 3
        const i1 = index ? index.getX(tri * 3 + 1) : tri * 3 + 1
        const i2 = index ? index.getX(tri * 3 + 2) : tri * 3 + 2
        a.fromBufferAttribute(pos, i0).applyMatrix4(nodeToModel)
        b.fromBufferAttribute(pos, i1).applyMatrix4(nodeToModel)
        c.fromBufferAttribute(pos, i2).applyMatrix4(nodeToModel)
        box.expandByPoint(a).expandByPoint(b).expandByPoint(c)
        ab.subVectors(b, a)
        ac.subVectors(c, a)
        cross.crossVectors(ab, ac)
        normalSum.add(cross)
        tris3D.push([a.clone(), b.clone(), c.clone()])
      }
      if (box.isEmpty() || normalSum.lengthSq() < 1e-6) continue
      normalVec.copy(normalSum).normalize()

      const center = box.getCenter(new THREE.Vector3())
      // Skip ground-contact bottom faces resting at model min Z.
      if (normalVec.z < -0.92 && Math.abs(center.z - mMin[2]) < 2.5) continue

      if (Math.abs(normalVec.z) < 0.85) {
        uAxis.crossVectors(upZ, normalVec).normalize()
        vAxis.crossVectors(normalVec, uAxis).normalize()
      } else {
        uAxis.copy(axisX)
        vAxis.crossVectors(normalVec, uAxis).normalize()
        uAxis.crossVectors(vAxis, normalVec).normalize()
      }

      let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity
      const tris2D = []
      for (const [p0, p1, p2] of tris3D) {
        const coords = []
        for (const pt of [p0, p1, p2]) {
          rel.subVectors(pt, center)
          const u = rel.dot(uAxis), v = rel.dot(vAxis)
          if (u < uMin) uMin = u
          if (u > uMax) uMax = u
          if (v < vMin) vMin = v
          if (v > vMax) vMax = v
          coords.push(u, v)
        }
        tris2D.push(coords)
      }
      const widthMm = uMax - uMin
      const heightMm = vMax - vMin
      if (widthMm < MIN_WIDTH_MM || heightMm < MIN_HEIGHT_MM) continue

      const insetU = Math.min(3.5, widthMm * 0.12)
      const insetV = Math.min(3.5, heightMm * 0.12)
      // Order: [top-left, top-right, bottom-left, bottom-right] in the face's (u, v) frame.
      const rawCorners = [
        [uMin + insetU, vMax - insetV],
        [uMax - insetU, vMax - insetV],
        [uMin + insetU, vMin + insetV],
        [uMax - insetU, vMin + insetV],
      ]
      const cornersMm = rawCorners.map(([tu, tv]) => {
        const [su, sv] = snapToFace2D(tu, tv, tris2D)
        cornerPt.copy(center).addScaledVector(uAxis, su).addScaledVector(vAxis, sv)
        return [round1(cornerPt.x), round1(cornerPt.y), round1(cornerPt.z)]
      })

      const normalArr = [round3(normalVec.x), round3(normalVec.y), round3(normalVec.z)]
      const facing = classifyFacing(normalArr, front?.vec ?? null)
      const owner = regionOwnerForTriangles(node, tris, namedEntries)

      // Prefer exterior-facing walls/decks over inward-facing interior cavity walls (e.g. inside cockpit).
      const fromCenter = [center.x - mCenter[0], center.y - mCenter[1], center.z - mCenter[2]]
      const outwardDot = fromCenter[0] * normalArr[0] + fromCenter[1] * normalArr[1] + fromCenter[2] * normalArr[2]
      if (outwardDot < -10) continue
      const exteriorBoost = outwardDot >= -2 ? 1.25 : 0.85

      candidates.push({
        score: areaMm2 * exteriorBoost,
        surface: {
          id: faceId !== null ? `face:${node.name}:${faceId}` : `plane:${node.name}:${syntheticId}`,
          mesh: node.name,
          ...(faceId !== null ? { faceId } : {}),
          ...(owner ? { regionId: owner.id, regionName: owner.name } : {}),
          facing,
          areaMm2: Math.round(areaMm2),
          centerMm: [round1(center.x), round1(center.y), round1(center.z)],
          normal: normalArr,
          uAxis: [round3(uAxis.x), round3(uAxis.y), round3(uAxis.z)],
          vAxis: [round3(vAxis.x), round3(vAxis.y), round3(vAxis.z)],
          widthMm: round1(widthMm),
          heightMm: round1(heightMm),
          cornersMm,
        },
      })
    }
  })

  candidates.sort((x, y) => y.score - x.score)
  return {
    frontAxis: front?.label ?? null,
    surfaces: candidates.slice(0, MAX_SURFACES).map(item => item.surface),
  }
}
