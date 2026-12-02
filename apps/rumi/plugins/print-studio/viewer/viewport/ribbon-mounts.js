/**
 * Three.js 3D on-mesh mounting visuals: exact B-Rep planar face highlights, multi-point
 * flush wall mounting sockets (4 corners, 2 sides, center), and direct 3D raycast picking.
 */
import * as THREE from 'three'
import { VIEWER_PALETTE } from '../palette.js'
import { createNamedRegionVisual } from './named-regions.js'
import { brepFaceForTriangle } from './sub-regions.js'

const MOUNT_COLOR = VIEWER_PALETTE.mount
const MOUNT_ACTIVE_COLOR = VIEWER_PALETTE.mountActive
const MOUNT_HOVER_COLOR = VIEWER_PALETTE.mountHover

function socketRadiusFor(bounds, pointCount) {
  if (!bounds || bounds.isEmpty()) return pointCount > 1 ? 2.4 : 4.0
  const diag = bounds.getSize(new THREE.Vector3()).length()
  return pointCount > 1
    ? THREE.MathUtils.clamp(diag * 0.016, 1.6, 3.6)
    : THREE.MathUtils.clamp(diag * 0.026, 2.4, 6.2)
}

function buildFlushSocket(radius) {
  const group = new THREE.Group()

  const ringGeom = new THREE.RingGeometry(radius * 0.58, radius, 28)
  const ringMat = new THREE.MeshBasicMaterial({
    color: MOUNT_COLOR,
    transparent: true,
    opacity: 0.78,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  })
  const ring = new THREE.Mesh(ringGeom, ringMat)
  ring.renderOrder = 3

  const fillGeom = new THREE.CircleGeometry(radius * 0.58, 28)
  const fillMat = new THREE.MeshBasicMaterial({
    color: MOUNT_COLOR,
    transparent: true,
    opacity: 0.20,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  })
  const fill = new THREE.Mesh(fillGeom, fillMat)
  fill.renderOrder = 2

  const dotGeom = new THREE.CircleGeometry(radius * 0.24, 18)
  const dotMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  })
  const dot = new THREE.Mesh(dotGeom, dotMat)
  dot.renderOrder = 4

  const xrayGeom = new THREE.RingGeometry(radius * 0.74, radius * 0.96, 28)
  const xrayMat = new THREE.MeshBasicMaterial({
    color: MOUNT_COLOR,
    transparent: true,
    opacity: 0.20,
    side: THREE.DoubleSide,
    depthTest: false,
    depthWrite: false,
  })
  const xray = new THREE.Mesh(xrayGeom, xrayMat)
  xray.renderOrder = 2

  group.add(fill, ring, dot, xray)

  return {
    group,
    setState(state) {
      if (state === 'hover') {
        group.scale.setScalar(1.24)
        ringMat.color.setHex(MOUNT_HOVER_COLOR)
        ringMat.opacity = 0.98
        fillMat.color.setHex(MOUNT_ACTIVE_COLOR)
        fillMat.opacity = 0.36
        dotMat.opacity = 1
        xrayMat.color.setHex(MOUNT_HOVER_COLOR)
        xrayMat.opacity = 0.42
      } else if (state === 'active') {
        group.scale.setScalar(1.12)
        ringMat.color.setHex(MOUNT_ACTIVE_COLOR)
        ringMat.opacity = 0.94
        fillMat.color.setHex(MOUNT_COLOR)
        fillMat.opacity = 0.28
        dotMat.opacity = 0.96
        xrayMat.color.setHex(MOUNT_ACTIVE_COLOR)
        xrayMat.opacity = 0.30
      } else {
        group.scale.setScalar(0.92)
        ringMat.color.setHex(MOUNT_COLOR)
        ringMat.opacity = 0.48
        fillMat.color.setHex(MOUNT_COLOR)
        fillMat.opacity = 0.10
        dotMat.opacity = 0.65
        xrayMat.color.setHex(MOUNT_COLOR)
        xrayMat.opacity = 0.14
      }
    },
    dispose() {
      ringGeom.dispose(); ringMat.dispose()
      fillGeom.dispose(); fillMat.dispose()
      dotGeom.dispose(); dotMat.dispose()
      xrayGeom.dispose(); xrayMat.dispose()
    },
  }
}

function buildBrepFaceHighlight(designRoot, design, meshName, faceId, parent) {
  if (!design?.root || !meshName || !Number.isInteger(faceId)) return null
  let targetNode = null
  design.root.traverse(node => {
    if (!targetNode && node.isMesh && node.name === meshName) targetNode = node
  })
  if (!targetNode) return null
  const brep = targetNode.userData?.rumiBrepFaces
  const faceToBrep = brep?.faceToBrep
  if (!faceToBrep?.length) return null
  const posAttr = targetNode.geometry?.getAttribute('position')
  const indexAttr = targetNode.geometry?.index
  const triCount = (indexAttr ? indexAttr.count : posAttr?.count ?? 0) / 3
  if (!posAttr || triCount <= 0) return null

  const matchingTris = []
  const limit = Math.min(triCount, faceToBrep.length)
  for (let tri = 0; tri < limit; tri++) {
    if (faceToBrep[tri] === faceId) matchingTris.push(tri)
  }
  if (!matchingTris.length) return null

  const positions = new Float32Array(matchingTris.length * 9)
  const pt = new THREE.Vector3()
  let offset = 0
  for (const tri of matchingTris) {
    for (let k = 0; k < 3; k++) {
      const idx = indexAttr ? indexAttr.getX(tri * 3 + k) : tri * 3 + k
      pt.fromBufferAttribute(posAttr, idx).toArray(positions, offset)
      offset += 3
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  const material = new THREE.MeshBasicMaterial({
    color: MOUNT_COLOR,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.14,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    depthWrite: false,
  })
  const mesh = new THREE.Mesh(geometry, material)
  mesh.matrixAutoUpdate = false
  mesh.renderOrder = 2
  parent.add(mesh)
  return {
    root: mesh,
    material,
    update() {
      if (!mesh.visible) return
      targetNode.updateWorldMatrix(true, false)
      mesh.matrix.copy(targetNode.matrixWorld)
      mesh.matrixWorldNeedsUpdate = true
    },
    dispose() {
      mesh.removeFromParent()
      geometry.dispose()
      material.dispose()
    },
  }
}

function buildFootprintOutline(pointsCount, parent) {
  if (pointsCount < 2) return null
  // For 4_corners ([tl, tr, bl, br]), draw a closed perimeter tl -> tr -> br -> bl -> tl.
  const vertCount = pointsCount === 4 ? 5 : pointsCount
  const positions = new Float32Array(vertCount * 3)
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  const material = new THREE.LineBasicMaterial({
    color: MOUNT_COLOR,
    transparent: true,
    opacity: 0.35,
    depthWrite: false,
  })
  const line = new THREE.Line(geometry, material)
  line.renderOrder = 3
  parent.add(line)
  return {
    line,
    positions,
    geometry,
    material,
    updatePoints(worldPts) {
      const ordered = worldPts.length === 4
        ? [worldPts[0], worldPts[1], worldPts[3], worldPts[2], worldPts[0]]
        : worldPts
      for (let i = 0; i < ordered.length && i < vertCount; i++) {
        ordered[i].toArray(positions, i * 3)
      }
      geometry.attributes.position.needsUpdate = true
      geometry.computeBoundingSphere()
    },
    setState(state) {
      if (state === 'hover') {
        material.color.setHex(MOUNT_HOVER_COLOR)
        material.opacity = 0.85
      } else if (state === 'active') {
        material.color.setHex(MOUNT_ACTIVE_COLOR)
        material.opacity = 0.65
      } else {
        material.color.setHex(MOUNT_COLOR)
        material.opacity = 0.24
      }
    },
    dispose() {
      line.removeFromParent()
      geometry.dispose()
      material.dispose()
    },
  }
}

function setRegionVisualOpacity(visual, opacity, colorHex) {
  if (!visual?.root) return
  visual.root.traverse(node => {
    const mat = node.material
    if (!mat) return
    mat.opacity = opacity
    if (mat.color && colorHex !== undefined) mat.color.setHex(colorHex)
  })
}

/**
 * Manage 3D flush on-mesh mounting sockets, B-Rep wall highlights, footprint outlines, and raycast picking.
 * @param {object} deps Scene, camera, designRoot, and lookup collaborators.
 * @returns {object} Mount visual lifecycle, picking, projection, and disposal controls.
 */
export function createRibbonMountVisuals({
  scene,
  camera,
  designRoot,
  getDesign,
  getNamedIndex,
  getMotionPreview,
  getPreviewBounds,
  getMarkerRadius,
}) {
  const root = new THREE.Group()
  root.name = 'Rumi ribbon mount pads'
  scene.add(root)

  let entries = []
  let selectedId = null
  let hoveredId = null
  let visible = true

  const localPos = new THREE.Vector3()
  const localNormal = new THREE.Vector3()
  const worldPos = new THREE.Vector3()
  const worldNormal = new THREE.Vector3()
  const zAxis = new THREE.Vector3(0, 0, 1)
  const savedOrigin = new THREE.Vector3()
  const proj = new THREE.Vector3()
  const rayPt = new THREE.Vector3()

  function disposeEntries() {
    for (const item of entries.splice(0)) {
      for (const socket of item.sockets) {
        socket.group.removeFromParent()
        socket.dispose()
      }
      item.outline?.dispose()
      item.faceVisual?.dispose()
      item.regionVisual?.dispose()
    }
  }

  function applyStates() {
    for (const item of entries) {
      const state = item.mount.id === hoveredId ? 'hover'
        : item.mount.id === selectedId ? 'active'
        : 'idle'
      for (const socket of item.sockets) socket.setState(state)
      item.outline?.setState(state)
      if (item.faceVisual) {
        item.faceVisual.material.opacity = state === 'hover' ? 0.42 : state === 'active' ? 0.22 : 0.08
        item.faceVisual.material.color.setHex(state === 'hover' ? MOUNT_HOVER_COLOR : MOUNT_COLOR)
      } else if (item.regionVisual) {
        const opacity = state === 'hover' ? 0.42 : state === 'active' ? 0.20 : 0.08
        const colorHex = state === 'hover' ? MOUNT_HOVER_COLOR : MOUNT_COLOR
        setRegionVisualOpacity(item.regionVisual, opacity, colorHex)
      }
    }
  }

  function updateTransforms() {
    const design = getDesign()
    const useDesign = Boolean(design)
    if (useDesign) designRoot.updateWorldMatrix(true, false)
    for (const item of entries) {
      const { mount, sockets, outline, faceVisual, regionVisual } = item
      if (faceVisual) {
        faceVisual.root.visible = visible
        if (visible) faceVisual.update()
      }
      if (regionVisual) {
        regionVisual.root.visible = visible
        if (visible) regionVisual.update()
      }
      if (outline) outline.line.visible = visible

      localNormal.set(...(mount.normal ?? [0, 0, 1]))
      if (localNormal.lengthSq() < 1e-6) localNormal.set(0, 0, 1)
      else localNormal.normalize()
      if (useDesign) worldNormal.copy(localNormal).transformDirection(designRoot.matrixWorld).normalize()
      else worldNormal.copy(localNormal)

      const pts = Array.isArray(mount.anchorPointsMm) && mount.anchorPointsMm.length
        ? mount.anchorPointsMm
        : [mount.anchorMm]
      item.worldPoints.length = 0
      for (let i = 0; i < sockets.length; i++) {
        const socket = sockets[i]
        socket.group.visible = visible
        if (!visible) continue
        const p = pts[i] ?? mount.anchorMm
        localPos.set(p[0], p[1], p[2]).addScaledVector(localNormal, 0.35)
        if (useDesign) worldPos.copy(localPos).applyMatrix4(designRoot.matrixWorld)
        else worldPos.copy(localPos)
        item.worldPoints.push(worldPos.clone())
        socket.group.position.copy(worldPos)
        socket.group.quaternion.setFromUnitVectors(zAxis, worldNormal)
        socket.group.updateMatrixWorld(true)
      }
      if (visible && outline && item.worldPoints.length >= 2) {
        outline.updatePoints(item.worldPoints)
      }
      // Track center anchor in world space for label projection.
      localPos.set(mount.anchorMm[0], mount.anchorMm[1], mount.anchorMm[2]).addScaledVector(localNormal, 0.35)
      if (useDesign) item.worldCenter.copy(localPos).applyMatrix4(designRoot.matrixWorld)
      else item.worldCenter.copy(localPos)
    }
  }

  return {
    /** Replace the active set of 3D wall sockets and face highlights rendered directly on the mesh. */
    setMounts(mounts, activeId = null) {
      disposeEntries()
      selectedId = activeId
      if (!mounts?.length) {
        hoveredId = null
        return
      }
      if (hoveredId && !mounts.some(m => m.id === hoveredId)) hoveredId = null
      const bounds = getPreviewBounds()
      const design = getDesign()
      const namedIndex = getNamedIndex()
      const motionPreview = getMotionPreview()
      const markerRadius = getMarkerRadius()
      const posedNode = node => motionPreview?.posedHit(node, savedOrigin)?.object ?? node

      for (const mount of mounts) {
        if (!Array.isArray(mount?.anchorMm) || mount.anchorMm.length !== 3) continue
        const pts = Array.isArray(mount.anchorPointsMm) && mount.anchorPointsMm.length
          ? mount.anchorPointsMm
          : [mount.anchorMm]
        const radius = socketRadiusFor(bounds, pts.length)
        const sockets = pts.map(() => {
          const socket = buildFlushSocket(radius)
          root.add(socket.group)
          return socket
        })
        const outline = buildFootprintOutline(pts.length, root)
        const faceVisual = mount.mesh && Number.isInteger(mount.faceId)
          ? buildBrepFaceHighlight(designRoot, design, mount.mesh, mount.faceId, scene)
          : null
        let regionVisual = null
        if (!faceVisual && mount.regionId && namedIndex) {
          const regionEntry = namedIndex.get(mount.regionId)
          if (regionEntry?.selectors) {
            regionVisual = createNamedRegionVisual(regionEntry, scene, designRoot, MOUNT_COLOR, posedNode, markerRadius)
          }
        }
        entries.push({
          mount,
          radius,
          sockets,
          outline,
          faceVisual,
          regionVisual,
          worldCenter: new THREE.Vector3(),
          worldPoints: [],
        })
      }
      applyStates()
      updateTransforms()
    },
    setSelected(id) {
      selectedId = id
      applyStates()
    },
    setHovered(id) {
      if (hoveredId === id) return false
      hoveredId = id
      applyStates()
      return true
    },
    hoveredId: () => hoveredId,
    selectedId: () => selectedId,
    hasMounts: () => entries.length > 0,
    setVisible(nextVisible) {
      visible = Boolean(nextVisible)
      updateTransforms()
    },
    update: updateTransforms,
    /**
     * Pick a candidate mount under a world ray:
     * 1) Exact hovered B-Rep planar face on the mesh (`mesh` + `faceId`),
     * 2) Ray proximity to any of the mount's 3D wall sockets or center,
     * 3) Fallback match by hovered named region.
     */
    pick(worldRay, hit = null) {
      if (!visible || entries.length === 0) return null
      updateTransforms()

      // 1. Direct B-Rep planar face hit on the mesh!
      if (hit?.object && Number.isInteger(hit.faceIndex)) {
        const motionPreview = getMotionPreview()
        const savedNode = motionPreview?.savedHit(hit.object, hit.point)?.node ?? hit.object
        const brepHit = brepFaceForTriangle(savedNode, hit.faceIndex)
        if (brepHit && savedNode?.name) {
          const byFace = entries.find(item => item.mount.mesh === savedNode.name && item.mount.faceId === brepHit.id)
          if (byFace) return byFace.mount
        }
      }

      // 2. Ray proximity to any wall socket or center point.
      let best = null
      let bestScore = Infinity
      for (const item of entries) {
        const hitRadius = Math.max(item.radius * 2.2, 5.5)
        const hitRadiusSq = hitRadius * hitRadius
        const testPts = item.worldPoints.length ? [...item.worldPoints, item.worldCenter] : [item.worldCenter]
        for (const pt of testPts) {
          worldRay.closestPointToPoint(pt, rayPt)
          const distSq = pt.distanceToSquared(rayPt)
          if (distSq > hitRadiusSq) continue
          const camDist = camera.position.distanceTo(pt)
          const score = Math.sqrt(distSq) * 4 + camDist * 0.05
          if (score < bestScore) {
            bestScore = score
            best = item.mount
          }
        }
      }
      if (best) return best

      // 3. Fallback: match by named region on the mesh.
      const hitRegionId = hit?.named?.region?.id ?? null
      if (hitRegionId) {
        const byRegion = entries.find(item => !item.mount.surfaceId && item.mount.regionId === hitRegionId)
        if (byRegion) return byRegion.mount
      }
      return null
    },
    /** Project the currently hovered mount (if any) to viewport percentages for the single glass label. */
    projectedHoverLabel() {
      if (!visible || !hoveredId) return null
      const item = entries.find(entry => entry.mount.id === hoveredId)
      if (!item) return null
      proj.copy(item.worldCenter).project(camera)
      if (Math.abs(proj.x) > 1 || Math.abs(proj.y) > 1 || proj.z < -1 || proj.z > 1) return null
      return {
        id: item.mount.id,
        label: item.mount.label,
        active: item.mount.id === selectedId,
        x: (proj.x + 1) * 50,
        y: (1 - proj.y) * 50,
      }
    },
    dispose() {
      disposeEntries()
      root.removeFromParent()
    },
  }
}
