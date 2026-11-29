/** Session-scoped, on-demand cursor captures; requests never reuse earlier pointer state. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, realpath, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeSelection } from './highlight.js'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { encodeStl, parseStl, STL_LIMITS } from './stl.js'
import { MAX_CURSOR_IMAGE_CHARS } from './image-limits.js'

const rendererUnavailableReasons = new Set(['viewer_not_open', 'viewer_closed', 'viewer_hidden', 'temporary_edit', 'movement_preview', 'print_layout'])
const meshUnavailableReasons = new Set(['unsupported_model', 'empty_selection', 'geometry_unavailable'])
const namedRegionKinds = new Set(['surface', 'curve', 'point'])
const brepFaceKinds = new Set(['plane', 'cylinder', 'cone', 'sphere', 'torus', 'freeform'])
const subRegionLevels = new Set(['facet', 'subcell'])
const regionIdPattern = /^[a-z0-9][a-z0-9-]{0,47}$/u
const regionNamePattern = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u
const subRegionAddressPattern = /^[a-z0-9][a-z0-9-]{0,47}\/[bs]\d+(?:\/(?:00|10|01|11|u0|u1|v0|v1)){0,8}$/u
const maxMeshBase64 = 4 * Math.ceil((84 + 50 * STL_LIMITS.maxTriangles) / 3)
const maxPins = 8
const finiteVector = x => Array.isArray(x) && x.length === 3 && x.every(n => Number.isFinite(n) && Math.abs(n) <= 1e9)

function normalizeBrepFace(value) {
  if (!value || typeof value !== 'object') throw new Error('Invalid B-Rep face metadata')
  if (!Number.isInteger(value.id) || value.id < 0 || value.id > STL_LIMITS.maxTriangles
    || !brepFaceKinds.has(value.kind)
    || !Number.isFinite(value.areaMm2) || value.areaMm2 <= 0 || value.areaMm2 > 1e12
    || !finiteVector(value.centerMm) || !finiteVector(value.normal)) {
    throw new Error('Invalid B-Rep face metadata')
  }
  const nLen = Math.hypot(value.normal[0], value.normal[1], value.normal[2])
  if (nLen < 0.5 || nLen > 1.5) throw new Error('Invalid B-Rep face metadata')
  let radiusMm
  if (value.radiusMm !== undefined) {
    if (!Number.isFinite(value.radiusMm) || value.radiusMm <= 0 || value.radiusMm > 1e9) throw new Error('Invalid B-Rep face metadata')
    radiusMm = value.radiusMm
  }
  return {
    id: value.id,
    kind: value.kind,
    areaMm2: value.areaMm2,
    centerMm: [...value.centerMm],
    normal: [...value.normal],
    ...(radiusMm !== undefined ? { radiusMm } : {}),
  }
}

function normalizeSubRegion(value) {
  if (!value || typeof value !== 'object') throw new Error('Invalid sub-region metadata')
  if (typeof value.address !== 'string' || value.address.length > 128 || !subRegionAddressPattern.test(value.address)) {
    throw new Error('Invalid sub-region metadata')
  }
  if (typeof value.label !== 'string') throw new Error('Invalid sub-region metadata')
  const label = value.label.trim()
  if (label !== value.label || ![...label].length || [...label].length > 160 || !regionNamePattern.test(label)) {
    throw new Error('Invalid sub-region metadata')
  }
  if (!subRegionLevels.has(value.level)
    || !Number.isInteger(value.depth) || value.depth < 0 || value.depth > 8
    || (value.level === 'facet' ? value.depth !== 0 : value.depth < 1)) {
    throw new Error('Invalid sub-region metadata')
  }
  if (!Array.isArray(value.boundsMm) || value.boundsMm.length !== 6
    || !value.boundsMm.every(n => Number.isFinite(n) && Math.abs(n) <= 1e9)
    || value.boundsMm[0] > value.boundsMm[3] || value.boundsMm[1] > value.boundsMm[4] || value.boundsMm[2] > value.boundsMm[5]) {
    throw new Error('Invalid sub-region metadata')
  }
  if (!finiteVector(value.centerMm) || !finiteVector(value.normal) || !finiteVector(value.uAxis) || !finiteVector(value.vAxis)
    || !Array.isArray(value.sizeMm) || value.sizeMm.length !== 2 || !value.sizeMm.every(n => Number.isFinite(n) && n >= 0 && n <= 1e9)) {
    throw new Error('Invalid sub-region metadata')
  }
  const brepFace = value.brepFace === undefined ? undefined : normalizeBrepFace(value.brepFace)
  return {
    address: value.address,
    label,
    level: value.level,
    depth: value.depth,
    boundsMm: [...value.boundsMm],
    centerMm: [...value.centerMm],
    sizeMm: [...value.sizeMm],
    normal: [...value.normal],
    uAxis: [...value.uAxis],
    vAxis: [...value.vAxis],
    ...(brepFace ? { brepFace } : {}),
  }
}

function normalizePin(value, expectedIndex, hasDesign) {
  if (!value || typeof value !== 'object' || value.index !== expectedIndex) throw new Error('Invalid cursor pin')
  const namedRegion = value.namedRegion === undefined ? undefined : normalizeNamedRegion(value.namedRegion)
  if (namedRegion && !hasDesign) throw new Error('Invalid cursor pin')
  const nonSurfaceNamed = Boolean(namedRegion && namedRegion.kind !== 'surface')
  if (!Array.isArray(value.partPath) || value.partPath.length > 128
    || !value.partPath.every(s => typeof s === 'string' && s.length <= 1000)
    || (nonSurfaceNamed ? value.faceIndex !== null : (!Number.isInteger(value.faceIndex) || value.faceIndex < 0))) {
    throw new Error('Invalid cursor pin')
  }
  if (value.modelLocalPoint !== null && !finiteVector(value.modelLocalPoint)) throw new Error('Invalid cursor pin')
  if (namedRegion && value.modelLocalPoint === null) throw new Error('Invalid cursor pin')
  const surfaceNormal = value.surfaceNormal === undefined ? undefined : (finiteVector(value.surfaceNormal) ? [...value.surfaceNormal] : null)
  if (surfaceNormal === null || (surfaceNormal && nonSurfaceNamed)) throw new Error('Invalid cursor pin')
  const brepFace = value.brepFace === undefined ? undefined : normalizeBrepFace(value.brepFace)
  if (brepFace && (!hasDesign || nonSurfaceNamed)) throw new Error('Invalid cursor pin')
  const subRegion = value.subRegion === undefined ? undefined : normalizeSubRegion(value.subRegion)
  if (subRegion && namedRegion?.kind !== 'surface') throw new Error('Invalid cursor pin')
  return {
    index: value.index,
    partPath: [...value.partPath],
    faceIndex: value.faceIndex,
    modelLocalPoint: value.modelLocalPoint === null ? null : [...value.modelLocalPoint],
    ...(surfaceNormal ? { surfaceNormal } : {}),
    ...(brepFace ? { brepFace } : {}),
    ...(namedRegion ? { namedRegion } : {}),
    ...(subRegion ? { subRegion } : {}),
  }
}

function normalizeRegionId(value) {
  if (typeof value !== 'string' || !regionIdPattern.test(value) || value === 'remainder') throw new Error('Invalid named region')
  return value
}

function normalizeRegionName(value) {
  if (typeof value !== 'string') throw new Error('Invalid named region')
  const trimmed = value.trim()
  if (trimmed !== value || ![...trimmed].length || [...trimmed].length > 64 || !regionNamePattern.test(trimmed)) {
    throw new Error('Invalid named region')
  }
  return trimmed
}

function normalizeNamedRegion(value) {
  if (!value || typeof value !== 'object') throw new Error('Invalid named region')
  const id = normalizeRegionId(value.id)
  const name = normalizeRegionName(value.name)
  if (!namedRegionKinds.has(value.kind)) throw new Error('Invalid named region')
  if (!Array.isArray(value.path) || value.path.length < 1 || value.path.length > 256) throw new Error('Invalid named region')
  if (value.kind !== 'surface' && value.path.length !== 1) throw new Error('Invalid named region')
  const seen = new Set()
  const path = value.path.map(item => {
    if (!item || typeof item !== 'object') throw new Error('Invalid named region')
    const itemId = normalizeRegionId(item.id)
    const itemName = normalizeRegionName(item.name)
    if (seen.has(itemId)) throw new Error('Invalid named region')
    seen.add(itemId)
    return { id: itemId, name: itemName }
  })
  const leaf = path.at(-1)
  if (leaf.id !== id || leaf.name !== name) throw new Error('Invalid named region')
  return { id, name, kind: value.kind, path }
}

/** Limit a cursor request to the existing image budget and one maximum-size binary STL. */
export const MAX_CURSOR_BODY_CHARS = MAX_CURSOR_IMAGE_CHARS + 100_000 + maxMeshBase64

function readMesh(value, hasSurfaceSelection) {
  if (value.meshStl === undefined) {
    if (value.meshUnavailable === undefined) return {}
    if (!meshUnavailableReasons.has(value.meshUnavailable)) throw new Error('Invalid cursor mesh status')
    return { meshUnavailable: value.meshUnavailable }
  }
  const encoded = value.meshStl
  if (!value.identity.design || !hasSurfaceSelection || value.meshUnavailable !== undefined
    || typeof encoded !== 'string' || encoded.length > maxMeshBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('Invalid cursor mesh')
  }
  const meshBytes = Buffer.from(encoded, 'base64')
  if (meshBytes.length < 84 || 84 + 50 * meshBytes.readUInt32LE(80) !== meshBytes.length) throw new Error('Invalid cursor mesh')
  parseStl(meshBytes)
  return { meshBytes }
}

/**
 * Save validated cursor triangles in the project so an agent can read or highlight them.
 * @param {string} cwd Local project directory.
 * @param {Buffer} bytes Validated binary STL in model-local millimetres, Z up.
 * @param {AbortSignal} signal Snapshot cancellation.
 * @returns {Promise<{path: string, triangleCount: number}>} Project-relative path of the completed file.
 */
export async function saveCursorMesh(cwd, bytes, signal) {
  const directory = await geometryDirectory(cwd, 'cursor-selections')
  signal.throwIfAborted()
  const filename = `${randomUUID()}.stl`
  const absolutePath = join(directory, filename)
  const file = await open(absolutePath, 'wx', 0o600)
  try {
    try { await file.writeFile(bytes, { signal }) }
    finally { await file.close() }
    signal.throwIfAborted()
  } catch (error) {
    await unlink(absolutePath)
    throw error
  }
  return { path: `.rumi/cursor-selections/${filename}`, triangleCount: bytes.readUInt32LE(80) }
}

async function geometryDirectory(cwd, subdirectory) {
  let directory = await realpath(cwd)
  for (const name of ['.rumi', subdirectory]) {
    directory = join(directory, name)
    try { await mkdir(directory, { mode: 0o700 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    if (await realpath(directory) !== directory) throw new Error('Geometry directory must stay inside the project')
  }
  return directory
}

/**
 * Save a content-addressed copy of a whole part in viewer triangle order.
 * @param {string} cwd Local project directory.
 * @param {Float32Array} positions Saved triangle vertices in model-local millimetres.
 * @param {AbortSignal} signal Tool cancellation.
 * @returns {Promise<object>} Project-relative binary STL path and triangle count.
 */
export async function saveAnalyzedMesh(cwd, positions, signal) {
  const directory = await geometryDirectory(cwd, 'surface-analysis')
  const bytes = Buffer.from(encodeStl(positions))
  const filename = `${createHash('sha256').update(bytes).digest('hex')}.stl`
  signal.throwIfAborted()
  await writeFileAtomic(join(directory, filename), bytes, { mode: 0o600 })
  return { path: `.rumi/surface-analysis/${filename}`, triangleCount: positions.length / 9 }
}

/**
 * Save an uncovered surface's exact part-local ranges when too large to return inline.
 * @param {string} cwd Local project directory.
 * @param {number[][]} faceRanges Half-open triangle index ranges.
 * @param {AbortSignal} signal Tool cancellation.
 * @returns {Promise<string>} Project-relative JSON file containing the range array.
 */
export async function saveAnalyzedRanges(cwd, faceRanges, signal) {
  const directory = await geometryDirectory(cwd, 'surface-analysis')
  const bytes = JSON.stringify(faceRanges)
  const filename = `${createHash('sha256').update(bytes).digest('hex')}.json`
  signal.throwIfAborted()
  await writeFileAtomic(join(directory, filename), bytes, { mode: 0o600 })
  signal.throwIfAborted()
  return `.rumi/surface-analysis/${filename}`
}

/**
 * Identify the geometry and placement a cursor region refers to.
 * @param {object} record - Viewer session record.
 * @returns {object} JSON identity shared with the rendered viewport.
 */
export function cursorIdentity(record) {
  const source = record.source?.state()
  return {
    sceneRevision: record.history.current().revision,
    design: source ? { path: source.path, revision: source.revision, url: source.url, transform: source.transform } : null,
  }
}

/**
 * Validate renderer JSON before it can become model-visible tool output.
 * @param {object} value - Untrusted snapshot response, excluding request id.
 * @returns {object} Validated snapshot; malformed responses throw without completing a request.
 */
export function validateCursorSnapshot(value) {
  if (!value || !['captured', 'no_hit', 'viewer_unavailable', 'stale_view', 'capture_failed'].includes(value.status)) throw new Error('Invalid cursor status')
  if (value.status === 'viewer_unavailable' && rendererUnavailableReasons.has(value.reason)) return { status: value.status, reason: value.reason }
  if (value.status !== 'captured') return { status: value.status }
  const vector = finiteVector
  const region = value.region
  if (typeof value.capturedAt !== 'string' || value.capturedAt.length > 40 || !Number.isFinite(Date.parse(value.capturedAt)) || !value.identity || !Number.isInteger(value.identity.sceneRevision)
    || !region) throw new Error('Invalid cursor region')
  const namedRegion = region.namedRegion === undefined ? undefined : normalizeNamedRegion(region.namedRegion)
  if (namedRegion && !value.identity.design) throw new Error('Invalid named region')
  const nonSurfaceNamed = Boolean(namedRegion && namedRegion.kind !== 'surface')
  if (!(region.objectId === null || typeof region.objectId === 'string')
    || !Array.isArray(region.partPath) || region.partPath.length > 128 || !region.partPath.every(s => typeof s === 'string' && s.length <= 1000)
    || (nonSurfaceNamed ? region.faceIndex !== null : (!Number.isInteger(region.faceIndex) || region.faceIndex < 0))
    || !vector(region.worldPoint)
    || !Number.isFinite(region.worldRadius) || region.worldRadius <= 0 || region.worldRadius > 1e9) throw new Error('Invalid cursor region')
  const blob = region.modelLocalBlob
  if (blob !== null && (!blob || !vector(blob.center) || !vector(blob.radii) || blob.radii.some(n => n <= 0) || !vector(blob.rotationDegrees))) throw new Error('Invalid model-local region')
  const modelLocalPoint = region.modelLocalPoint === undefined ? blob?.center ?? null : region.modelLocalPoint
  if (modelLocalPoint !== null && !vector(modelLocalPoint)) throw new Error('Invalid saved model point')
  const surfaceNormal = region.surfaceNormal === undefined ? undefined : (vector(region.surfaceNormal) ? [...region.surfaceNormal] : null)
  if (surfaceNormal === null || (surfaceNormal && nonSurfaceNamed)) throw new Error('Invalid cursor region')
  const brepFace = region.brepFace === undefined ? undefined : normalizeBrepFace(region.brepFace)
  if (brepFace && (!value.identity.design || nonSurfaceNamed)) throw new Error('Invalid B-Rep face metadata')
  const subRegion = region.subRegion === undefined ? undefined : normalizeSubRegion(region.subRegion)
  if (subRegion && namedRegion?.kind !== 'surface') throw new Error('Invalid sub-region metadata')
  const selection = region.selection === undefined ? undefined : normalizeSelection(region.selection)
  if (nonSurfaceNamed) {
    if (region.objectId !== null || region.partPath.length !== 0 || blob !== null || modelLocalPoint === null || selection !== undefined) {
      throw new Error('Invalid named region')
    }
  } else if (namedRegion) {
    if (region.objectId !== null || selection?.mode !== 'named' || modelLocalPoint === null) throw new Error('Invalid named region')
  } else if (selection?.mode === 'named') {
    throw new Error('Invalid named region')
  }
  let pins
  if (value.pins !== undefined) {
    if (!Array.isArray(value.pins) || value.pins.length < 2 || value.pins.length > maxPins) throw new Error('Invalid cursor pin')
    pins = value.pins.map((pin, idx) => normalizePin(pin, idx + 1, Boolean(value.identity.design)))
  }
  const hasSurfaceMesh = Boolean((selection && modelLocalPoint) || pins?.some(pin => pin.faceIndex !== null && pin.modelLocalPoint !== null))
  const mesh = readMesh(value, hasSurfaceMesh)
  const camera = value.camera
  if (!camera || !vector(camera.position) || !vector(camera.target) || !vector(camera.up)
    || !Number.isFinite(camera.fov) || camera.fov <= 0 || camera.fov >= 180
    || !Number.isFinite(camera.aspect) || camera.aspect <= 0) throw new Error('Invalid cursor camera')
  if (typeof value.image !== 'string' || value.image.length > MAX_CURSOR_IMAGE_CHARS
    || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value.image)) throw new Error('Invalid cursor image')
  return {
    status: 'captured', capturedAt: value.capturedAt, identity: value.identity,
    ...mesh,
    ...(pins ? { pins } : {}),
    region: {
      ...(selection ? { selection } : {}),
      ...(namedRegion ? { namedRegion } : {}),
      ...(subRegion ? { subRegion } : {}),
      ...(surfaceNormal ? { surfaceNormal } : {}),
      ...(brepFace ? { brepFace } : {}),
      objectId: region.objectId, partPath: [...region.partPath], faceIndex: region.faceIndex,
      worldPoint: region.worldPoint, worldRadius: region.worldRadius, modelLocalPoint,
      modelLocalBlob: blob === null ? null : { center: blob.center, radii: blob.radii, rotationDegrees: blob.rotationDegrees },
    },
    camera: { position: camera.position, target: camera.target, up: camera.up, fov: camera.fov, aspect: camera.aspect },
    image: value.image,
  }
}

/**
 * Own pending captures until reply, cancellation, timeout, eviction, or plugin disposal.
 * @param {Function} [onRequest] Wake the mounted viewer after admission; omitted leaves delivery to polling.
 * @returns {object} Request, delivery, lookup and disposal operations.
 */
export function createCursorRequests(onRequest = () => {}) {
  const pending = new Map()
  let closed = false
  return {
    request(sessionId, identity, signal) {
      signal.throwIfAborted()
      if (closed) return Promise.resolve({ status: 'viewer_unavailable', reason: 'viewer_closed' })
      if (pending.has(sessionId)) return Promise.resolve({ status: 'busy' })
      return new Promise(resolve => {
        const id = randomUUID()
        const finish = value => {
          clearTimeout(timer)
          signal.removeEventListener('abort', abort)
          pending.delete(sessionId)
          resolve(value)
        }
        const abort = () => finish({ status: 'cancelled' })
        const timer = setTimeout(() => finish({ status: 'viewer_unavailable', reason: 'response_timeout' }), 8000)
        pending.set(sessionId, { id, identity, finish })
        signal.addEventListener('abort', abort, { once: true })
        onRequest(sessionId)
      })
    },
    read(sessionId) { const request = pending.get(sessionId); return request ? { id: request.id } : null },
    deliver(sessionId, id, value, currentIdentity) {
      const request = pending.get(sessionId)
      if (!request || request.id !== id) return false
      const snapshot = validateCursorSnapshot(value)
      if (JSON.stringify(currentIdentity) !== JSON.stringify(request.identity)
        || (snapshot.status === 'captured' && JSON.stringify(snapshot.identity) !== JSON.stringify(request.identity))) {
        request.finish({ status: 'stale_view' })
      } else request.finish(snapshot)
      return true
    },
    cancel(sessionId) { pending.get(sessionId)?.finish({ status: 'viewer_unavailable', reason: 'scene_evicted' }) },
    dispose() {
      closed = true
      for (const request of [...pending.values()]) request.finish({ status: 'viewer_unavailable', reason: 'viewer_closed' })
    },
  }
}
