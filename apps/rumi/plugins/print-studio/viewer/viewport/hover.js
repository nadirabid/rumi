/** Viewport-local Gaussian hover and pinned selection; neither changes scene or session data. */
import * as THREE from 'three'
import { createSurfaceIndex } from './surfaces.js'

const CLICK_SLOP = 4
const MAX_PINS = 8

/**
 * Track the nearest visible model surface and let primary clicks pin and release it.
 * Shift-click appends additional pins (up to 8) for multi-point addressing.
 * @param {HTMLCanvasElement} canvas - Pointer event target.
 * @param {THREE.PerspectiveCamera} camera - Interactive camera.
 * @param {() => THREE.Object3D[]} roots - Current model roots, excluding printer guides.
 * @param {() => void} render - Draw after the hover uniform changes.
 * @param {Function} [onMode] Receives the scope selected in the viewer.
 * @param {Function} [pickPreview] Picks edited geometry. Returns null for a miss or undefined to use the CPU surface index.
 * @param {Function} [onPoint] Receives the current visible hit, ray, whether pinned, and all active pins.
 * @param {Function} [onClick] Called for a completed primary click, including a click on empty canvas.
 * @param {Function} [pickNamed] Resolves a named feature from the visible model and cursor ray.
 * @returns {object} Shared sphere uniform, invalidation, clearing and disposal controls.
 */
export function createHover(canvas, camera, roots, render, onMode = () => {}, pickPreview, onPoint = () => {}, onClick = () => {}, pickNamed) {
  const sphere = { value: new THREE.Vector4(0, 0, 0, 0) }
  const pointer = new THREE.Vector2()
  const local = new THREE.Vector3()
  const raycaster = new THREE.Raycaster()
  const meshes = [], indexes = new WeakMap()
  const mesh = { value: -1 }, surface = { value: -1 }, mode = { value: 0 }
  const inverse = new THREE.Matrix4(), ray = new THREE.Ray()
  let pending = null, inside = false, closed = false
  let clientX = 0, clientY = 0, pinnedList = [], press = null
  const primaryPin = () => pinnedList.at(-1) ?? null

  function show(hit) {
    if (hit && !hit.named) {
      sphere.value.set(hit.point.x, hit.point.y, hit.point.z, hit.radius)
      mesh.value = hit.object.id
      surface.value = hit.surfaceId
    } else sphere.value.w = 0
  }

  function cancelUpdate() {
    if (pending !== null) cancelAnimationFrame(pending)
    pending = null
  }

  function pickSavedSurface() {
    meshes.length = 0
    for (const root of roots()) {
      root.updateWorldMatrix(true, true)
      root.traverseVisible(node => { if (node.isMesh) meshes.push(node) })
    }
    let hit = null, distance = Infinity
    for (const node of meshes) {
      let spatial = node.geometry.userData.rumiSurfaceIndex ?? indexes.get(node.geometry)
      if (!spatial) { spatial = createSurfaceIndex(node.geometry); indexes.set(node.geometry, spatial) }
      ray.copy(raycaster.ray).applyMatrix4(inverse.copy(node.matrixWorld).invert())
      const picked = spatial.pick(ray, node.material)
      if (!picked) continue
      picked.point.applyMatrix4(node.matrixWorld)
      const nextDistance = camera.position.distanceToSquared(picked.point)
      if (nextDistance < distance) {
        distance = nextDistance
        hit = { ...picked, object: node, surfaceId: spatial.surface(picked.faceIndex) }
      }
    }
    return hit
  }

  function update(pin = false, { append = false } = {}) {
    pending = null
    if (closed || !inside || (pinnedList.length > 0 && !append)) return null
    const rect = canvas.getBoundingClientRect()
    let target = null
    if (rect.width > 0 && rect.height > 0 && clientX >= rect.left && clientX <= rect.left + rect.width
      && clientY >= rect.top && clientY <= rect.top + rect.height) {
      pointer.set((clientX - rect.left) / rect.width * 2 - 1, 1 - (clientY - rect.top) / rect.height * 2)
      camera.updateWorldMatrix(true, false)
      raycaster.setFromCamera(pointer, camera)
      const previewHit = pickPreview?.(pointer, raycaster.ray)
      let hit = previewHit === undefined ? pickSavedSurface() : previewHit
      const pixelScale = 2 * Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV()) / 2) / rect.height
      if (mode.value === 4) hit = pickNamed?.(hit, raycaster.ray, pixelScale)
      if (hit) {
        const depth = -local.copy(hit.point).applyMatrix4(camera.matrixWorldInverse).z
        // A 60 CSS-pixel nominal radius remains usable across model scales and zoom levels.
        target = { ...hit, radius: 60 * depth * pixelScale, mode: mode.value }
      }
    }
    if (pin) {
      if (append) {
        if (target && pinnedList.length < MAX_PINS) pinnedList = [...pinnedList, target]
      } else {
        pinnedList = target ? [target] : []
      }
    }
    const active = pinnedList.length > 0 ? primaryPin() : target
    show(active)
    onPoint(active, raycaster.ray, pinnedList.length > 0, pinnedList)
    render()
    return active
  }
  function invalidate() {
    if (closed || !inside || pinnedList.length > 0) return false
    if (pending === null) pending = requestAnimationFrame(() => update())
    return true
  }
  function moved(event) {
    return Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_SLOP
  }
  function move(event) {
    if (press && press.id === event.pointerId && moved(event)) press = null
    if (event.pointerType === 'touch' || pinnedList.length > 0) return
    clientX = event.clientX; clientY = event.clientY
    inside = true
    invalidate()
  }
  function down(event) {
    press = event.isPrimary && event.button === 0 ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null
  }
  function up(event) {
    if (!press || press.id !== event.pointerId) return
    const click = event.button === 0 && !moved(event)
    press = null
    if (!click) return
    onClick()
    if (event.shiftKey) {
      cancelUpdate()
      clientX = event.clientX; clientY = event.clientY
      inside = true
      update(true, { append: true })
      return
    }
    const release = pinnedList.length > 0
    pinnedList = []
    cancelUpdate()
    clientX = event.clientX; clientY = event.clientY
    inside = true
    if (release && event.pointerType === 'touch') leave()
    else update(!release)
  }
  function lostCapture(event) {
    if (press?.id === event.pointerId) press = null
  }
  function leave() {
    inside = false
    press = null
    cancelUpdate()
    if (pinnedList.length > 0) return
    show(null)
    onPoint(null, undefined, false, [])
    if (!closed) render()
  }
  function clear() {
    pinnedList = []
    leave()
  }
  const visibility = () => { if (document.hidden) leave() }
  canvas.addEventListener('pointerdown', down)
  canvas.addEventListener('pointermove', move)
  canvas.addEventListener('pointerup', up)
  canvas.addEventListener('pointerleave', leave)
  canvas.addEventListener('pointercancel', leave)
  canvas.addEventListener('lostpointercapture', lostCapture)
  window.addEventListener('blur', leave)
  document.addEventListener('visibilitychange', visibility)
  return {
    sphere, mesh, surface, mode, invalidate, clear,
    setMode(command) {
      const modes = { patch: 0, surface: 1, part: 2, edge: 3, named: 4 }
      if (!Object.hasOwn(modes, command)) return
      const changedNamedMode = mode.value !== modes[command] && (mode.value === 4 || command === 'named')
      mode.value = modes[command]
      onMode(command)
      if (changedNamedMode) {
        pinnedList = []
        cancelUpdate()
        show(null)
        onPoint(null, undefined, false, [])
        if (!invalidate()) render()
      } else if (pinnedList.length > 0) {
        pinnedList = pinnedList.map(hit => ({ ...hit, mode: mode.value }))
        show(primaryPin())
        render()
      } else invalidate()
    },
    /** Move an existing pin with its surface and discard the old live hover. */
    replacePin(hit) {
      cancelUpdate()
      inside = false
      press = null
      pinnedList = hit ? [hit] : []
      show(hit)
      onPoint(null, undefined, pinnedList.length > 0, pinnedList)
    },
    /** Move multiple existing pins with their surfaces and discard the old live hover. */
    replacePins(hits) {
      cancelUpdate()
      inside = false
      press = null
      pinnedList = (hits ?? []).filter(Boolean).slice(0, MAX_PINS)
      show(primaryPin())
      onPoint(null, undefined, pinnedList.length > 0, pinnedList)
    },
    pins() { return [...pinnedList] },
    snapshot({ pinnedOnly = false } = {}) {
      if (pinnedList.length > 0 || pinnedOnly) return primaryPin()
      cancelUpdate()
      return update()
    },
    dispose() {
      closed = true
      clear()
      canvas.removeEventListener('pointerdown', down)
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerup', up)
      canvas.removeEventListener('pointerleave', leave)
      canvas.removeEventListener('pointercancel', leave)
      canvas.removeEventListener('lostpointercapture', lostCapture)
      window.removeEventListener('blur', leave)
      document.removeEventListener('visibilitychange', visibility)
    },
  }
}
