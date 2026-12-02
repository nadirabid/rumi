/**
 * Single shared offscreen WebGL studio renderer for shape ribbon cards.
 * Avoids per-card WebGL context creation and drives hover/selected turntables at 60 fps.
 */
import * as THREE from 'three'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { VIEWER_PALETTE } from '../palette.js'
import { buildRibbonPieceGroup } from './geometry.js'

const RENDER_WIDTH = 224
const RENDER_HEIGHT = 160

/**
 * Create a lazy-initialized studio thumbnail/turntable renderer shared across all ribbon cards.
 * @returns {object} Card rendering and disposal controls.
 */
export function createRibbonRenderer() {
  let renderer = null
  let scene = null
  let camera = null
  let environment = null
  let disposed = false
  const cache = new Map()

  function ensure() {
    if (disposed) return false
    if (renderer) return true
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
      renderer.setPixelRatio(1)
      renderer.setSize(RENDER_WIDTH, RENDER_HEIGHT, false)
      scene = new THREE.Scene()
      camera = new THREE.PerspectiveCamera(34, RENDER_WIDTH / RENDER_HEIGHT, 0.1, 100)
      camera.up.set(0, 0, 1)
      const pmrem = new THREE.PMREMGenerator(renderer)
      const room = new RoomEnvironment()
      environment = pmrem.fromScene(room, 0.04)
      room.dispose()
      pmrem.dispose()
      scene.environment = environment.texture
      scene.environmentRotation.x = Math.PI / 2
      scene.environmentIntensity = 0.78
      const key = new THREE.DirectionalLight(0xffffff, 0.55)
      key.position.set(-0.6, 0.8, 0.5)
      camera.add(key)
      scene.add(camera)
      return true
    } catch (_noWebgl) {
      renderer = null
      return false
    }
  }

  function resolveEntry(key, spec, selected) {
    const cacheKey = `${key}:${selected ? '1' : '0'}`
    let entry = cache.get(cacheKey)
    if (entry) return entry
    const built = buildRibbonPieceGroup(spec, {
      solidColor: selected ? VIEWER_PALETTE.ribbonSelected : VIEWER_PALETTE.ribbonSolid,
      showMountWall: true,
    })
    if (!built) return null
    const center = built.bounds.getCenter(new THREE.Vector3())
    const sphere = built.bounds.getBoundingSphere(new THREE.Sphere())
    const radius = Math.max(sphere.radius, 0.35)
    built.group.position.copy(center).negate()
    entry = { ...built, radius }
    cache.set(cacheKey, entry)
    while (cache.size > 24) {
      const oldest = cache.keys().next().value
      cache.get(oldest)?.dispose()
      cache.delete(oldest)
    }
    return entry
  }

  return {
    /**
     * Draw one ribbon piece into a target 2D canvas at the requested turntable azimuth.
     * @param {HTMLCanvasElement} target Destination card canvas.
     * @param {string} key Stable piece cache key.
     * @param {object} spec Normalized card spec.
     * @param {{ yaw?: number, selected?: boolean }} [options] Turntable angle and accent state.
     * @returns {boolean} True when WebGL drew into the target canvas.
     */
    draw(target, key, spec, { yaw = -0.62, selected = false } = {}) {
      if (!target || !ensure()) return false
      const entry = resolveEntry(key, spec, selected)
      if (!entry) return false
      const dist = entry.radius * 3.15
      const elev = 0.44
      // Mount-local meshes project outward toward +Y, so view from the +Y front 3/4 side.
      const effectiveYaw = entry.space === 'mount_mm' ? yaw + Math.PI : yaw
      camera.near = Math.max(0.05, dist * 0.02)
      camera.far = Math.max(100, dist * 12)
      camera.updateProjectionMatrix()
      camera.position.set(
        dist * Math.cos(elev) * Math.sin(effectiveYaw),
        -dist * Math.cos(elev) * Math.cos(effectiveYaw),
        dist * Math.sin(elev),
      )
      camera.lookAt(0, 0, 0)
      scene.add(entry.group)
      try {
        renderer.clear()
        renderer.render(scene, camera)
      } finally {
        scene.remove(entry.group)
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const w = Math.max(1, Math.round((target.clientWidth || 96) * dpr))
      const h = Math.max(1, Math.round((target.clientHeight || 76) * dpr))
      if (target.width !== w || target.height !== h) { target.width = w; target.height = h }
      const ctx2d = target.getContext('2d')
      if (!ctx2d) return false
      ctx2d.clearRect(0, 0, w, h)
      ctx2d.drawImage(renderer.domElement, 0, 0, w, h)
      return true
    },
    clearCache() {
      for (const entry of cache.values()) entry.dispose()
      cache.clear()
    },
    dispose() {
      disposed = true
      this.clearCache()
      environment?.dispose()
      environment = null
      renderer?.dispose()
      renderer = null
      scene = null
      camera = null
    },
  }
}
