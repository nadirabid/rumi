/**
 * Three.js viewport: owns rendering, model replacement, and GPU resources.
 *
 * The viewport reconciles a scene view (plain data) into three objects and owns
 * their GPU resources. Project modules build static design hierarchies; the
 * viewport retains camera state and the last successfully built design.
 */
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { printLayoutIdentity } from '../print-layout/state.js'
import { readMotion } from '../motion.js'
import { controlValues } from '../analog/control-spec.js'
import { createModelArtifacts } from '../generation/artifacts.js'
import { generateStl } from '../generation/export.js'
import { MAX_CURSOR_IMAGE_CHARS } from '../image-limits.js'
import { modelRegionReference } from '../model-regions.js'
import { placeMesh } from '../transform.js'
import { analyzeMesh } from '../checks.js'
import { parseUsdModel } from './usd.js'
import { createActivity } from './activity.js'
import { createHover } from './hover.js'
import { createHighlight } from './highlight.js'
import { combinedCursorMeshSnapshot, cursorMeshSnapshot } from './cursor-geometry.js'
import { createNamedRegionIndex, createNamedRegionVisual } from './named-regions.js'
import { brepFaceForTriangle, triangleModelLocalNormal } from './sub-regions.js'
import { createRegionPicker, regionAnchor } from './region-marker.js'
import { createEditPicker } from './edit-picking.js'
import { disposeModel } from './model.js'
import { captureCoverThumbnail } from './cover.js'
import { createPrintController } from './print-controller.js'
import { createShapeController } from './shape-controller.js'
import { buildRibbonPieceGroup } from '../ribbon/geometry.js'
import { VIEWER_PALETTE } from '../palette.js'
import { resolveFindingParts } from '../diagnostics-overlay.js'
import { createRibbonMountVisuals } from './ribbon-mounts.js'
import { extractMountingSurfaces } from './mounting-surfaces.js'

function token(element, name, fallback) {
  const value = getComputedStyle(element).getPropertyValue(name).trim()
  return value === '' ? fallback : value
}

/**
 * Mount a viewport that follows a scene view.
 *
 * The camera is framed once, when the first object arrives, and is the person's
 * afterwards: scene updates never reset an orbit.
 * @param {HTMLElement} element - Container the canvas fills; its size is observed.
 * @param {() => void} onFailure - Called once when the WebGL context is lost.
 * @param {Function} [onCursorMode] Receives cursor selection scope changes.
 * @param {object} [sharedArtifacts] Client-owned saved GLBs shared with validation.
 * @param {Function} [onPrintLayout] Receives local print placement and issue changes; omitted when no layout UI is mounted.
 * @param {Function} [onRegionMarker] Receives the projected named highlight, or null when it is unavailable.
 * @returns {object} The owned viewport. `apply(view)` reconciles STL objects;
 * `applyDesign(spec, volume)` loads a source revision and resolves to measured
 * geometry. Stale loads resolve to null; build failures reject and retain the
 * previous design. `dispose()` releases the viewport and invalidates imports.
 */
export function createViewport(element, onFailure, onCursorMode = () => {}, sharedArtifacts, onPrintLayout = () => {}, onRegionMarker = () => {}) {
  const artifacts = sharedArtifacts ?? createModelArtifacts(), tasks = new Set()
  function track(work) {
    tasks.add(work)
    void work.finally(() => tasks.delete(work)).catch(() => {})
    return work
  }
  function disposeDesign(model) { model.disposeMotion?.(); disposeModel(model.root); model.release?.() }

  const scene = new THREE.Scene()
  const geometries = new Map()
  const objects = new Map()
  const designRoot = new THREE.Group()
  designRoot.matrixAutoUpdate = false
  scene.add(designRoot)

  let motion = null, motionPreview = null, motionOverlay = null, motionFrame = null
  const poses = new Map()
  let highlightOverlay = null, highlightId = null, highlightVisible = true
  let surfaceOverlay = null, surfaceMaterial = null
  let diagnosticSpec = null, diagnosticResolved = null, diagnosticPoseValues = null
  let diagnosticGhost = null, diagnosticGhostMaterial = null, diagnosticBeaconOverlay = null
  let ribbonGhost = null, ribbonGhostMirror = null, ribbonMount = null
  let ribbonMountsList = [], ribbonSelectedMountId = null
  let ribbonMountLabelOverlay = null, ribbonMountHandlers = null, pendingRibbonClick = false
  let design = null, designUrl = null, requestedUrl = null, generation = 0, cameraCommand = null
  let sceneRevision = 0, sceneGeneration = 0
  let designSpec = null, designVolume = null, designPending = null, requestedRenderRequest = null
  let measurement = null
  let plateColor = token(element, '--pv-plate', VIEWER_PALETTE.plate)
  const solidMaterial = new THREE.MeshStandardMaterial({
    color: token(element, '--pv-solid', VIEWER_PALETTE.solid),
    roughness: 0.65, metalness: 0.05, side: THREE.DoubleSide,
  })
  const blockedMaterial = new THREE.MeshStandardMaterial({
    color: token(element, '--pv-blocked', VIEWER_PALETTE.blocked),
    roughness: 0.65, metalness: 0.05, side: THREE.DoubleSide,
  })

  let renderer, controls, observer, themeObserver = null, volumeNodes = [], activeVolume = null, volumeKey = 'none', framed = false, closed = false
  let printController, shapeController
  const lost = (event) => { event.preventDefault(); activity.dispose(); onFailure() }
  let marker = null, mappedHit = null, regionFocused = false, regionPresented = false
  let namedIndex = null, namedMap = null, namedDesign = null, namedCursor = null, namedCursorKey = null, namedAgent = null
  let extraPinVisuals = []
  const projected = new THREE.Vector3()
  const motionViewportSize = new THREE.Vector2()
  const jointPoint = new THREE.Vector3(), viewDirection = new THREE.Vector3()
  const cameraInverse = new THREE.Matrix4()
  const cameraRight = new THREE.Vector3(), cameraUp = new THREE.Vector3(), cameraToward = new THREE.Vector3()
  const motionProjection = {
    owner: null, values: null, points: [], camera: new THREE.Matrix4(),
    projection: new THREE.Matrix4(), placement: new THREE.Matrix4(),
  }
  const pinRay = new THREE.Ray(), pinDirection = new THREE.Vector3()
  const savedOrigin = new THREE.Vector3()
  let markerRadius = 0.15

  function clearMotion() { if (motionPreview) clearHighlight(); motionPreview?.dispose(); motionPreview = null }
  function activeMotionValues() { return diagnosticPoseValues ?? motion?.values ?? null }
  function showMotion() {
    if (!motion || !design || shapeController.active || printController.active) return
    const values = activeMotionValues()
    if (!values || Object.entries(values).every(([key, value]) => design.parameters[key] === value)) { clearMotion(); return }
    if (!motionPreview) {
      clearHighlight()
      motionPreview = design.createMotionPreview(designRoot)
    }
    motionPreview.update(values)
    if (surfaceOverlay) surfaceOverlay.matrixWorldNeedsUpdate = true
  }

  function drawMotionOverlay() {
    if (!motionOverlay || motionOverlay.id !== designUrl || !motion || !design || shapeController.active || printController.active) return
    const owner = motionPreview ?? design
    const currentValues = activeMotionValues()
    const posed = motionProjection.owner !== owner || motionProjection.values !== currentValues ||
      !motionProjection.placement.equals(designRoot.matrixWorld)
    if (posed || !motionProjection.camera.equals(camera.matrixWorldInverse) || !motionProjection.projection.equals(camera.projectionMatrix)) {
      if (posed) owner.motionOcclusion.update()
      motionProjection.owner = owner
      motionProjection.values = currentValues
      motionProjection.camera.copy(camera.matrixWorldInverse)
      motionProjection.projection.copy(camera.projectionMatrix)
      motionProjection.placement.copy(designRoot.matrixWorld)
      camera.getWorldDirection(viewDirection)
      motionProjection.points = motion.controls.map((_, index) => {
        owner.motionAnchor(index, jointPoint).applyMatrix4(designRoot.matrixWorld)
        projected.copy(jointPoint).project(camera)
        if (Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1 || Math.abs(projected.z) > 1 ||
            owner.motionOcclusion.hidden(index, camera.position, viewDirection, jointPoint)) return null
        return { x: (projected.x + 1) * 50, y: (1 - projected.y) * 50 }
      })
    }
    motionOverlay.draw(motionProjection.points, renderer.getSize(motionViewportSize).x)
  }

  function cameraModelAxes() {
    camera.updateMatrixWorld(true)
    designRoot.updateWorldMatrix(true, false)
    cameraInverse.copy(designRoot.matrixWorld).invert()
    const m = camera.matrixWorld.elements
    cameraRight.set(m[0], m[1], m[2]).transformDirection(cameraInverse)
    cameraUp.set(m[4], m[5], m[6]).transformDirection(cameraInverse)
    // Camera looks down -Z in its local frame, so +Z points from model toward camera.
    cameraToward.set(m[8], m[9], m[10]).transformDirection(cameraInverse)
    return { right: cameraRight, up: cameraUp, toCamera: cameraToward }
  }
  function namedVisual(entry, color) {
    return createNamedRegionVisual(entry, scene, designRoot, color, node => motionPreview?.posedHit(node, savedOrigin)?.object ?? node, markerRadius)
  }
  function disposeExtraPins() {
    for (const visual of extraPinVisuals.splice(0)) visual.dispose()
  }
  function createPinDot(hit) {
    const saved = hit.object && (motionPreview?.savedHit(hit.object, hit.point)
      ?? { node: hit.object, point: designRoot.worldToLocal(hit.point.clone()) })
    const localPoint = saved
      ? (hit.object ? hit.object.worldToLocal(hit.point.clone()) : saved.point.clone())
      : designRoot.worldToLocal(hit.point.clone())
    const dot = new THREE.Mesh(
      new THREE.SphereGeometry(Math.max(markerRadius * 0.95, 0.25), 12, 8),
      new THREE.MeshBasicMaterial({ color: VIEWER_PALETTE.pin, depthTest: false, depthWrite: false }),
    )
    dot.renderOrder = 3
    dot.matrixAutoUpdate = false
    scene.add(dot)
    const worldPos = new THREE.Vector3()
    return {
      root: dot,
      update() {
        if (!dot.visible) return
        if (saved?.node) {
          const targetNode = motionPreview?.posedHit(saved.node, savedOrigin)?.object ?? saved.node
          targetNode.updateWorldMatrix(true, false)
          worldPos.copy(localPoint).applyMatrix4(targetNode.matrixWorld)
        } else {
          designRoot.updateWorldMatrix(true, false)
          worldPos.copy(localPoint).applyMatrix4(designRoot.matrixWorld)
        }
        dot.matrix.makeTranslation(worldPos.x, worldPos.y, worldPos.z)
        dot.matrixWorldNeedsUpdate = true
      },
      dispose() {
        dot.removeFromParent()
        dot.geometry.dispose()
        dot.material.dispose()
      },
    }
  }
  function updateNamedHit(hit, allPins = []) {
    const entry = hit?.named
    const targetVisual = hit?.subRegion ?? entry
    const key = hit?.subRegion?.key ?? entry?.region.id ?? null
    if (namedCursor && namedCursorKey !== key) { namedCursor.dispose(); namedCursor = null; namedCursorKey = null }
    disposeExtraPins()
    if (allPins.length > 1) {
      for (let i = 0; i < allPins.length; i++) {
        const pin = allPins[i]
        if (i < allPins.length - 1 && pin.named) extraPinVisuals.push(namedVisual(pin.subRegion ?? pin.named, VIEWER_PALETTE.cursor))
        extraPinVisuals.push(createPinDot(pin))
      }
    }
    mappedHit = null
    if (!entry) return
    if (!namedCursor) { namedCursor = namedVisual(targetVisual, VIEWER_PALETTE.cursor); namedCursorKey = key }
    const { region } = entry
    const mesh = hit.object ?? designRoot
    const baseName = hit.subRegion?.label ?? region.name
    const markerId = hit.subRegion
      ? `${modelRegionReference(designSpec, region.id)}:${hit.subRegion.localAddress}`
      : modelRegionReference(designSpec, region.id)
    mappedHit = {
      id: allPins.length > 1 ? `${markerId}#${allPins.length}` : markerId,
      name: allPins.length > 1 ? `${baseName} (${allPins.length})` : baseName,
      mesh,
      point: mesh.worldToLocal(hit.point.clone()),
    }
  }
  function updateNamedIndex() {
    const map = designUrl === designSpec?.url ? designSpec?.regionMap ?? null : null
    if (namedMap?.key === map?.key && namedDesign === design) return
    if (namedCursor || extraPinVisuals.length) updateNamedHit(null)
    namedAgent?.dispose(); namedAgent = null
    if (designSpec?.highlight?.regionId) highlightId = null
    namedMap = map; namedDesign = design
    namedIndex = map && design ? createNamedRegionIndex(design.root, designRoot, map.regions) : null
    if (namedIndex) {
      const bounds = new THREE.Box3()
      for (let i = 0; i < design.positions.length; i += 3) bounds.expandByPoint(projected.fromArray(design.positions, i))
      markerRadius = Math.max(bounds.getSize(projected).length() * 0.007, 0.15)
    }
  }
  function updateNamedVisuals() {
    const ready = !printController.active && !shapeController.active && designUrl === designSpec?.url
    if (namedAgent) {
      namedAgent.root.visible = ready && highlightVisible
      namedAgent.update()
    }
    if (namedCursor) {
      namedCursor.root.visible = ready && !(namedAgent?.root.visible && namedAgent.entry === namedCursor.entry)
      namedCursor.update()
    }
    for (const visual of extraPinVisuals) {
      visual.root.visible = ready
      visual.update()
    }
  }

  let ribbonMountVisuals = null

  function drawRibbonMountLabel() {
    if (!ribbonMountLabelOverlay) return
    const ready = !printController.active && !shapeController.active && highlightVisible && Boolean(ribbonGhost)
    ribbonMountLabelOverlay.draw(ready ? (ribbonMountVisuals?.projectedHoverLabel() ?? null) : null)
  }

  function clearDiagnosticGhost() {
    if (diagnosticGhost) {
      diagnosticGhost.removeFromParent()
      diagnosticGhost = null
    }
    if (diagnosticGhostMaterial) {
      diagnosticGhostMaterial.dispose()
      diagnosticGhostMaterial = null
    }
  }

  function resolveDiagnosticPose(spec) {
    if (!spec?.pose || !motion || !design) return null
    const connections = design.robot?.assembly?.connections ?? []
    const next = { ...motion.values }
    let matched = false
    for (const [connId, delta] of Object.entries(spec.pose)) {
      if (!Number.isFinite(delta)) continue
      const conn = connections.find(item => item.id === connId)
      const boundKey = design.jointControlKeys?.[connId]
      const key = boundKey && Object.hasOwn(next, boundKey)
        ? boundKey
        : (conn?.control && Object.hasOwn(next, conn.control)
            ? conn.control
            : (Object.hasOwn(next, connId) ? connId : null))
      if (!key) continue
      const origin = design.parameters?.[key] ?? 0
      next[key] = origin + delta
      matched = true
    }
    if (!matched) return null
    // Physics probes can overshoot a joint stop. Bound only the displayed pose.
    for (const control of motion.controls) for (const { key, min, max } of control.axes) {
      next[key] = THREE.MathUtils.clamp(next[key], min, max)
    }
    return controlValues(motion, next)
  }

  function partOverlapWorldCenter(rootNode, partNames) {
    if (!rootNode || partNames.length < 2) return null
    const boxes = new Map()
    const wanted = new Set(partNames)
    rootNode.traverse(node => {
      if (!node.isMesh || !wanted.has(node.name)) return
      const box = new THREE.Box3().setFromObject(node)
      if (box.isEmpty()) return
      const existing = boxes.get(node.name)
      if (existing) existing.union(box)
      else boxes.set(node.name, box)
    })
    const boxA = boxes.get(partNames[0])
    const boxB = boxes.get(partNames[1])
    if (!boxA || !boxB) return null
    const center = new THREE.Vector3()
    for (const axis of ['x', 'y', 'z']) {
      const lo = Math.max(boxA.min[axis], boxB.min[axis])
      const hi = Math.min(boxA.max[axis], boxB.max[axis])
      if (lo <= hi) center[axis] = (lo + hi) * 0.5
      else center[axis] = boxA.max[axis] < boxB.min[axis]
        ? (boxA.max[axis] + boxB.min[axis]) * 0.5
        : (boxB.max[axis] + boxA.min[axis]) * 0.5
    }
    return center
  }

  function resolveDiagnostic() {
    if (!diagnosticSpec || !design || printController.active || shapeController.active) return null
    designRoot.updateWorldMatrix(true, true)
    const invDesign = designRoot.matrixWorld.clone().invert()
    const assembly = design.robot?.assembly ?? null
    const connections = assembly?.connections ?? []
    const conn = diagnosticSpec.connection ? connections.find(item => item.id === diagnosticSpec.connection) : null
    const redParts = new Set(diagnosticSpec.redParts ?? [])
    const amberParts = new Set(diagnosticSpec.amberParts ?? [])
    const probeParts = new Set(diagnosticSpec.probeParts ?? [])
    if (redParts.size === 0 && amberParts.size === 0 && probeParts.size === 0) {
      if (diagnosticSpec.mode === 'probe' && conn) {
        if (conn.parent) probeParts.add(conn.parent)
        if (conn.child) probeParts.add(conn.child)
      } else {
        const resolvedParts = resolveFindingParts(
          diagnosticSpec.finding ?? {
            code: diagnosticSpec.coupling ? 'coupling_not_driven' : null,
            connection: diagnosticSpec.connection,
            coupling: diagnosticSpec.coupling,
            parts: [],
          },
          assembly,
        )
        const targetSet = diagnosticSpec.role === 'collision' || diagnosticSpec.tone === 'error'
          ? redParts
          : amberParts
        for (const name of resolvedParts) targetSet.add(name)
        if (targetSet.size === 0 && conn?.child) targetSet.add(conn.child)
      }
    }
    let contactLocalMm = null
    let contactWorldMm = null
    if (Array.isArray(diagnosticSpec.contactMm) && diagnosticSpec.contactMm.length === 3) {
      contactWorldMm = new THREE.Vector3(...diagnosticSpec.contactMm)
      contactLocalMm = contactWorldMm.clone().applyMatrix4(invDesign).toArray()
    } else if (diagnosticSpec.coupling) {
      const declared = (assembly?.couplings ?? []).find(item => (
        (diagnosticSpec.coupling.id && item.id === diagnosticSpec.coupling.id)
        || (diagnosticSpec.coupling.driver && item.driver === diagnosticSpec.coupling.driver
          && item.follower === (diagnosticSpec.coupling.follower ?? diagnosticSpec.connection))
      ))
      if (Array.isArray(declared?.anchor) && declared.anchor.length === 3) {
        contactLocalMm = [...declared.anchor]
        contactWorldMm = new THREE.Vector3(...declared.anchor).applyMatrix4(designRoot.matrixWorld)
      } else {
        const involved = [...redParts, ...amberParts]
        const overlapWorld = partOverlapWorldCenter(motionPreview?.root ?? design.root, involved)
        if (overlapWorld) {
          contactWorldMm = overlapWorld
          contactLocalMm = overlapWorld.clone().applyMatrix4(invDesign).toArray()
        }
      }
    }
    if (!contactLocalMm && Array.isArray(conn?.pivot) && conn.pivot.length === 3) {
      contactLocalMm = [...conn.pivot]
      contactWorldMm = new THREE.Vector3(...conn.pivot).applyMatrix4(designRoot.matrixWorld)
    }
    const disassembly = diagnosticSpec.disassembly?.part ? diagnosticSpec.disassembly : null
    const hasOffset = Boolean(disassembly?.offsetMm && disassembly.offsetMm.some(value => Math.abs(value) > 0.01))
    const hasDegrees = Boolean(disassembly && Number.isFinite(disassembly.degrees) && Math.abs(disassembly.degrees) > 0.1)
    const fadePart = disassembly && (hasOffset || hasDegrees) ? disassembly.part : null
    let fadeOffsetLocalMm = null
    if (fadePart && Array.isArray(disassembly?.offsetMm) && disassembly.offsetMm.length === 3) {
      const originLocal = new THREE.Vector3(0, 0, 0).applyMatrix4(invDesign)
      fadeOffsetLocalMm = new THREE.Vector3(...disassembly.offsetMm).applyMatrix4(invDesign).sub(originLocal).toArray()
    }
    return {
      mode: diagnosticSpec.mode,
      tone: diagnosticSpec.tone ?? 'error',
      beaconLabel: diagnosticSpec.beaconLabel ?? null,
      redParts,
      amberParts,
      probeParts,
      dimRest: diagnosticSpec.xray === false ? 'dim' : 'xray',
      localize: diagnosticSpec.localize !== false,
      repairing: diagnosticSpec.mode === 'repair',
      contactLocalMm,
      contactWorldMm,
      disassembly: fadePart ? disassembly : null,
      fadePart,
      fadeOffsetLocalMm,
    }
  }

  function syncDiagnosticGhost() {
    clearDiagnosticGhost()
    if (!diagnosticResolved?.disassembly || !design || printController.active || shapeController.active) return
    const { part, offsetMm } = diagnosticResolved.disassembly
    const activeRoot = motionPreview?.root ?? design.root
    let sourceNode = null
    activeRoot.traverse(node => { if (!sourceNode && node.isMesh && node.name === part) sourceNode = node })
    if (!sourceNode?.geometry) return
    designRoot.updateWorldMatrix(true, true)
    const invDesign = designRoot.matrixWorld.clone().invert()
    const localMat = invDesign.clone().multiply(sourceNode.matrixWorld)
    const deltaMat = new THREE.Matrix4()
    if (Array.isArray(offsetMm) && offsetMm.length === 3) {
      const originLocal = new THREE.Vector3(0, 0, 0).applyMatrix4(invDesign)
      const shiftedLocal = new THREE.Vector3(...offsetMm).applyMatrix4(invDesign).sub(originLocal)
      deltaMat.makeTranslation(shiftedLocal.x, shiftedLocal.y, shiftedLocal.z)
    }
    diagnosticGhostMaterial = new THREE.MeshStandardMaterial({
      color: diagnosticResolved.mode === 'probe' ? VIEWER_PALETTE.agent : VIEWER_PALETTE.blocked,
      transparent: true,
      opacity: 0.62,
      roughness: 0.45,
      metalness: 0.05,
      depthWrite: false,
      side: THREE.DoubleSide,
    })
    diagnosticGhost = new THREE.Mesh(sourceNode.geometry, diagnosticGhostMaterial)
    diagnosticGhost.name = 'Rumi diagnostic disassembly ghost'
    diagnosticGhost.matrixAutoUpdate = false
    diagnosticGhost.matrix.copy(deltaMat).multiply(localMat)
    diagnosticGhost.renderOrder = 3
    diagnosticGhost.visible = highlightVisible
    designRoot.add(diagnosticGhost)
    diagnosticGhost.updateMatrixWorld(true)
  }

  function syncDiagnosticVisuals() {
    diagnosticResolved = resolveDiagnostic()
    highlightOverlay?.setDiagnostic?.(diagnosticResolved)
    highlightOverlay?.setDiagnosticSuppressed?.(!highlightVisible || printController.active || shapeController.active)
    syncDiagnosticGhost()
  }

  function drawDiagnosticBeacon() {
    if (!diagnosticBeaconOverlay) return
    const ready = Boolean(diagnosticResolved?.contactWorldMm)
      && !printController.active && !shapeController.active && highlightVisible
    if (!ready) {
      diagnosticBeaconOverlay.draw(null)
      return
    }
    projected.copy(diagnosticResolved.contactWorldMm).project(camera)
    const visible = Math.abs(projected.x) <= 1 && Math.abs(projected.y) <= 1 && Math.abs(projected.z) <= 1
    diagnosticBeaconOverlay.draw(visible ? {
      x: (projected.x + 1) * 50,
      y: (1 - projected.y) * 50,
      tone: diagnosticResolved.tone,
      label: diagnosticResolved.beaconLabel,
    } : null)
  }

  const render = () => {
    if (closed) return
    if (motionFrame !== null) { cancelAnimationFrame(motionFrame); motionFrame = null }
    updateNamedVisuals()
    ribbonMountVisuals?.update()
    renderer.render(scene, camera)
    drawMotionOverlay()
    drawRibbonMountLabel()
    drawDiagnosticBeacon()
    const highlight = marker && surfaceOverlay.visible ? marker.hit ?? (regionFocused ? marker.anchor : null) : null
    const named = namedAgent?.entry.region
    const namedFocus = namedAgent?.root.visible && regionFocused ? {
      ...namedAgent.anchor, id: modelRegionReference(designSpec, named.id),
      name: namedAgent.label ?? named.name,
    } : null
    const anchor = !printController.active && !shapeController.active && mappedHit ? mappedHit : namedFocus
      ?? (highlight ? { ...highlight, id: marker.id, name: marker.name } : null)
    if (!anchor) {
      if (regionPresented) onRegionMarker(null)
      regionPresented = false
      return
    }
    projected.copy(anchor.point).applyMatrix4(anchor.mesh.matrixWorld).project(camera)
    const visible = Math.abs(projected.x) <= 1 && Math.abs(projected.y) <= 1 && Math.abs(projected.z) <= 1
    regionPresented = visible
    onRegionMarker(visible ? {
      id: anchor.id, name: anchor.name,
      x: (projected.x + 1) * 50, y: (1 - projected.y) * 50,
    } : null)
  }

  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, stencil: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  renderer.domElement.setAttribute('aria-hidden', 'true')
  element.appendChild(renderer.domElement)
  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 10000)
  camera.up.set(0, 0, 1)
  controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = false
  const activity = createActivity(element, render)
  // Image-based light from every direction shades all faces at any orbit angle.
  // RoomEnvironment is Y up; the rotation puts its ceiling at the scene's +Z.
  const pmrem = new THREE.PMREMGenerator(renderer), room = new RoomEnvironment()
  const environment = pmrem.fromScene(room, 0.04)
  room.dispose(); pmrem.dispose()
  scene.environment = environment.texture
  scene.environmentRotation.x = Math.PI / 2
  // Below full strength so pale materials keep shading instead of clipping to white.
  scene.environmentIntensity = 0.75
  // A weak light fixed above the camera's left shoulder adds a specular highlight that follows the view.
  const light = new THREE.DirectionalLight(0xffffff, 0.5)
  light.position.set(-0.5, 0.7, 0)
  light.target.position.set(0, 0, -1)
  camera.add(light, light.target)
  scene.add(camera)

  const editPicker = createEditPicker(renderer, scene, camera)
  ribbonMountVisuals = createRibbonMountVisuals({
    scene,
    camera,
    designRoot,
    getDesign: () => design,
    getNamedIndex: () => namedIndex,
    getMotionPreview: () => motionPreview,
    getPreviewBounds: previewBounds,
    getMarkerRadius: () => markerRadius,
  })
  const activeOrHoveredMount = () => {
    const hoveredId = ribbonMountVisuals?.hoveredId()
    if (hoveredId) {
      const hitMount = ribbonMountsList.find(m => m.id === hoveredId)
      if (hitMount) return hitMount
    }
    return ribbonMountsList.find(m => m.id === ribbonSelectedMountId) ?? ribbonMountsList[0] ?? ribbonMount
  }
  const hover = createHover(
    renderer.domElement,
    camera,
    () => printController.active ? [] : [...objects.values()].map(entry => entry.mesh).concat(design ? [designRoot] : []),
    render,
    onCursorMode,
    (pointer, ray) => shapeController.active ? editPicker.pick(pointer, ray, surfaceOverlay ? [...volumeNodes, surfaceOverlay] : volumeNodes) : undefined,
    (hit, ray, _pinned, allPins) => {
      if (ribbonGhost && ribbonMountHandlers) {
        const pickedMount = ray ? ribbonMountVisuals.pick(ray, hit) : null
        if (pendingRibbonClick) {
          pendingRibbonClick = false
          if (pickedMount) {
            hover.clear()
            ribbonMountHandlers.onSelect?.(pickedMount.id)
            return
          }
          if (hit?.point) {
            const useDesignFrame = Boolean(design)
            if (useDesignFrame) designRoot.updateWorldMatrix(true, false)
            const pointLocal = useDesignFrame
              ? designRoot.worldToLocal(hit.point.clone())
              : hit.point.clone()
            const normal = new THREE.Vector3(0, 0, 1)
            if (hit.object && Number.isInteger(hit.faceIndex)) {
              const savedHit = motionPreview?.savedHit(hit.object, hit.point)
              const localN = useDesignFrame
                ? triangleModelLocalNormal(savedHit?.node ?? hit.object, designRoot, hit.faceIndex)
                : null
              if (localN) normal.fromArray(localN).normalize()
            } else if (hit.subRegion?.normal) {
              normal.fromArray(hit.subRegion.normal).normalize()
            }
            const payload = {
              pointMm: [pointLocal.x, pointLocal.y, pointLocal.z],
              normal: [normal.x, normal.y, normal.z],
              ...(hit.named?.region?.id ? { regionId: hit.named.region.id } : {}),
              ...(hit.subRegion?.label || hit.named?.region?.name
                ? { regionName: hit.subRegion?.label ?? hit.named?.region?.name }
                : {}),
            }
            hover.clear()
            ribbonMountHandlers.onCustom?.(payload)
            return
          }
          return
        }
        // While placing a shape, pause the blue region hover so on-mesh teal mounts stay crisp.
        if (namedCursor || mappedHit) updateNamedHit(null)
        const nextHoverId = pickedMount?.id ?? null
        if (renderer.domElement.style) renderer.domElement.style.cursor = nextHoverId ? 'pointer' : ''
        if (ribbonMountVisuals.setHovered(nextHoverId)) {
          ribbonMount = activeOrHoveredMount()
          updateRibbonGhostPlacement()
          ribbonMountHandlers.onHover?.(nextHoverId)
        }
        return
      }
      pendingRibbonClick = false
      if (renderer.domElement.style?.cursor === 'pointer') renderer.domElement.style.cursor = ''
      updateNamedHit(hit, allPins)
      if (ribbonGhost) updateRibbonGhostPlacement()
      if (!marker) return
      marker.hit = marker.pick(hit, ray)
    },
    () => {
      pendingRibbonClick = Boolean(ribbonGhost && ribbonMountHandlers)
      if (motionOverlay?.id === designUrl) motionOverlay.onCanvasClick?.()
    },
    (hit, ray, pixelScale) => {
      if (!namedIndex || designUrl !== designSpec?.url || printController.active || shapeController.active) return null
      const saved = hit && motionPreview?.savedHit(hit.object, hit.point)
      return namedIndex.pick(hit, saved?.node ?? hit?.object, ray, pixelScale, cameraModelAxes(), saved?.point ?? null)
    },
  )
  const cameraChanged = () => { if (!hover.invalidate()) render() }

  function clearVolume() {
    for (const node of volumeNodes) {
      scene.remove(node)
      node.geometry.dispose()
      node.material.dispose()
    }
    volumeNodes = []
    activeVolume = null
  }

  function buildVolume(volume) {
    activeVolume = volume
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(volume.x, volume.y),
      new THREE.MeshStandardMaterial({ color: plateColor, transparent: true, opacity: 0.14, side: THREE.DoubleSide }),
    )
    plate.position.z = -0.1
    const plateGrid = new THREE.GridHelper(Math.max(volume.x, volume.y), 16, plateColor, plateColor)
    plateGrid.rotation.x = Math.PI / 2
    plateGrid.material.transparent = true
    plateGrid.material.opacity = 0.24
    const envelope = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(volume.x, volume.y, volume.z)),
      new THREE.LineBasicMaterial({ color: plateColor, transparent: true, opacity: 0.34 }),
    )
    envelope.position.z = volume.z / 2
    volumeNodes = [plate, plateGrid, envelope]
    scene.add(plate, plateGrid, envelope)
  }

  function syncThemeColors() {
    if (closed) return
    const nextPlate = token(element, '--pv-plate', VIEWER_PALETTE.plate)
    const nextSolid = token(element, '--pv-solid', VIEWER_PALETTE.solid)
    const nextBlocked = token(element, '--pv-blocked', VIEWER_PALETTE.blocked)
    const plateChanged = nextPlate !== plateColor
    plateColor = nextPlate
    solidMaterial.color.set(nextSolid)
    blockedMaterial.color.set(nextBlocked)
    if (plateChanged && activeVolume) {
      const volume = activeVolume
      clearVolume()
      buildVolume(volume)
    }
    render()
  }

  function previewBounds() {
    const bounds = new THREE.Box3()
    for (const { mesh } of objects.values()) bounds.expandByObject(mesh)
    if (printController.active) {
      bounds.expandByObject(printController.root)
      if (volumeNodes[0]) bounds.expandByObject(volumeNodes[0])
    } else if (design) {
      bounds.expandByObject(designRoot)
    }
    return bounds
  }

  function frame() {
    const bounds = previewBounds().getBoundingSphere(new THREE.Sphere())
    if (bounds.isEmpty()) return
    const { center, radius } = bounds
    // The pane is usually taller than wide, so clear the narrower of the two fields.
    const vertical = camera.fov * Math.PI / 180
    const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * camera.aspect)
    const distance = Math.max(radius, 5) / Math.sin(Math.min(vertical, horizontal) / 2) * 1.15
    camera.position.copy(center).add(new THREE.Vector3(1, -1, 0.8).setLength(distance))
    controls.target.copy(center)
    controls.update()
  }

  function clearSurfaceOverlay() {
    if (!surfaceOverlay) return
    if (marker) { marker = null; onRegionMarker(null) }
    surfaceOverlay.removeFromParent()
    surfaceOverlay.traverse(node => { if (node.isMesh) node.geometry.dispose() })
    surfaceMaterial.dispose()
    surfaceMaterial = null
    surfaceOverlay = null
  }
  function clearRibbonGhost() {
    if (ribbonGhostMirror) {
      ribbonGhostMirror.removeFromParent()
      ribbonGhostMirror = null
    }
    if (!ribbonGhost) return
    ribbonGhost.group.removeFromParent()
    ribbonGhost.dispose()
    ribbonGhost = null
  }
  function orientGhostQuaternion(localOut, normalVec, keepUpright = false) {
    const q = new THREE.Quaternion().setFromUnitVectors(localOut, normalVec)
    if (!keepUpright || Math.abs(normalVec.z) > 0.92) return q
    // Keep vertical handles/brackets upright (local +Z aligned toward world +Z).
    const zAfter = new THREE.Vector3(0, 0, 1).applyQuaternion(q)
    const projTarget = new THREE.Vector3(0, 0, 1).addScaledVector(normalVec, -normalVec.z)
    const projCurrent = zAfter.clone().addScaledVector(normalVec, -zAfter.dot(normalVec))
    if (projTarget.lengthSq() > 1e-6 && projCurrent.lengthSq() > 1e-6) {
      projTarget.normalize()
      projCurrent.normalize()
      const cross = new THREE.Vector3().crossVectors(projCurrent, projTarget)
      const angle = Math.atan2(cross.dot(normalVec), THREE.MathUtils.clamp(projCurrent.dot(projTarget), -1, 1))
      const spin = new THREE.Quaternion().setFromAxisAngle(normalVec, angle)
      q.premultiply(spin)
    }
    return q
  }
  function placeGhostAtMount(root, mount, scale, gCenter, bounds, mirrorSign = 1) {
    const useDesignFrame = Boolean(design)
    if (useDesignFrame) designRoot.updateWorldMatrix(true, false)
    const anchorLocal = new THREE.Vector3(...mount.anchorMm)
    const centerLocal = new THREE.Vector3(...mount.centerMm)
    const normalLocal = new THREE.Vector3(...(mount.normal ?? [0, 0, 1]))
    if (normalLocal.lengthSq() < 1e-6) normalLocal.set(0, 0, 1)
    else normalLocal.normalize()
    const yawRad = THREE.MathUtils.degToRad((mount.rotationDeg?.[2] ?? 0) * mirrorSign)

    if (mirrorSign < 0 && Number.isFinite(mount.mirrorAxisX)) {
      anchorLocal.x = 2 * mount.mirrorAxisX - anchorLocal.x
      centerLocal.x = 2 * mount.mirrorAxisX - centerLocal.x
      normalLocal.x = -normalLocal.x
    }

    const qLocal = new THREE.Quaternion()
    const posLocal = new THREE.Vector3()
    const scaleLocal = new THREE.Vector3(scale, scale, scale)
    const relation = mount.relation

    const isMountMm = ribbonGhost?.space === 'mount_mm'

    if (isMountMm && Array.isArray(mount.uAxis) && Array.isArray(mount.vAxis)) {
      // Exact right-handed mount-local millimetre frame matching placement.js & cad/rumi_shapes.py:
      // local X = -uAxis (across wall width), local +Y = +normal (outward from y=0), local Z = +vAxis (height / up).
      const uVec = new THREE.Vector3(...mount.uAxis).normalize()
      const vVec = new THREE.Vector3(...mount.vAxis).normalize()
      const nVec = normalLocal.clone()
      if (mirrorSign < 0) {
        uVec.x = -uVec.x
        vVec.x = -vVec.x
      }
      const basisX = uVec.clone().negate()
      const basisY = nVec.clone()
      const basisZ = new THREE.Vector3().crossVectors(basisX, basisY).normalize()
      if (basisZ.dot(vVec) < 0) {
        basisX.negate()
        basisZ.negate()
      }
      qLocal.setFromRotationMatrix(new THREE.Matrix4().makeBasis(basisX, basisY, basisZ))
      scaleLocal.set(1, 1, 1)
      if (!mount.recommended && Array.isArray(mount.footprintMm)) {
        const gSize = bounds.getSize(new THREE.Vector3())
        const [wallW, wallH] = mount.footprintMm
        if (gSize.x > wallW * 1.28 || gSize.z > wallH * 1.6) {
          const fit = THREE.MathUtils.clamp(Math.min(wallW / Math.max(gSize.x, 1), wallH / Math.max(gSize.z, 1)), 0.45, 1)
          scaleLocal.setScalar(fit)
        }
      }
      posLocal.copy(anchorLocal)
      // If a mount_mm mesh left an unintended floating gap off y=0, pull it flush onto the wall.
      if (bounds.min.y > 4) {
        posLocal.addScaledVector(basisY, -bounds.min.y * scaleLocal.y)
      }
    } else if (isMountMm) {
      // Custom surface click or region fallback for a mount_mm mesh: keep 1:1 mm scale with +Y along normal.
      const upRef = Math.abs(normalLocal.z) < 0.85 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0)
      const basisY = normalLocal.clone()
      const basisX = new THREE.Vector3().crossVectors(basisY, upRef).normalize()
      const basisZ = new THREE.Vector3().crossVectors(basisX, basisY).normalize()
      qLocal.setFromRotationMatrix(new THREE.Matrix4().makeBasis(basisX, basisY, basisZ))
      scaleLocal.set(1, 1, 1)
      posLocal.copy(anchorLocal)
      if (bounds.min.y > 4) posLocal.addScaledVector(basisY, -bounds.min.y)
    } else if (Array.isArray(mount.uAxis) && Array.isArray(mount.vAxis) && Array.isArray(mount.footprintMm)) {
      // Exact wall-anchored orthonormal frame for unit-space catalog shapes (uniform aspect-preserving scale).
      const uVec = new THREE.Vector3(...mount.uAxis).normalize()
      const vVec = new THREE.Vector3(...mount.vAxis).normalize()
      const nVec = normalLocal.clone()
      if (mirrorSign < 0) {
        uVec.x = -uVec.x
        vVec.x = -vVec.x
      }
      // Pieces with mountWall:'outward' project along local -Y with base at max.y; flip local X & Y so -Y aligns to +normal.
      const basisX = ribbonGhost.mountWall ? uVec.clone().negate() : uVec
      const basisY = ribbonGhost.mountWall ? nVec.clone().negate() : nVec
      const basisZ = new THREE.Vector3().crossVectors(basisX, basisY).normalize()
      if (basisZ.dot(vVec) < 0) {
        basisX.negate()
        basisZ.negate()
      }
      const rotMat = new THREE.Matrix4().makeBasis(basisX, basisY, basisZ)
      qLocal.setFromRotationMatrix(rotMat)

      const gSize = bounds.getSize(new THREE.Vector3())
      const gx = Math.max(gSize.x, 0.2)
      const gy = Math.max(gSize.y, 0.2)
      const gz = Math.max(gSize.z, 0.2)
      const [wallW, wallH] = mount.footprintMm
      const reach = Number.isFinite(mount.reachDepthMm) ? mount.reachDepthMm : Math.min(wallW, wallH) * 0.7
      const uniform = relation === 'project_around' || relation === 'wrap_over' || relation === 'enclose'
        ? Math.min(Math.max(wallW, wallH) / Math.max(gx, gz), reach / gy)
        : Math.min(wallW / gx, wallH / gz, reach / gy)
      scaleLocal.setScalar(THREE.MathUtils.clamp(uniform, 6, 80))
      // Anchor back mounting face flush onto the wall center (`anchorLocal`).
      const backY = ribbonGhost.mountWall ? bounds.max.y : bounds.min.y
      const backOffset = new THREE.Vector3(gCenter.x * scaleLocal.x, backY * scaleLocal.y, gCenter.z * scaleLocal.z)
        .applyQuaternion(qLocal)
      posLocal.copy(anchorLocal).sub(backOffset)
    } else if (relation === 'wrap_over' || relation === 'enclose') {
      qLocal.setFromAxisAngle(new THREE.Vector3(0, 0, 1), yawRad)
      const offset = gCenter.clone().multiplyScalar(scale).applyQuaternion(qLocal)
      posLocal.copy(centerLocal).sub(offset)
    } else if (relation === 'on_top') {
      qLocal.setFromAxisAngle(new THREE.Vector3(0, 0, 1), yawRad)
      const bottomLocal = new THREE.Vector3(gCenter.x, gCenter.y, bounds.min.z).multiplyScalar(scale).applyQuaternion(qLocal)
      posLocal.copy(anchorLocal).sub(bottomLocal)
    } else if (relation === 'under') {
      const flip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI)
      qLocal.setFromAxisAngle(new THREE.Vector3(0, 0, 1), yawRad).multiply(flip)
      const topLocal = new THREE.Vector3(gCenter.x, gCenter.y, bounds.min.z).multiplyScalar(scale).applyQuaternion(qLocal)
      posLocal.copy(anchorLocal).sub(topLocal)
    } else {
      const localOut = ribbonGhost.mountWall ? new THREE.Vector3(0, -1, 0) : new THREE.Vector3(0, 0, 1)
      qLocal.copy(orientGhostQuaternion(localOut, normalLocal, Boolean(ribbonGhost.mountWall)))
      const faceLocal = ribbonGhost.mountWall
        ? new THREE.Vector3(gCenter.x, bounds.max.y, gCenter.z)
        : new THREE.Vector3(gCenter.x, gCenter.y, bounds.min.z)
      const offset = faceLocal.multiplyScalar(scale).applyQuaternion(qLocal)
      posLocal.copy(anchorLocal).addScaledVector(normalLocal, mount.clearanceMm ?? 0).sub(offset)
    }

    const localMatrix = new THREE.Matrix4().compose(
      posLocal,
      qLocal,
      scaleLocal,
    )
    const worldMatrix = useDesignFrame
      ? new THREE.Matrix4().multiplyMatrices(designRoot.matrixWorld, localMatrix)
      : localMatrix
    const worldPos = new THREE.Vector3()
    const worldQuat = new THREE.Quaternion()
    const worldScale = new THREE.Vector3()
    worldMatrix.decompose(worldPos, worldQuat, worldScale)
    root.position.copy(worldPos)
    root.quaternion.copy(worldQuat)
    root.scale.copy(worldScale)
    root.updateMatrixWorld(true)
  }
  function updateRibbonGhostPlacement() {
    if (!ribbonGhost) return
    const ready = !printController.active && !shapeController.active && highlightVisible
    const modelBounds = previewBounds()
    if (!ready || modelBounds.isEmpty()) {
      ribbonGhost.group.visible = false
      if (ribbonGhostMirror) ribbonGhostMirror.visible = false
      return
    }
    ribbonGhost.group.visible = true
    const root = ribbonGhost.group

    // Model-local millimetre proposals sit directly at exact identity in designRoot (Z up, 1:1 mm).
    if (ribbonGhost.space === 'model_mm') {
      if (ribbonGhostMirror) ribbonGhostMirror.visible = false
      if (design) {
        designRoot.updateWorldMatrix(true, false)
        const worldPos = new THREE.Vector3()
        const worldQuat = new THREE.Quaternion()
        const worldScale = new THREE.Vector3()
        designRoot.matrixWorld.decompose(worldPos, worldQuat, worldScale)
        root.position.copy(worldPos)
        root.quaternion.copy(worldQuat)
        root.scale.copy(worldScale)
      } else {
        root.position.set(0, 0, 0)
        root.quaternion.identity()
        root.scale.set(1, 1, 1)
      }
      root.updateMatrixWorld(true)
      return
    }

    const sphere = modelBounds.getBoundingSphere(new THREE.Sphere())
    const targetSize = THREE.MathUtils.clamp(sphere.radius * 0.42, 8, 60)
    const gSize = ribbonGhost.bounds.getSize(new THREE.Vector3())
    const gCenter = ribbonGhost.bounds.getCenter(new THREE.Vector3())
    const longest = Math.max(gSize.x, gSize.y, gSize.z, 0.2)

    if (ribbonMount && Array.isArray(ribbonMount.anchorMm) && Array.isArray(ribbonMount.centerMm)) {
      const mountSpan = Number.isFinite(ribbonMount.targetSpanMm) ? ribbonMount.targetSpanMm : targetSize
      const scale = mountSpan / longest
      placeGhostAtMount(root, ribbonMount, scale, gCenter, ribbonGhost.bounds, 1)
      if (ribbonMount.mirrorX) {
        if (!ribbonGhostMirror) {
          ribbonGhostMirror = root.clone(true)
          ribbonGhostMirror.name = 'Rumi shape ribbon ghost mirror'
          ribbonGhostMirror.renderOrder = 2
          scene.add(ribbonGhostMirror)
        }
        ribbonGhostMirror.visible = true
        placeGhostAtMount(ribbonGhostMirror, ribbonMount, scale, gCenter, ribbonGhost.bounds, -1)
      } else if (ribbonGhostMirror) {
        ribbonGhostMirror.visible = false
      }
      return
    }

    if (ribbonGhostMirror) ribbonGhostMirror.visible = false
    const scale = ribbonGhost.space === 'mount_mm' ? 1 : targetSize / longest
    const pin = hover.pins().at(-1) ?? null
    root.scale.setScalar(scale)
    if (pin?.point) {
      const normal = new THREE.Vector3(0, 0, 1)
      if (pin.object && Number.isInteger(pin.faceIndex)) {
        const savedHit = motionPreview?.savedHit(pin.object, pin.point)
        const localN = triangleModelLocalNormal(savedHit?.node ?? pin.object, designRoot, pin.faceIndex)
        if (localN) normal.fromArray(localN).transformDirection(designRoot.matrixWorld).normalize()
      } else if (pin.subRegion?.normal) {
        normal.fromArray(pin.subRegion.normal).transformDirection(designRoot.matrixWorld).normalize()
      } else {
        normal.subVectors(pin.point, sphere.center)
        if (normal.lengthSq() > 1e-6) normal.normalize()
        else normal.set(0, 0, 1)
      }
      const localOut = ribbonGhost.mountWall ? new THREE.Vector3(0, -1, 0) : new THREE.Vector3(0, 0, 1)
      root.quaternion.setFromUnitVectors(localOut, normal)
      const anchorLocal = ribbonGhost.mountWall
        ? new THREE.Vector3(gCenter.x, ribbonGhost.bounds.max.y, gCenter.z)
        : new THREE.Vector3(gCenter.x, gCenter.y, ribbonGhost.bounds.min.z)
      const worldOffset = anchorLocal.multiplyScalar(scale).applyQuaternion(root.quaternion)
      root.position.copy(pin.point).sub(worldOffset)
    } else {
      root.quaternion.identity()
      const clearance = Math.max(2, sphere.radius * 0.08)
      root.position.set(
        sphere.center.x - gCenter.x * scale,
        sphere.center.y - gCenter.y * scale,
        modelBounds.max.z + clearance - ribbonGhost.bounds.min.z * scale,
      )
    }
    root.updateMatrixWorld(true)
  }
  function showOverlay(visible) {
    highlightOverlay?.setVisible(visible)
    highlightOverlay?.setDiagnosticSuppressed?.(!visible || printController.active || shapeController.active)
    if (diagnosticGhost) diagnosticGhost.visible = visible && !printController.active && !shapeController.active
    if (surfaceOverlay) surfaceOverlay.visible = visible && !printController.active
    if (namedAgent) namedAgent.root.visible = visible && !printController.active && !shapeController.active
    ribbonMountVisuals?.setVisible(visible && !printController.active && !shapeController.active && Boolean(ribbonGhost))
    if (ribbonGhost) {
      if (visible) updateRibbonGhostPlacement()
      else {
        ribbonGhost.group.visible = false
        if (ribbonGhostMirror) ribbonGhostMirror.visible = false
      }
    }
  }

  function clearHighlight() {
    clearDiagnosticGhost()
    clearSurfaceOverlay()
    namedAgent?.dispose(); namedAgent = null
    if (highlightOverlay) highlightOverlay.dispose()
    highlightOverlay = null
    highlightId = null
  }

  function syncHighlight() {
    if (printController.active) return
    const highlight = designUrl === designSpec?.url ? designSpec?.highlight : null
    if (highlightOverlay && highlightId === (highlight?.id ?? null)) return
    if (!design) { clearHighlight(); return }
    clearSurfaceOverlay()
    namedAgent?.dispose(); namedAgent = null
    if (highlight?.regionId && highlight.regionMapKey === namedMap?.key) {
      if (highlight.subRegion) {
        const resolved = namedIndex?.resolveSubRegion(highlight.regionId, highlight.subRegion, cameraModelAxes())
        if (resolved) {
          namedAgent = namedVisual(resolved, VIEWER_PALETTE.agent)
          namedAgent.label = highlight.regionName || resolved.label
        }
      } else {
        const entry = namedIndex?.get(highlight.regionId)
        if (entry) namedAgent = namedVisual(entry, VIEWER_PALETTE.agent)
      }
    }
    if (highlight?.positions) {
      surfaceMaterial = new THREE.MeshBasicMaterial({
        color: VIEWER_PALETTE.agent, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, depthWrite: false,
      })
      const parts = motionPreview?.overlayParts(highlight.positions)
      const meshFor = positions => {
        const geometry = new THREE.BufferGeometry()
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
        const mesh = new THREE.Mesh(geometry, surfaceMaterial)
        mesh.renderOrder = 1
        return mesh
      }
      surfaceOverlay = parts ? new THREE.Group() : meshFor(highlight.positions)
      for (const part of parts ?? []) {
        const mesh = meshFor(part.positions)
        mesh.matrixAutoUpdate = false
        if (part.transform) mesh.matrix = part.transform
        surfaceOverlay.add(mesh)
      }
      surfaceOverlay.name = 'Rumi highlight overlay'
      surfaceOverlay.matrixAutoUpdate = false
      surfaceOverlay.matrix = designRoot.matrix
      scene.add(surfaceOverlay)
      if (highlight.regionName) {
        let mesh = surfaceOverlay.isMesh ? surfaceOverlay : null
        for (const child of surfaceOverlay.children) {
          if (!mesh || child.geometry.getAttribute('position').count > mesh.geometry.getAttribute('position').count) mesh = child
        }
        if (mesh) {
          const pick = createRegionPicker(surfaceOverlay)
          const pin = hover.snapshot({ pinnedOnly: true })
          const hit = pin ? pick(pin, pinRay.set(camera.position, pinDirection.copy(pin.point).sub(camera.position).normalize())) : null
          marker = { id: highlight.id, name: highlight.regionName, pick, anchor: { mesh, point: regionAnchor(mesh) }, hit }
          hover.invalidate()
        }
      }
    }
    if (highlightOverlay) highlightOverlay.update(highlight?.blobs ? highlight : { blobs: [] })
    else highlightOverlay = createHighlight(motionPreview?.root ?? design.root, highlight?.blobs ? highlight : { blobs: [] }, hover, activity.uniform, editPicker.active)
    syncDiagnosticVisuals()
    showOverlay(highlightVisible)
    highlightId = highlight?.regionId && !namedAgent ? null : highlight?.id ?? null
  }

  function placeDesign() {
    if (!design || !designSpec) return null
    updateNamedIndex()
    const key = JSON.stringify([designSpec.transform, designVolume])
    if (measurement?.design !== design || measurement.key !== key) {
      const placed = placeMesh(design.positions, designSpec.transform)
      designRoot.matrix.fromArray(placed.matrix)
      designRoot.updateMatrixWorld(true)
      measurement = { design, key, report: analyzeMesh(placed.positions, { volume: designVolume }) }
      if (design.motionIssue) {
        measurement.report.checks.push({ code: 'assembly_motion_unavailable', severity: 'warning', message: design.motionIssue })
        if (measurement.report.status === 'ok') measurement.report.status = 'review'
      }
    }
    if (!framed) { framed = true; frame() }
    if (designSpec.camera && cameraCommand !== designSpec.camera.id) {
      cameraCommand = designSpec.camera.id
      frame()
      const bounds = new THREE.Box3().setFromObject(designRoot)
      const center = bounds.getCenter(new THREE.Vector3())
      const distance = Math.max(camera.position.distanceTo(center), bounds.getBoundingSphere(new THREE.Sphere()).radius * 2)
      const azimuth = THREE.MathUtils.degToRad(designSpec.camera.azimuth)
      const elevation = THREE.MathUtils.degToRad(designSpec.camera.elevation)
      camera.position.set(
        center.x + distance * Math.cos(elevation) * Math.sin(azimuth),
        center.y - distance * Math.cos(elevation) * Math.cos(azimuth),
        center.z + distance * Math.sin(elevation),
      )
      controls.target.copy(center)
      controls.update()
    }
    syncHighlight()
    if (ribbonGhost) updateRibbonGhostPlacement()
    hover.invalidate()
    render()
    return measurement.report
  }

  printController = createPrintController({
    scene, renderer, camera, controls, designRoot, activity, hover, solidMaterial, onPrintLayout,
    render, frame,
    getDesign: () => design,
    getDesignSpec: () => designSpec,
    getDesignUrl: () => designUrl,
    hasShape: () => shapeController.active,
    hasObjects: () => objects.size > 0,
    isClosed: () => closed,
    setVolume(volume) { clearVolume(); buildVolume(volume) },
    onBeforeOpen() { clearMotion(); syncHighlight(); showOverlay(false) },
    onOpenFailed() { highlightOverlay?.resume(); showMotion(); syncHighlight(); render() },
    onRestoreVolume() {
      highlightOverlay?.resume()
      showOverlay(highlightVisible)
      clearVolume()
      if (designVolume) buildVolume(designVolume)
      volumeKey = designVolume ? `${designVolume.x},${designVolume.y},${designVolume.z}` : 'none'
    },
  })

  shapeController = createShapeController({
    designRoot, activity, hover, track, clearMotion, syncHighlight, render,
    getDesign: () => design,
    isClosed: () => closed,
    isPrintActive: () => printController.active,
    clearPrint: () => printController.clear(),
    isHighlightVisible: () => highlightVisible,
    onCleared() { showMotion(); syncHighlight(); render() },
  })

  observer = new ResizeObserver(() => {
    const { width, height } = element.getBoundingClientRect()
    if (width <= 0 || height <= 0) return
    renderer.setSize(width, height)
    hover.invalidate()
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    // The first frame needs the real aspect ratio, which only exists after a resize.
    if (!framed && (objects.size > 0 || design !== null)) { framed = true; frame() }
    render()
  })
  observer.observe(element)
  if (typeof MutationObserver === 'function' && document.body) {
    themeObserver = new MutationObserver(syncThemeColors)
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
  }
  controls.addEventListener('change', cameraChanged)
  renderer.domElement.addEventListener('webglcontextlost', lost)

  return {
    /** Set the visible work phase and stop any in-flight placement drag before locking edits. */
    setActivity(mode) {
      if (mode !== 'idle') printController.cancelDrag()
      activity.setMode(mode)
    },
    /** Apply or clear the grounded 3D diagnostic overlay (violating bodies, X-ray, pose, removal ghost). */
    setDiagnostic(spec) {
      diagnosticSpec = spec ?? null
      const nextPose = resolveDiagnosticPose(diagnosticSpec)
      const poseChanged = JSON.stringify(diagnosticPoseValues) !== JSON.stringify(nextPose)
      diagnosticPoseValues = nextPose
      if (poseChanged) {
        showMotion()
        syncHighlight()
      }
      syncDiagnosticVisuals()
      render()
    },
    /** Subscribe to the projected viewport coordinates of the active diagnostic contact beacon. */
    observeDiagnosticBeacon(draw) {
      const subscription = { draw }
      diagnosticBeaconOverlay = subscription
      drawDiagnosticBeacon()
      return () => {
        if (diagnosticBeaconOverlay === subscription) diagnosticBeaconOverlay = null
      }
    },
    /** Frame the camera on the localized contact region (or compact target bodies) without locking orbit controls. */
    focusDiagnostic() {
      if (closed || !design || !diagnosticResolved) return
      const activeRoot = motionPreview?.root ?? design.root
      const targetNames = new Set([
        ...diagnosticResolved.redParts,
        ...diagnosticResolved.amberParts,
        ...diagnosticResolved.probeParts,
        ...(diagnosticResolved.fadePart ? [diagnosticResolved.fadePart] : []),
      ])
      const targetBoxes = []
      const size = new THREE.Vector3()
      activeRoot.updateWorldMatrix(true, true)
      activeRoot.traverse(node => {
        if (!node.isMesh || !targetNames.has(node.name)) return
        const box = new THREE.Box3().setFromObject(node)
        if (!box.isEmpty()) targetBoxes.push({ box, diag: box.getSize(size).length() })
      })
      const bounds = new THREE.Box3()
      if (diagnosticResolved.contactWorldMm) {
        const smallestDiag = targetBoxes.reduce((min, item) => Math.min(min, item.diag), Infinity)
        const focusRadius = Number.isFinite(smallestDiag)
          ? THREE.MathUtils.clamp(smallestDiag * 0.75, 14, 34)
          : 20
        const pad = new THREE.Vector3(focusRadius, focusRadius, focusRadius)
        bounds.set(
          diagnosticResolved.contactWorldMm.clone().sub(pad),
          diagnosticResolved.contactWorldMm.clone().add(pad),
        )
        // Include compact mating parts, but skip huge enclosing bodies (like a frame) that would zoom out too far.
        for (const item of targetBoxes) {
          if (item.diag <= focusRadius * 2.4) bounds.union(item.box)
        }
        if (diagnosticGhost?.visible) {
          const ghostBox = new THREE.Box3().setFromObject(diagnosticGhost)
          if (!ghostBox.isEmpty() && ghostBox.getSize(size).length() <= focusRadius * 2.4) bounds.union(ghostBox)
        }
      } else {
        for (const item of targetBoxes) bounds.union(item.box)
        if (diagnosticGhost?.visible) bounds.expandByObject(diagnosticGhost)
      }
      if (bounds.isEmpty()) return
      const sphere = bounds.getBoundingSphere(new THREE.Sphere())
      const radius = Math.max(sphere.radius, 12)
      const vertical = camera.fov * Math.PI / 180
      const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * camera.aspect)
      const distance = radius / Math.sin(Math.min(vertical, horizontal) / 2) * 1.45
      const dir = camera.position.clone().sub(controls.target)
      if (dir.lengthSq() < 1e-4) dir.set(1, -1, 0.8)
      dir.setLength(distance)
      camera.position.copy(sphere.center).add(dir)
      controls.target.copy(sphere.center)
      controls.update()
      render()
    },
    /** Enter a print-only preview; an absent saved layout creates deterministic placement. */
    openPrintLayout: (saved, options) => printController.open(saved, options),
    closePrintLayout() { printController.clear(); showMotion(); syncHighlight(); syncDiagnosticVisuals(); render() },
    printLayoutState: printController.snapshot,
    selectPrintPart: printController.selectPart,
    selectPrintPlate: printController.selectPlate,
    editPrintPart: printController.editPart,
    rearrangePrintParts: printController.rearrange,
    undoPrintLayout: printController.undo,
    exportPrintPlate: printController.exportPlate,
    /** Effective parameters of the successfully loaded model, including defaults. */
    modelParameters() { return { ...design?.parameters } },
    /** Lightweight assembly connection and coupling metadata for diagnostic summaries. */
    assemblyMetadata() {
      const assembly = design?.robot?.assembly
      if (!assembly) return null
      return {
        root: assembly.root,
        connections: (assembly.connections ?? []).map(item => ({
          id: item.id,
          parent: item.parent,
          child: item.child,
          kind: item.kind,
        })),
        couplings: (assembly.couplings ?? []).map(item => ({
          id: item.id,
          kind: item.kind,
          driver: item.driver,
          follower: item.follower,
          ...(item.pinPart ? { pinPart: item.pinPart } : {}),
          ...(item.slotPart ? { slotPart: item.slotPart } : {}),
          ...(item.partA ? { partA: item.partA } : {}),
          ...(item.partB ? { partB: item.partB } : {}),
        })),
      }
    },
    /** Movement is a local pose; it never changes saved parameters or validation inputs. */
    motionControls() { return motion ? { ...motion, id: designUrl } : null },
    /**
     * Publish handle positions in viewport percentages and viewport width in CSS pixels.
     * @param {string} id Loaded design URL.
     * @param {Function} draw Receives handle positions and viewport width.
     * @param {Function} [onCanvasClick] Receives a canvas click after the gesture ends.
     * @returns {Function} Dispose the subscription.
     */
    observeMotionAnchors(id, draw, onCanvasClick) {
      const subscription = { id, draw, onCanvasClick }
      motionOverlay = subscription
      drawMotionOverlay()
      return () => {
        if (motionOverlay !== subscription) return
        motionOverlay = null
        motionProjection.owner = null
      }
    },
    /** Return the physical display unit for an active movement axis. */
    motionUnit(key) { return design?.motionUnit?.(key) },
    updateMotion(values, { id = designUrl, deferDraw = false } = {}) {
      if (activity.mode !== 'idle' || id !== designUrl || !motion || shapeController.active || printController.active) return false
      const next = controlValues(motion, values), previous = motion.values
      const previousDiagnosticPose = diagnosticPoseValues
      const currentPins = hover.pins()
      const savedPins = currentPins.map(pin => ({
        pin,
        saved: pin?.object && (motionPreview?.savedHit(pin.object, pin.point)
          ?? { node: pin.object, point: designRoot.worldToLocal(pin.point.clone()) }),
      }))
      diagnosticPoseValues = null
      motion.values = next
      try { showMotion() } catch (error) { motion.values = previous; diagnosticPoseValues = previousDiagnosticPose; throw error }
      poses.delete(designSpec.path); poses.set(designSpec.path, { values: { ...next }, identity: design.poseIdentity ?? null })
      if (poses.size > 32) poses.delete(poses.keys().next().value)
      const nextPins = savedPins.map(({ pin, saved }) => {
        const relocated = saved && (motionPreview
          ? motionPreview.posedHit(saved.node, saved.point)
          : { object: saved.node, point: designRoot.localToWorld(saved.point) })
        return relocated ? { ...pin, ...relocated } : pin?.named && !pin.object ? pin : null
      }).filter(Boolean)
      hover.replacePins(nextPins)
      if (nextPins.length) updateNamedHit(nextPins.at(-1), nextPins)
      syncHighlight()
      if (!deferDraw) render()
      else if (motionFrame === null) motionFrame = requestAnimationFrame(() => { motionFrame = null; render() })
      return true
    },
    applyShape: shapeController.apply,
    updateShape: shapeController.update,
    shapeMetrics: shapeController.metrics,
    /** The highlight drawn by the visible viewport, or null when it cannot be acknowledged. */
    renderedHighlight() {
      return !closed && !printController.active && !document.hidden && highlightVisible && designUrl === designSpec?.url
        && (!namedAgent || namedAgent.root.visible) ? highlightId : null
    },
    /** Report a deliberate overlay suppression so the host can settle the request. */
    highlightBlockedBy() {
      if (printController.active) return 'print_layout'
      if (!highlightVisible) return 'highlight_hidden'
      if (designSpec?.highlight?.regionId && (!namedAgent || shapeController.active)) return 'region_unavailable'
      return null
    },
    /** Capture a pinned selection (or multi-pin set) or sample hover in a visible viewer. */
    captureCursor() {
      if (closed) return { status: 'viewer_unavailable', reason: 'viewer_closed' }
      if (shapeController.active) return { status: 'viewer_unavailable', reason: 'temporary_edit' }
      if (printController.active) return { status: 'viewer_unavailable', reason: 'print_layout' }
      const hidden = document.hidden
      if (design && designUrl !== designSpec?.url) return { status: 'stale_view' }
      const pinnedHits = hover.pins()
      const hit = pinnedHits.length ? pinnedHits.at(-1) : hover.snapshot({ pinnedOnly: hidden })
      if (!hit) return hidden ? { status: 'viewer_unavailable', reason: 'viewer_hidden' } : { status: 'no_hit' }
      const designIdentity = design ? {
        path: designSpec.path, revision: designSpec.revision, url: designUrl, transform: designSpec.transform,
      } : null

      const describeHit = target => {
        const named = target.named ? {
          id: target.named.region.id,
          name: target.named.region.name,
          kind: target.named.region.location.kind,
          path: target.named.path.map(({ id, name }) => ({ id, name })),
        } : undefined
        let objectId = null, path = [], faceIndex = null, selection, modelLocalPoint = null, modelLocalBlob = null
        let surfaceNormal, brepFace, savedNode = null, inDesign = false
        if (target.object) {
          const savedHit = motionPreview?.savedHit(target.object, target.point)
          savedNode = savedHit?.node ?? target.object
          let object = savedNode
          while (object && object !== designRoot && object !== scene) {
            if (!object.userData.rumiCoordinateFrame) path.unshift(object.name || `child[${object.parent ? object.parent.children.indexOf(object) : 0}]`)
            for (const [id, entry] of objects) if (entry.mesh === object) objectId = id
            object = object.parent
          }
          faceIndex = target.faceIndex
          selection = { partPath: path, surfaceId: target.surfaceId, mode: ['patch', 'surface', 'part', 'edge', 'named'][target.mode] }
          if (object === designRoot) {
            inDesign = true
            const center = savedHit ? savedHit.point.toArray() : designRoot.worldToLocal(target.point.clone()).toArray()
            const radius = target.radius / Math.abs(designRoot.getWorldScale(new THREE.Vector3()).x)
            modelLocalPoint = center
            modelLocalBlob = { center, radii: [radius, radius, radius], rotationDegrees: [0, 0, 0] }
            surfaceNormal = triangleModelLocalNormal(savedNode, designRoot, target.faceIndex) ?? undefined
            brepFace = brepFaceForTriangle(savedNode, target.faceIndex) ?? undefined
          }
        } else if (named) {
          modelLocalPoint = designRoot.worldToLocal(target.point.clone()).toArray()
        }
        const subRegion = target.subRegion ? {
          address: target.subRegion.address,
          label: target.subRegion.label,
          level: target.subRegion.level,
          depth: target.subRegion.depth,
          boundsMm: target.subRegion.boundsMm,
          centerMm: target.subRegion.centerMm,
          sizeMm: target.subRegion.sizeMm,
          normal: target.subRegion.normal,
          uAxis: target.subRegion.uAxis,
          vAxis: target.subRegion.vAxis,
          ...(target.subRegion.brepFace ? { brepFace: target.subRegion.brepFace } : {}),
        } : undefined
        return {
          hit: target, savedNode, inDesign, objectId, path, faceIndex, selection,
          modelLocalPoint, modelLocalBlob, surfaceNormal, brepFace, named, subRegion,
        }
      }

      const primary = describeHit(hit)
      let mesh = { meshUnavailable: 'unsupported_model' }
      let pins
      if (pinnedHits.length > 1) {
        const described = pinnedHits.map(describeHit)
        pins = described.map((item, idx) => ({
          index: idx + 1,
          partPath: item.path,
          faceIndex: item.faceIndex,
          modelLocalPoint: item.modelLocalPoint,
          ...(item.surfaceNormal ? { surfaceNormal: item.surfaceNormal } : {}),
          ...(item.brepFace ? { brepFace: item.brepFace } : {}),
          ...(item.named ? { namedRegion: item.named } : {}),
          ...(item.subRegion ? { subRegion: item.subRegion } : {}),
        }))
        const meshEntries = described
          .filter(item => item.inDesign && item.selection)
          .map(item => ({ hit: item.hit, savedNode: item.savedNode, mode: item.selection.mode }))
        if (meshEntries.length) {
          try { mesh = combinedCursorMeshSnapshot(meshEntries, designRoot) }
          catch (error) { mesh = { meshUnavailable: 'geometry_unavailable' }; console.warn('Cursor mesh extraction failed', error) }
        } else if (primary.named) {
          mesh = { meshUnavailable: 'empty_selection' }
        }
      } else if (primary.inDesign && primary.selection) {
        try { mesh = cursorMeshSnapshot(hit, primary.savedNode, designRoot, primary.selection.mode) }
        catch (error) { mesh = { meshUnavailable: 'geometry_unavailable' }; console.warn('Cursor mesh extraction failed', error) }
      } else if (primary.named && !primary.hit.object) {
        mesh = { meshUnavailable: 'empty_selection' }
      }

      const region = {
        objectId: primary.objectId, partPath: primary.path, faceIndex: primary.faceIndex,
        worldPoint: hit.point.toArray(), worldRadius: hit.radius,
        modelLocalPoint: primary.modelLocalPoint, modelLocalBlob: primary.modelLocalBlob,
        ...(primary.surfaceNormal ? { surfaceNormal: primary.surfaceNormal } : {}),
        ...(primary.brepFace ? { brepFace: primary.brepFace } : {}),
        ...(primary.selection ? { selection: primary.selection } : {}),
        ...(primary.named ? { namedRegion: primary.named } : {}),
        ...(primary.subRegion ? { subRegion: primary.subRegion } : {}),
      }
      const size = renderer.getSize(new THREE.Vector2())
      const ratio = renderer.getPixelRatio()
      const longest = Math.max(size.x, size.y, 1)
      const resolution = Math.min(1600, longest * 2)
      let image
      const ghostVisible = ribbonGhost?.group.visible ?? false
      const mirrorVisible = ribbonGhostMirror?.visible ?? false
      try {
        if (ribbonGhost) ribbonGhost.group.visible = false
        if (ribbonGhostMirror) ribbonGhostMirror.visible = false
        ribbonMountVisuals?.setVisible(false)
        updateNamedVisuals()
        renderer.setPixelRatio(1)
        for (const limit of new Set([resolution, Math.min(resolution, 960), Math.min(resolution, 640)])) {
          const factor = limit / longest
          renderer.setSize(Math.max(1, Math.round(size.x * factor)), Math.max(1, Math.round(size.y * factor)), false)
          renderer.render(scene, camera)
          image = renderer.domElement.toDataURL('image/png')
          if (image.length <= MAX_CURSOR_IMAGE_CHARS) break
        }
      } finally {
        if (ribbonGhost) ribbonGhost.group.visible = ghostVisible
        if (ribbonGhostMirror) ribbonGhostMirror.visible = mirrorVisible
        ribbonMountVisuals?.setVisible(highlightVisible && !printController.active && !shapeController.active && Boolean(ribbonGhost))
        renderer.setPixelRatio(ratio)
        renderer.setSize(size.x, size.y, false)
        render()
      }
      if (image.length > MAX_CURSOR_IMAGE_CHARS) return { status: 'capture_failed' }
      return {
        status: 'captured', capturedAt: new Date().toISOString(),
        identity: { sceneRevision, design: designIdentity },
        region,
        ...(pins ? { pins } : {}),
        camera: { position: camera.position.toArray(), target: controls.target.toArray(), up: camera.up.toArray(), fov: camera.getEffectiveFOV(), aspect: camera.aspect },
        image, ...mesh,
      }
    },
    /** Change the cursor scope at the pinned point or the next pointer hit. */
    setCursorMode(mode) { hover.setMode(mode) },
    /** Report surface selectors that could not be drawn for the loaded map. */
    regionResolution() {
      return {
        key: namedMap?.key ?? null,
        unresolvedIds: namedMap?.regions.filter(region => region.location.kind === 'surface' && !namedIndex?.get(region.id)).map(region => region.id) ?? [],
      }
    },
    /** Compute model-local millimetre bounding boxes and moving flags for all named regions (or fallback sides). */
    regionSummaries() {
      if (closed) return null
      const moving = new Set()
      const connections = design?.robot?.assembly?.connections ?? []
      const childrenByParent = new Map()
      for (const conn of connections) {
        if (!childrenByParent.has(conn.parent)) childrenByParent.set(conn.parent, [])
        childrenByParent.get(conn.parent).push(conn.child)
      }
      const markMoving = name => {
        if (!name || moving.has(name)) return
        moving.add(name)
        for (const child of childrenByParent.get(name) ?? []) markMoving(child)
      }
      for (const conn of connections) {
        if (conn.kind !== 'fixed') markMoving(conn.child)
      }
      if (namedIndex) {
        const summarized = namedIndex.summarize(moving)
        if (summarized) {
          const { frontAxis, surfaces } = extractMountingSurfaces({
            root: design.root,
            placement: designRoot,
            movingMeshNames: moving,
            modelBounds: summarized.boundsMm,
            regions: summarized.regions,
            namedEntries: namedIndex.entries(),
          })
          return { ...summarized, ...(frontAxis ? { frontAxis } : {}), surfaces }
        }
      }
      if (!design) return null
      designRoot.updateWorldMatrix(true, true)
      const inv = designRoot.matrixWorld.clone().invert()
      const box = new THREE.Box3()
      const mat = new THREE.Matrix4()
      const pt = new THREE.Vector3()
      design.root.traverse(node => {
        if (!node.isMesh) return
        const pos = node.geometry?.getAttribute('position')
        if (!pos) return
        mat.multiplyMatrices(inv, node.matrixWorld)
        for (let i = 0; i < pos.count; i++) {
          pt.fromBufferAttribute(pos, i).applyMatrix4(mat)
          box.expandByPoint(pt)
        }
      })
      if (box.isEmpty()) return null
      const r1 = v => Math.round(v * 10) / 10
      const min = [r1(box.min.x), r1(box.min.y), r1(box.min.z)]
      const max = [r1(box.max.x), r1(box.max.y), r1(box.max.z)]
      const cx = r1((min[0] + max[0]) * 0.5)
      const cy = r1((min[1] + max[1]) * 0.5)
      const cz = r1((min[2] + max[2]) * 0.5)
      const sx = r1(max[0] - min[0]), sy = r1(max[1] - min[1]), sz = r1(max[2] - min[2])
      const fallbackRegions = [
        { id: '__top__', name: 'Top', centerMm: [cx, cy, max[2]], sizeMm: [sx, sy, Math.max(4, r1(sz * 0.2))], minMm: [min[0], min[1], r1(max[2] - sz * 0.2)], maxMm: [max[0], max[1], max[2]], normal: [0, 0, 1] },
        { id: '__front__', name: 'Front', centerMm: [cx, min[1], cz], sizeMm: [sx, Math.max(4, r1(sy * 0.2)), sz], minMm: [min[0], min[1], min[2]], maxMm: [max[0], r1(min[1] + sy * 0.2), max[2]], normal: [0, -1, 0] },
        { id: '__back__', name: 'Back', centerMm: [cx, max[1], cz], sizeMm: [sx, Math.max(4, r1(sy * 0.2)), sz], minMm: [min[0], r1(max[1] - sy * 0.2), min[2]], maxMm: [max[0], max[1], max[2]], normal: [0, 1, 0] },
        { id: '__left__', name: 'Left side', centerMm: [min[0], cy, cz], sizeMm: [Math.max(4, r1(sx * 0.2)), sy, sz], minMm: [min[0], min[1], min[2]], maxMm: [r1(min[0] + sx * 0.2), max[1], max[2]], normal: [-1, 0, 0] },
        { id: '__right__', name: 'Right side', centerMm: [max[0], cy, cz], sizeMm: [Math.max(4, r1(sx * 0.2)), sy, sz], minMm: [r1(max[0] - sx * 0.2), min[1], min[2]], maxMm: [max[0], max[1], max[2]], normal: [1, 0, 0] },
      ]
      const { frontAxis, surfaces } = extractMountingSurfaces({
        root: design.root,
        placement: designRoot,
        movingMeshNames: moving,
        modelBounds: { min, max },
        regions: fallbackRegions,
      })
      return {
        boundsMm: { min, max },
        ...(frontAxis ? { frontAxis } : {}),
        regions: fallbackRegions,
        surfaces,
      }
    },
    /** Reveal a named region for keyboard focus and retain its existing mouse or touch state. */
    setRegionFocused(focused) { regionFocused = focused; render() },
    /** Show or clear a translucent 3D shape-ribbon ghost anchored to a placement mount, pin, or above the model. */
    setRibbonGhost(spec, mount = null) {
      ribbonMount = mount
      clearRibbonGhost()
      if (spec && !closed) {
        if (namedCursor || mappedHit) updateNamedHit(null)
        ribbonGhost = buildRibbonPieceGroup(spec, { ghost: true, showMountWall: false })
        if (ribbonGhost) {
          ribbonGhost.group.name = 'Rumi shape ribbon ghost'
          ribbonGhost.group.renderOrder = 2
          scene.add(ribbonGhost.group)
          updateRibbonGhostPlacement()
        }
      } else {
        if (renderer.domElement.style?.cursor === 'pointer') renderer.domElement.style.cursor = ''
      }
      ribbonMountVisuals?.setVisible(highlightVisible && !printController.active && !shapeController.active && Boolean(ribbonGhost))
      render()
    },
    /** Render 3D flush on-mesh mounting pads for candidate shape ribbon placements. */
    setRibbonMounts(mounts, selectedMountId = null) {
      ribbonMountsList = Array.isArray(mounts) ? mounts : []
      ribbonSelectedMountId = selectedMountId ?? null
      ribbonMountVisuals?.setMounts(ribbonMountsList, ribbonSelectedMountId)
      ribbonMountVisuals?.setVisible(highlightVisible && !printController.active && !shapeController.active && Boolean(ribbonGhost) && ribbonMountsList.length > 0)
      if (ribbonGhost) {
        ribbonMount = activeOrHoveredMount()
        updateRibbonGhostPlacement()
      }
      render()
    },
    /** Subscribe to the projected viewport coordinates of whichever 3D mount pad is hovered. */
    observeRibbonMountLabel(draw) {
      const subscription = { draw }
      ribbonMountLabelOverlay = subscription
      drawRibbonMountLabel()
      return () => {
        if (ribbonMountLabelOverlay === subscription) ribbonMountLabelOverlay = null
      }
    },
    /** Register or clear callbacks for hovering/clicking 3D on-mesh mounting pads or custom model surfaces. */
    setRibbonMountHandlers(handlers) {
      ribbonMountHandlers = handlers && typeof handlers === 'object' ? handlers : null
      if (!ribbonMountHandlers) {
        pendingRibbonClick = false
        ribbonMountVisuals?.setHovered(null)
        if (renderer.domElement.style?.cursor === 'pointer') renderer.domElement.style.cursor = ''
      }
    },
    /** Set local presentation visibility without confirming the proposed region. */
    setHighlightVisible(visible) {
      highlightVisible = visible
      shapeController.setGuideVisible(visible && !designSpec?.analog?.frozen)
      showOverlay(visible)
      render()
    },
    /** Capture a studio-lit 1440 × 960 PNG using the loaded geometry and restore the interactive viewport. */
    thumbnail() {
      if (closed || shapeController.active || printController.active || (objects.size === 0 && !design)) return null
      const savedDiagPose = diagnosticPoseValues
      if (savedDiagPose) {
        diagnosticPoseValues = null
        showMotion()
      }
      try {
        const bounds = previewBounds()
        if (bounds.isEmpty()) return null
        return captureCoverThumbnail({
          bounds, scene, renderer, light, activity, hover, volumeNodes, namedCursor, showOverlay, highlightVisible, render,
        })
      } finally {
        if (savedDiagPose) {
          diagnosticPoseValues = savedDiagPose
          showMotion()
          syncHighlight()
          render()
        }
      }
    },
    async applyDesign(spec, volume) {
      if (closed) return null
      const mapChanged = designSpec?.regionMap?.key !== spec?.regionMap?.key
      if (designSpec?.url !== spec?.url || JSON.stringify(designSpec?.transform) !== JSON.stringify(spec?.transform)) {
        hover.clear()
      }
      if (printController.layout && (!spec || spec.url !== designUrl || printController.layout.identity !== printLayoutIdentity(spec, volume ?? printController.layout.volume))) {
        printController.clear(true)
      }
      designSpec = spec
      designVolume = volume
      if (mapChanged && hover.mode.value === 4) hover.clear()
      if (!spec) {
        generation++
        diagnosticPoseValues = null
        shapeController.clear(); clearMotion(); clearHighlight()
        if (design) { designRoot.remove(design.root); shapeController.clear(); disposeDesign(design) }
        measurement = null; design = null; motion = null; designUrl = null; requestedUrl = null; requestedRenderRequest = null
        updateNamedIndex()
        render()
        return null
      }
      if (designUrl === spec.url) return placeDesign()
      if (requestedUrl === spec.url && requestedRenderRequest === spec.renderRequest) return designPending
      syncHighlight()
      render()
      requestedUrl = spec.url
      requestedRenderRequest = spec.renderRequest
      const request = ++generation
      designPending = track((async () => {
        try {
          const artifact = await artifacts.resolve(spec)
          if (closed || request !== generation) return null
          const release = artifact.retain()
          let next
          try {
            next = await parseUsdModel(artifact.bytes)
            next = { ...next, parameters: { ...artifact.parameters, ...next.parameters }, generate: artifact.generate, release }
            const retained = poses.get(spec.path)
            next.motion = readMotion(next.motionDefinitions, next.parameters, retained?.identity === next.poseIdentity ? retained?.values ?? {} : {})
            placeMesh(next.positions, spec.transform)
          } catch (error) { if (next) { next.disposeMotion?.(); disposeModel(next.root) } release(); throw error }
          if (closed || request !== generation) { disposeDesign(next); return null }
          // Validate placement before replacing the last successful design.
          diagnosticPoseValues = null
          shapeController.clear(); clearMotion(); clearHighlight()
          if (design) {
            hover.clear()
            designRoot.remove(design.root); disposeDesign(design)
          }
          design = next
          motion = next.motion ?? null
          designUrl = spec.url
          designRoot.add(next.root)
          diagnosticPoseValues = resolveDiagnosticPose(diagnosticSpec)
          if (diagnosticPoseValues) showMotion()
          return placeDesign()
        } catch (error) {
          if (closed || request !== generation) return null
          throw error
        }
      })())
      return designPending
    },
    apply(view) {
      const request = ++sceneGeneration
      return track((async () => {
        if (closed) return
        const loaded = new Map()
        try {
          for (const spec of view.objects) {
            if (geometries.has(spec.datablockId) || loaded.has(spec.datablockId)) continue
            const model = await parseUsdModel(await generateStl(spec.positions))
            loaded.set(spec.datablockId, model)
            if (closed || request !== sceneGeneration) return
          }
          if (closed || request !== sceneGeneration) return
          for (const [id, model] of loaded) geometries.set(id, model)
          loaded.clear()
          if (sceneRevision !== view.revision) hover.clear()
          sceneRevision = view.revision
          const live = new Set()
          for (const spec of view.objects) {
            live.add(spec.id)
            const model = geometries.get(spec.datablockId)
            const material = spec.blocked ? blockedMaterial : solidMaterial
            let entry = objects.get(spec.id)
            if (!entry) {
              const mesh = new THREE.Group()
              mesh.matrixAutoUpdate = false; scene.add(mesh)
              entry = { mesh, datablockId: null }; objects.set(spec.id, entry)
            }
            const replace = entry.datablockId !== spec.datablockId
            const rebuildOverlay = !entry.overlay || entry.sourceMaterial !== material || replace
            if (rebuildOverlay) entry.overlay?.dispose()
            if (replace) {
              entry.mesh.clear(); entry.mesh.add(model.root.clone(true)); entry.datablockId = spec.datablockId
            }
            if (rebuildOverlay) {
              entry.mesh.traverse(node => { if (node.isMesh) node.material = material })
              entry.sourceMaterial = material
            }
            entry.mesh.matrix.fromArray(spec.matrix); entry.mesh.updateMatrixWorld(true)
            if (rebuildOverlay) entry.overlay = createHighlight(entry.mesh, { blobs: [] }, hover, activity.uniform, editPicker.active)
          }
          for (const [id, entry] of objects) {
            if (live.has(id)) continue
            entry.overlay.dispose(); scene.remove(entry.mesh); objects.delete(id)
          }
          const liveDatablocks = new Set([...objects.values()].map(entry => entry.datablockId))
          for (const [id, model] of geometries) {
            if (liveDatablocks.has(id)) continue
            disposeModel(model.root); geometries.delete(id)
          }
          const key = view.volume === null ? 'none' : `${view.volume.x},${view.volume.y},${view.volume.z}`
          if (!printController.active && key !== volumeKey) {
            clearVolume()
            if (view.volume !== null) buildVolume(view.volume)
            volumeKey = key
          }
          if (!framed && (objects.size > 0 || design !== null) && renderer.domElement.width > 0) { framed = true; frame() }
          render()
        } finally { for (const model of loaded.values()) disposeModel(model.root) }
      })())
    },
    dispose() {
      if (closed) return Promise.allSettled([...tasks])
      closed = true
      if (motionFrame !== null) cancelAnimationFrame(motionFrame)
      motionOverlay = null
      motionProjection.owner = null
      diagnosticBeaconOverlay = null
      diagnosticSpec = null
      diagnosticResolved = null
      diagnosticPoseValues = null
      clearDiagnosticGhost()
      ribbonMountLabelOverlay = null
      ribbonMountHandlers = null
      ribbonMountsList = []
      ribbonSelectedMountId = null
      ribbonMount = null
      ribbonMountVisuals?.dispose()
      ribbonMountVisuals = null
      activity.dispose()
      printController.dispose(); shapeController.clear(); clearMotion(); poses.clear()
      generation++
      hover.dispose()
      editPicker.dispose()
      updateNamedHit(null)
      namedIndex = null; namedMap = null; namedDesign = null
      clearHighlight()
      clearRibbonGhost()
      if (design) { shapeController.clear(); disposeDesign(design) }
      design = null
      measurement = null
      observer.disconnect()
      themeObserver?.disconnect()
      themeObserver = null
      controls.dispose()
      renderer.domElement.removeEventListener('webglcontextlost', lost)
      for (const entry of objects.values()) entry.overlay.dispose()
      for (const model of geometries.values()) disposeModel(model.root)
      geometries.clear()
      objects.clear()
      clearVolume()
      solidMaterial.dispose()
      blockedMaterial.dispose()
      environment.dispose()
      renderer.dispose()
      renderer.forceContextLoss()
      renderer.domElement.remove()
      return Promise.allSettled([...tasks, ...(!sharedArtifacts ? [artifacts.dispose()] : [])])
    },
  }
}
