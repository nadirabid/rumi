/** Export the source faces selected by the viewport's cursor. */
import * as THREE from 'three'
import { encodeStlBase64, STL_LIMITS } from '../stl.js'
import { createSurfaceIndex } from './surfaces.js'

/** The Gaussian support is shared by the cursor shader and the geometry export. */
export const CURSOR_FALLOFF = Object.freeze({ threshold: 0.08, exponent: 1.5 })
const radiusSquaredFactor = -Math.log(CURSOR_FALLOFF.threshold) / CURSOR_FALLOFF.exponent

/**
 * Compose saved part coordinates in model-local millimetres without viewer placement.
 * @param {THREE.Object3D} node Part in the saved hierarchy.
 * @param {THREE.Object3D} placement Viewer placement group.
 * @returns {THREE.Matrix4|null} Saved transform or null for another scene.
 */
export function modelLocalPartMatrix(node, placement) {
  const ancestors = []
  for (; node !== placement; node = node.parent) {
    if (!node) return null
    if (node.matrixAutoUpdate) node.updateMatrix()
    ancestors.push(node.matrix)
  }
  const matrix = new THREE.Matrix4()
  for (const local of ancestors.reverse()) matrix.multiply(local)
  return matrix
}

/**
 * Name a part using the saved USD hierarchy visible to the agent.
 * @param {THREE.Object3D} node Part in the saved hierarchy.
 * @param {THREE.Object3D} placement Viewer placement group.
 * @returns {string[]|null} Part path excluding display coordinate frames.
 */
export function modelPartPath(node, placement) {
  const path = []
  for (; node !== placement; node = node.parent) {
    if (!node) return null
    if (!node.userData.rumiCoordinateFrame) path.unshift(node.name || `child[${node.parent ? node.parent.children.indexOf(node) : 0}]`)
  }
  return path
}

/**
 * Copy original triangles of a named surface region in model-local millimetres across all constituent parts.
 * @param {object} entry Resolved named region entry from the named region index.
 * @param {THREE.Object3D} placement Viewer placement group to exclude from the export.
 * @returns {{meshStl: string} | {meshUnavailable: string}} Base64 binary STL or an unavailable reason.
 */
function namedRegionPositions(entry, placement, subRegion = null) {
  if (subRegion?.modelLocalPositions) {
    const count = subRegion.modelLocalPositions.length / 9
    if (count === 0) return { meshUnavailable: 'empty_selection' }
    if (count > STL_LIMITS.maxTriangles) return { meshUnavailable: 'geometry_unavailable' }
    return { positions: subRegion.modelLocalPositions }
  }
  if (!entry?.selectors) return { meshUnavailable: 'empty_selection' }
  let total = 0
  const parts = []
  for (const [node, faces] of entry.selectors) {
    const positions = node.geometry.getAttribute('position')
    const index = node.geometry.index
    const count = (index?.count ?? positions.count) / 3
    if (faces.length !== count) return { meshUnavailable: 'geometry_unavailable' }
    const modelLocal = modelLocalPartMatrix(node, placement)
    if (!modelLocal) return { meshUnavailable: 'geometry_unavailable' }
    let selected = 0
    for (let face = 0; face < count; face++) if (faces[face]) selected++
    total += selected
    if (total > STL_LIMITS.maxTriangles) return { meshUnavailable: 'geometry_unavailable' }
    parts.push({ positions, index, faces, modelLocal })
  }
  if (total === 0) return { meshUnavailable: 'empty_selection' }
  const output = new Float32Array(total * 9)
  const point = new THREE.Vector3()
  let length = 0
  for (const { positions, index, faces, modelLocal } of parts) {
    const winding = modelLocal.determinant() < 0 ? [0, 2, 1] : [0, 1, 2]
    const positionIndex = offset => index ? index.getX(offset) : offset
    for (let face = 0; face < faces.length; face++) {
      if (!faces[face]) continue
      for (const corner of winding) {
        point.fromBufferAttribute(positions, positionIndex(face * 3 + corner)).applyMatrix4(modelLocal).toArray(output, length)
        length += 3
      }
    }
  }
  return { positions: output }
}

/**
 * Copy original triangles of a named surface region (or clipped sub-region) in model-local millimetres.
 * @param {object} entry Resolved named region entry from the named region index.
 * @param {THREE.Object3D} placement Viewer placement group to exclude from the export.
 * @param {object | null} [subRegion] Optional clipped sub-region within `entry`.
 * @returns {{meshStl: string} | {meshUnavailable: string}} Base64 binary STL or an unavailable reason.
 */
export function namedRegionMeshSnapshot(entry, placement, subRegion = null) {
  const result = namedRegionPositions(entry, placement, subRegion)
  return result.positions ? { meshStl: encodeStlBase64(result.positions) } : result
}

function cursorPositions(hit, savedNode, placement, mode) {
  if (mode === 'named') return namedRegionPositions(hit.named, placement, hit.subRegion)
  const geometry = hit.object.geometry
  const positions = geometry.getAttribute('position')
  const index = geometry.index
  const count = (index?.count ?? positions.count) / 3
  if (count > STL_LIMITS.maxTriangles) return { meshUnavailable: 'geometry_unavailable' }
  const spatial = geometry.userData.rumiSurfaceIndex ?? createSurfaceIndex(geometry)
  if (spatial.surface(hit.faceIndex) !== hit.surfaceId) return { meshUnavailable: 'geometry_unavailable' }

  hit.object.updateWorldMatrix(true, false)
  // Compose from the saved hierarchy without rounding through the viewer's placement.
  const modelLocal = modelLocalPartMatrix(savedNode, placement)
  if (!modelLocal) return { meshUnavailable: 'geometry_unavailable' }
  const winding = modelLocal.determinant() < 0 ? [0, 2, 1] : [0, 1, 2]
  const worldTriangle = new THREE.Triangle(), closest = new THREE.Vector3()
  const corners = [worldTriangle.a, worldTriangle.b, worldTriangle.c]
  const boundary = new THREE.Line3()
  const limit = radiusSquaredFactor * hit.radius ** 2
  const world = hit.object.matrixWorld
  const point = new THREE.Vector3()
  const positionIndex = offset => index ? index.getX(offset) : offset
  const output = new Float32Array(count * 9)
  let length = 0
  for (let face = 0; face < count; face++) {
    if (mode !== 'part' && spatial.surface(face) !== hit.surfaceId) continue
    if (mode === 'patch' || mode === 'edge') {
      corners.forEach((corner, i) => corner.fromBufferAttribute(positions, positionIndex(face * 3 + i)).applyMatrix4(world))
      if (mode === 'patch') {
        worldTriangle.closestPointToPoint(hit.point, closest)
        if (closest.distanceToSquared(hit.point) >= limit) continue
      } else {
        const nearBoundary = corners.some((_, i) => {
          if (!spatial.boundary[face * 9 + i]) return false
          boundary.set(corners[(i + 1) % 3], corners[(i + 2) % 3]).closestPointToPoint(hit.point, true, closest)
          return closest.distanceToSquared(hit.point) < limit
        })
        if (!nearBoundary) continue
      }
    }
    for (const corner of winding) {
      point.fromBufferAttribute(positions, positionIndex(face * 3 + corner)).applyMatrix4(modelLocal).toArray(output, length)
      length += 3
    }
  }
  if (length === 0) return { meshUnavailable: 'empty_selection' }
  return { positions: output.subarray(0, length) }
}

/**
 * Copy original triangles in model-local millimetres, including transforms inside the model.
 * Patch mode selects faces intersecting the cursor's falloff on the selected surface.
 * Edge mode selects incident faces whose boundary edge intersects that falloff.
 * Named mode exports every triangle belonging to the resolved named surface region or clipped sub-region.
 * @param {object} hit Visible mesh, face and point from cursor picking.
 * @param {THREE.Mesh} savedNode Corresponding saved mesh, including when posing the assembly.
 * @param {THREE.Object3D} placement Viewer placement group to exclude from the export.
 * @param {'surface' | 'part' | 'patch' | 'edge' | 'named'} mode Capture scope.
 * @returns {{meshStl: string} | {meshUnavailable: string}} Base64 binary STL or an unavailable reason.
 */
export function cursorMeshSnapshot(hit, savedNode, placement, mode) {
  const result = cursorPositions(hit, savedNode, placement, mode)
  return result.positions ? { meshStl: encodeStlBase64(result.positions) } : result
}

/**
 * Merge triangle exports across multiple pinned cursor hits in model-local millimetres.
 * @param {{ hit: object, savedNode: THREE.Mesh | null, mode: string }[]} entries Pinned selections to merge.
 * @param {THREE.Object3D} placement Viewer placement group to exclude from the export.
 * @returns {{meshStl: string} | {meshUnavailable: string}} Combined base64 binary STL or an unavailable reason.
 */
export function combinedCursorMeshSnapshot(entries, placement) {
  const chunks = []
  let totalFloats = 0
  for (const { hit, savedNode, mode } of entries) {
    if (!hit?.object || !savedNode) continue
    const part = cursorPositions(hit, savedNode, placement, mode)
    if (!part.positions) continue
    totalFloats += part.positions.length
    if (totalFloats / 9 > STL_LIMITS.maxTriangles) return { meshUnavailable: 'geometry_unavailable' }
    chunks.push(part.positions)
  }
  if (!chunks.length) return { meshUnavailable: 'empty_selection' }
  if (chunks.length === 1) return { meshStl: encodeStlBase64(chunks[0]) }
  const merged = new Float32Array(totalFloats)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length }
  return { meshStl: encodeStlBase64(merged) }
}
