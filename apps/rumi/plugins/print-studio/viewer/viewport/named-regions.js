/** The same saved model features drive hit testing and highlights. */
import * as THREE from 'three'
import { modelPartPath } from './cursor-geometry.js'
import { createSubRegionResolver } from './sub-regions.js'
import { createSurfaceIndex } from './surfaces.js'

const MIN_DETAIL_PIXELS = 36
const MIN_NESTED_ZOOM_RATIO = 1.25

function vector(point) { return new THREE.Vector3(...point) }

function compileSurface(location, parts, indexes) {
  const selectors = new Map()
  for (const part of location.parts) {
    const node = parts.get(JSON.stringify(part.partPath))
    if (!node) return null
    const geometry = node.geometry
    const count = (geometry.index?.count ?? geometry.getAttribute('position').count) / 3
    const faces = new Uint8Array(count)
    if (!part.surfaceIds && !part.faceRanges) faces.fill(1)
    for (const [start, end] of part.faceRanges ?? []) {
      if (end > count) return null
      faces.fill(1, start, end)
    }
    if (part.surfaceIds) {
      let index = geometry.userData.rumiSurfaceIndex ?? indexes.get(geometry)
      if (!index) { index = createSurfaceIndex(geometry); indexes.set(geometry, index) }
      const remaining = new Set(part.surfaceIds)
      const ids = new Set(part.surfaceIds)
      for (let face = 0; face < count; face++) {
        const id = index.surface(face)
        if (!ids.has(id)) continue
        remaining.delete(id)
        faces[face] = 1
      }
      if (remaining.size) return null
    }
    if (!faces.some(Boolean)) return null
    selectors.set(node, faces)
  }
  return selectors
}

function compileRegion(region, parts, indexes) {
  const { location } = region
  switch (location.kind) {
    case 'surface': {
      const selectors = compileSurface(location, parts, indexes)
      return selectors && { region, selectors, children: [] }
    }
    case 'curve': {
      const points = location.points.map(vector)
      if (location.closed) points.push(points[0])
      return { region, points }
    }
    case 'point': return { region, point: vector(location.point) }
    default: return null
  }
}

function detailExtents(entry, parent = null) {
  const extents = new Map()
  const bounds = new THREE.Box3()
  const point = new THREE.Vector3()
  for (const [node, faces] of entry.selectors) {
    const parentFaces = parent ? parent.selectors.get(node) : null
    if (parent && !parentFaces) return null
    const { index } = node.geometry
    const positions = node.geometry.getAttribute('position')
    bounds.makeEmpty()
    for (let face = 0; face < faces.length; face++) {
      if (!faces[face]) continue
      if (parentFaces && !parentFaces[face]) return null
      for (let corner = face * 3; corner < face * 3 + 3; corner++) {
        point.fromBufferAttribute(positions, index ? index.getX(corner) : corner)
        bounds.expandByPoint(point)
      }
    }
    extents.set(node, bounds.getSize(new THREE.Vector3()))
  }
  return extents
}

function extentBreadth(size, matrix) {
  const elements = matrix.elements
  const width = size.x * Math.hypot(elements[0], elements[1], elements[2])
  const height = size.y * Math.hypot(elements[4], elements[5], elements[6])
  const depth = size.z * Math.hypot(elements[8], elements[9], elements[10])
  // A long edge still needs enough width to become a separate target.
  return Math.max(Math.min(width, height), Math.min(width, depth), Math.min(height, depth))
}

function matchingDetail(entry, savedNode, face, matrix, minimumExtent, parentBreadth = Infinity) {
  for (const child of entry.children) {
    if (!child.selectors.get(savedNode)?.[face]) continue
    const breadth = extentBreadth(child.extents.get(savedNode), matrix)
    // Nested rings can span the same diameter. Keep a zoom interval for the parent.
    const revealBreadth = Math.min(breadth, parentBreadth / MIN_NESTED_ZOOM_RATIO)
    if (revealBreadth >= minimumExtent) return matchingDetail(child, savedNode, face, matrix, minimumExtent, revealBreadth)
  }
  return { entry, revealBreadth: parentBreadth }
}

/**
 * Resolve semantic geometry for the loaded USD. A child must select only its parent's triangles.
 * @param {THREE.Object3D} root Saved USD hierarchy.
 * @param {THREE.Object3D} placement Parent placement group.
 * @param {object[]} regions Ordered, validated feature definitions.
 * @returns {object} Look up geometry directly or pick the visible level of detail.
 */
export function createNamedRegionIndex(root, placement, regions) {
  const parts = new Map(), indexes = new WeakMap()
  root.traverse(node => {
    if (!node.isMesh) return
    const path = JSON.stringify(modelPartPath(node, placement))
    parts.set(path, parts.has(path) ? null : node)
  })
  const entries = regions.map(region => compileRegion(region, parts, indexes)).filter(Boolean)
  const compiled = new Map(entries.map(entry => [entry.region.id, entry]))
  const byId = new Map()
  function resolve(entry) {
    if (!entry) return null
    const { id, parentId } = entry.region
    if (byId.has(id)) return byId.get(id)
    byId.set(id, null)
    const parent = parentId ? resolve(compiled.get(parentId)) : null
    if (parentId) {
      const extents = parent && detailExtents(entry, parent)
      if (!extents) return null
      entry.extents = extents
    } else if (entry.selectors) {
      entry.extents = detailExtents(entry)
    }
    entry.path = [...(parent?.path ?? []), { id, name: entry.region.name }]
    byId.set(id, entry)
    return entry
  }
  const roots = []
  for (const candidate of entries) {
    const entry = resolve(candidate)
    if (!entry) continue
    const { parentId } = entry.region
    if (parentId) byId.get(parentId).children.push(entry)
    else roots.push(entry)
  }
  const subRegions = createSubRegionResolver(placement, indexes)
  const ray = new THREE.Ray(), inverse = new THREE.Matrix4()
  const rayPoint = new THREE.Vector3(), curvePoint = new THREE.Vector3()
  return {
    get(id) { return byId.get(id) ?? undefined },
    entries() { return [...byId.values()].filter(Boolean) },
    resolveSubRegion(id, spec, cameraAxes = null) {
      const entry = byId.get(id)
      return entry ? subRegions.resolveSpec(entry, spec, cameraAxes) : null
    },
    summarize(movingMeshNames = new Set()) {
      placement.updateWorldMatrix(true, true)
      inverse.copy(placement.matrixWorld).invert()
      const modelBounds = new THREE.Box3()
      const nodeToModel = new THREE.Matrix4()
      const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3()
      const ab = new THREE.Vector3(), ac = new THREE.Vector3(), triNormal = new THREE.Vector3()
      root.traverse(node => {
        if (!node.isMesh) return
        const pos = node.geometry?.getAttribute('position')
        if (!pos) return
        nodeToModel.multiplyMatrices(inverse, node.matrixWorld)
        for (let i = 0; i < pos.count; i++) {
          a.fromBufferAttribute(pos, i).applyMatrix4(nodeToModel)
          modelBounds.expandByPoint(a)
        }
      })
      if (modelBounds.isEmpty()) return null
      const modelCenter = modelBounds.getCenter(new THREE.Vector3())
      const round1 = value => Math.round(value * 10) / 10
      const round3 = value => Math.round(value * 1000) / 1000
      const summaries = []
      for (const entry of byId.values()) {
        if (!entry) continue
        const box = new THREE.Box3()
        const normalSum = new THREE.Vector3()
        let moving = false
        if (entry.selectors) {
          for (const [node, faces] of entry.selectors) {
            if (movingMeshNames.has(node.name)) moving = true
            nodeToModel.multiplyMatrices(inverse, node.matrixWorld)
            const positions = node.geometry.getAttribute('position')
            const index = node.geometry.index
            for (let face = 0; face < faces.length; face++) {
              if (!faces[face]) continue
              const i0 = index ? index.getX(face * 3) : face * 3
              const i1 = index ? index.getX(face * 3 + 1) : face * 3 + 1
              const i2 = index ? index.getX(face * 3 + 2) : face * 3 + 2
              a.fromBufferAttribute(positions, i0).applyMatrix4(nodeToModel)
              b.fromBufferAttribute(positions, i1).applyMatrix4(nodeToModel)
              c.fromBufferAttribute(positions, i2).applyMatrix4(nodeToModel)
              box.expandByPoint(a).expandByPoint(b).expandByPoint(c)
              ab.subVectors(b, a)
              ac.subVectors(c, a)
              triNormal.crossVectors(ab, ac)
              normalSum.add(triNormal)
            }
          }
        } else if (entry.points) {
          for (const pt of entry.points) box.expandByPoint(pt)
        } else if (entry.point) {
          box.expandByPoint(entry.point)
        }
        if (box.isEmpty()) continue
        const center = box.getCenter(new THREE.Vector3())
        const size = box.getSize(new THREE.Vector3())
        if (normalSum.lengthSq() > 1e-6) normalSum.normalize()
        else {
          normalSum.subVectors(center, modelCenter)
          if (normalSum.lengthSq() > 1e-6) normalSum.normalize()
          else normalSum.set(0, 0, 1)
        }
        summaries.push({
          id: entry.region.id,
          name: entry.region.name,
          centerMm: [round1(center.x), round1(center.y), round1(center.z)],
          sizeMm: [round1(size.x), round1(size.y), round1(size.z)],
          minMm: [round1(box.min.x), round1(box.min.y), round1(box.min.z)],
          maxMm: [round1(box.max.x), round1(box.max.y), round1(box.max.z)],
          normal: [round3(normalSum.x), round3(normalSum.y), round3(normalSum.z)],
          ...(moving ? { moving: true } : {}),
        })
      }
      return {
        boundsMm: {
          min: [round1(modelBounds.min.x), round1(modelBounds.min.y), round1(modelBounds.min.z)],
          max: [round1(modelBounds.max.x), round1(modelBounds.max.y), round1(modelBounds.max.z)],
        },
        regions: summaries,
      }
    },
    pick(surface, savedNode, worldRay, pixelScale, cameraAxes = null, savedModelPoint = null) {
      placement.updateWorldMatrix(true, false)
      ray.copy(worldRay).applyMatrix4(inverse.copy(placement.matrixWorld).invert())
      const modelHit = surface && (savedModelPoint ? savedModelPoint.clone() : surface.point.clone().applyMatrix4(inverse))
      const modelDistance = surface ? ray.origin.distanceTo(surface.point.clone().applyMatrix4(inverse)) : Infinity
      for (const entry of roots) {
        if (entry.selectors) {
          if (!surface || !entry.selectors.get(savedNode)?.[surface.faceIndex]) continue
          const worldUnitsPerPixel = pixelScale * worldRay.origin.distanceTo(surface.point)
          const rootSize = entry.extents?.get(savedNode)
          const rootBreadth = rootSize ? extentBreadth(rootSize, surface.object.matrixWorld) : Infinity
          const matched = entry.children.length
            ? matchingDetail(entry, savedNode, surface.faceIndex, surface.object.matrixWorld,
              MIN_DETAIL_PIXELS * worldUnitsPerPixel, rootBreadth)
            : { entry, revealBreadth: rootBreadth }
          const subRegion = matched.entry.children.length === 0
            ? subRegions.refine(
              matched.entry, savedNode, surface.faceIndex, modelHit,
              surface.object.matrixWorld, placement.matrixWorld, worldUnitsPerPixel, matched.revealBreadth, cameraAxes,
            )
            : null
          return { ...surface, named: matched.entry, ...(subRegion ? { subRegion } : {}) }
        }
        let picked = null, nearest = Infinity
        const accept = (point, distance) => {
          if (distance > modelDistance + distance * pixelScale * 3 || distance >= nearest) return
          picked = point.clone()
          nearest = distance
        }
        if (entry.points) {
          for (let i = 1; i < entry.points.length; i++) {
            const distanceSquared = ray.distanceSqToSegment(entry.points[i - 1], entry.points[i], rayPoint, curvePoint)
            const depth = ray.origin.distanceTo(rayPoint)
            if (depth > 0 && distanceSquared <= (depth * pixelScale * 8) ** 2) accept(curvePoint, depth)
          }
        } else {
          ray.closestPointToPoint(entry.point, rayPoint)
          const depth = ray.origin.distanceTo(rayPoint)
          if (depth > 0 && entry.point.distanceToSquared(rayPoint) <= (depth * pixelScale * 8) ** 2) accept(entry.point, depth)
        }
        if (picked) return { named: entry, point: placement.localToWorld(picked) }
      }
      return null
    },
  }
}

function surfacePositions(node, faces, matrix) {
  const { geometry } = node, source = geometry.getAttribute('position'), index = geometry.index
  const winding = matrix.determinant() < 0 ? [0, 2, 1] : [0, 1, 2]
  const values = new Float32Array(faces.reduce((sum, value) => sum + value, 0) * 9)
  const point = new THREE.Vector3()
  let offset = 0
  for (let face = 0; face < faces.length; face++) {
    if (!faces[face]) continue
    for (const corner of winding) {
      const position = face * 3 + corner
      point.fromBufferAttribute(source, index ? index.getX(position) : position).applyMatrix4(matrix).toArray(values, offset)
      offset += 3
    }
  }
  return values
}

/**
 * Draw a named feature without adding annotation geometry to the model or its exports.
 * @param {object} entry Resolved feature.
 * @param {THREE.Object3D} parent Scene that owns the visual.
 * @param {THREE.Object3D} placement Viewer placement group.
 * @param {number} color Cursor or agent highlight color.
 * @param {(node:THREE.Mesh)=>THREE.Mesh} posedNode Select the displayed pose of an original mesh.
 * @param {number} markerRadius Model-local radius for a point marker.
 * @returns {object} Independent overlay, projection anchor and disposal.
 */
export function createNamedRegionVisual(entry, parent, placement, color, posedNode, markerRadius) {
  const root = new THREE.Group(), transforms = new Map()
  const surface = new THREE.MeshBasicMaterial({
    color, side: THREE.DoubleSide, transparent: true, opacity: 0.64,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, depthWrite: false,
  })
  const guide = new THREE.LineBasicMaterial({ color, depthTest: false, depthWrite: false })
  const marker = new THREE.MeshBasicMaterial({ color, depthTest: false, depthWrite: false })
  const materials = [surface, guide, marker]
  const anchor = new THREE.Vector3()
  const center = new THREE.Vector3()
  let anchorNode = root
  const clippedParts = entry.parts ?? (entry.node && entry.nodeLocalPositions ? [{ node: entry.node, nodeLocalPositions: entry.nodeLocalPositions }] : null)
  if (clippedParts) {
    for (const { node, nodeLocalPositions } of clippedParts) {
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.BufferAttribute(nodeLocalPositions, 3))
      const mesh = new THREE.Mesh(geometry, surface)
      mesh.matrixAutoUpdate = false
      mesh.renderOrder = 2
      transforms.set(mesh, node)
      if (anchorNode === root && nodeLocalPositions.length >= 9) {
        anchorNode = mesh
        geometry.computeBoundingBox()
        geometry.boundingBox.getCenter(anchor)
      }
      root.add(mesh)
    }
  } else if (entry.selectors) {
    for (const [node, faces] of entry.selectors) {
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.BufferAttribute(surfacePositions(node, faces, new THREE.Matrix4()), 3))
      const mesh = new THREE.Mesh(geometry, surface)
      mesh.matrixAutoUpdate = false
      mesh.renderOrder = 2
      transforms.set(mesh, node)
      if (anchorNode === root) {
        anchorNode = mesh
        for (let i = 0; i < 3; i++) anchor.add(center.fromBufferAttribute(geometry.getAttribute('position'), i))
        anchor.multiplyScalar(1 / 3)
      }
      root.add(mesh)
    }
  } else {
    root.matrixAutoUpdate = false
    if (entry.points) {
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(entry.points), guide)
      root.add(line)
      anchor.copy(entry.points[Math.floor(entry.points.length / 2)])
    } else {
      const sphere = new THREE.Mesh(new THREE.SphereGeometry(markerRadius, 12, 8), marker)
      sphere.position.copy(entry.point)
      root.add(sphere)
      anchor.copy(entry.point)
    }
    root.traverse(node => { node.renderOrder = 3 })
  }
  parent.add(root)
  const hasSurfaceMesh = Boolean(clippedParts || entry.selectors)
  return {
    root, entry, anchor: { mesh: anchorNode, point: anchor },
    update() {
      if (!root.visible) return
      if (!hasSurfaceMesh) {
        placement.updateWorldMatrix(true, false)
        root.matrix.copy(placement.matrixWorld)
        root.matrixWorldNeedsUpdate = true
        return
      }
      for (const [mesh, original] of transforms) {
        const node = posedNode(original)
        node.updateWorldMatrix(true, false)
        mesh.matrix.copy(node.matrixWorld)
        mesh.matrixWorldNeedsUpdate = true
      }
    },
    dispose() {
      root.removeFromParent()
      root.traverse(node => node.geometry?.dispose())
      for (const material of materials) material.dispose()
    },
  }
}
