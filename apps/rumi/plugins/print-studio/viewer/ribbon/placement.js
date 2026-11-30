/**
 * Deterministic 3D placement mount schema, B-Rep wall surface sanitization, structural
 * anchor-point computation (4-corner, 2-side, center), and millimetre Z-up pose math.
 */

export const MOUNT_RELATIONS = Object.freeze([
  'project_around',
  'flush_on',
  'wrap_over',
  'enclose',
  'in_front',
  'behind',
  'on_top',
  'under',
  'flush_side',
  'mirror_pair',
  'custom_surface',
])

export const ANCHOR_PATTERNS = Object.freeze([
  '4_corners',
  '2_sides',
  '2_vertical',
  'center',
])

const LLM_RELATIONS = Object.freeze([
  'project_around',
  'flush_on',
  'wrap_over',
  'enclose',
  'in_front',
  'behind',
  'on_top',
  'under',
  'flush_side',
  'mirror_pair',
])

const MAX_REGIONS = 128
const MAX_SURFACES = 32
const MAX_MOUNTS = 4

const round1 = value => Math.round(value * 10) / 10
const round3 = value => Math.round(value * 1000) / 1000
const clamp = (value, min, max, fallback) => {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, num))
}

function cleanVec3(value, min = -10_000, max = 10_000) {
  if (!Array.isArray(value) || value.length !== 3) return null
  const out = []
  for (let i = 0; i < 3; i++) {
    const num = Number(value[i])
    if (!Number.isFinite(num)) return null
    out.push(Math.max(min, Math.min(max, num)))
  }
  return out
}

function normalizeVec3(vec, fallback = [0, 0, 1]) {
  const len = Math.hypot(vec[0], vec[1], vec[2])
  if (!Number.isFinite(len) || len < 1e-6) return [...fallback]
  return [round3(vec[0] / len), round3(vec[1] / len), round3(vec[2] / len)]
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/**
 * Right-handed mount-local coordinate frame for a rigid planar surface:
 * X = -uAxis (across surface width), +Y = +normal (projecting outward from y = 0), Z = +vAxis (surface height / up).
 * Matches Three.js ghost placement and cad/rumi_shapes.py 1:1.
 * @param {object} surface Sanitized planar surface entry.
 * @returns {{ origin: number[], basisX: number[], basisY: number[], basisZ: number[] }} Orthonormal right-handed frame.
 */
export function mountFrameForSurface(surface) {
  const u = normalizeVec3(surface.uAxis ?? [1, 0, 0], [1, 0, 0])
  const n = normalizeVec3(surface.normal ?? [0, 0, 1], [0, 0, 1])
  const v = normalizeVec3(surface.vAxis ?? [0, 0, 1], [0, 0, 1])
  let bx = [-u[0], -u[1], -u[2]]
  const by = n
  // Ensure right-handedness: basisX x basisY should align with +vAxis.
  let bz = [
    bx[1] * by[2] - bx[2] * by[1],
    bx[2] * by[0] - bx[0] * by[2],
    bx[0] * by[1] - bx[1] * by[0],
  ]
  if (dot3(bz, v) < 0) {
    bx = [-bx[0], -bx[1], -bx[2]]
    bz = [-bz[0], -bz[1], -bz[2]]
  }
  return {
    origin: surface.centerMm,
    basisX: normalizeVec3(bx, [1, 0, 0]),
    basisY: by,
    basisZ: normalizeVec3(bz, [0, 0, 1]),
  }
}

function projectRegionsInFrontOfSurface(surface, regions, modelBounds) {
  if (!surface || !Array.isArray(regions) || !regions.length) return []
  const frame = mountFrameForSurface(surface)
  const [ox, oy, oz] = frame.origin
  const halfW = surface.widthMm * 0.5
  const halfH = surface.heightMm * 0.5
  const mMin = modelBounds?.min ?? surface.centerMm
  const mMax = modelBounds?.max ?? surface.centerMm
  const maxReach = Math.max(60, Math.hypot(mMax[0] - mMin[0], mMax[1] - mMin[1], mMax[2] - mMin[2]) * 0.85)
  const latPadX = Math.max(24, halfW * 0.85)
  const latPadZ = Math.max(24, halfH * 1.1)

  const hits = []
  for (const region of regions) {
    if (!region?.minMm || !region?.maxMm) continue
    if (surface.regionId && region.id === surface.regionId && !region.moving) continue
    const [x0, y0, z0] = region.minMm
    const [x1, y1, z1] = region.maxMm
    let lxMin = Infinity, lxMax = -Infinity
    let lyMin = Infinity, lyMax = -Infinity
    let lzMin = Infinity, lzMax = -Infinity
    for (const cx of [x0, x1]) {
      for (const cy of [y0, y1]) {
        for (const cz of [z0, z1]) {
          const rx = cx - ox, ry = cy - oy, rz = cz - oz
          const lx = rx * frame.basisX[0] + ry * frame.basisX[1] + rz * frame.basisX[2]
          const ly = rx * frame.basisY[0] + ry * frame.basisY[1] + rz * frame.basisY[2]
          const lz = rx * frame.basisZ[0] + ry * frame.basisZ[1] + rz * frame.basisZ[2]
          if (lx < lxMin) lxMin = lx
          if (lx > lxMax) lxMax = lx
          if (ly < lyMin) lyMin = ly
          if (ly > lyMax) lyMax = ly
          if (lz < lzMin) lzMin = lz
          if (lz > lzMax) lzMax = lz
        }
      }
    }
    // Keep only regions extending into the +Y outward half-space in front of this surface.
    if (lyMax <= 2 || lyMin >= maxReach) continue
    if (lxMax < -halfW - latPadX || lxMin > halfW + latPadX) continue
    if (lzMax < -halfH - latPadZ || lzMin > halfH + latPadZ) continue
    const forwardDist = Math.max(0, lyMin)
    const latDist = Math.hypot(
      Math.max(0, -halfW - lxMax, lxMin - halfW),
      Math.max(0, -halfH - lzMax, lzMin - halfH),
    )
    hits.push({
      score: (region.moving ? -12 : 0) + forwardDist + latDist * 0.9,
      entry: {
        id: region.id,
        x: [Math.round(lxMin), Math.round(lxMax)],
        y: [Math.round(lyMin), Math.round(lyMax)],
        z: [Math.round(lzMin), Math.round(lzMax)],
        ...(region.moving ? { moving: true } : {}),
      },
    })
  }
  hits.sort((a, b) => a.score - b.score)
  return hits.slice(0, 4).map(item => item.entry)
}

function cleanLabel(value, fallback, maxLen = 40) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim().replace(/\s+/g, ' ').slice(0, maxLen)
  return trimmed || fallback
}

function boxDistance(a, b) {
  const dx = Math.max(0, a.minMm[0] - b.maxMm[0], b.minMm[0] - a.maxMm[0])
  const dy = Math.max(0, a.minMm[1] - b.maxMm[1], b.minMm[1] - a.maxMm[1])
  const dz = Math.max(0, a.minMm[2] - b.maxMm[2], b.minMm[2] - a.maxMm[2])
  return Math.hypot(dx, dy, dz)
}

function midpoint3(a, b) {
  return [round1((a[0] + b[0]) * 0.5), round1((a[1] + b[1]) * 0.5), round1((a[2] + b[2]) * 0.5)]
}

/**
 * Validate and normalize renderer-reported spatial region and B-Rep mounting surface summaries.
 * @param {unknown} raw Untrusted feedback payload from the viewer renderer.
 * @returns {{ boundsMm: { min: number[], max: number[] }, frontAxis?: string, regions: object[], surfaces: object[] } | null} Sanitized summary or null.
 */
export function sanitizeRegionSummaries(raw) {
  if (!raw || typeof raw !== 'object') return null
  const boundsMin = cleanVec3(raw.boundsMm?.min)
  const boundsMax = cleanVec3(raw.boundsMm?.max)
  if (!boundsMin || !boundsMax) return null

  const rawRegions = Array.isArray(raw.regions) ? raw.regions : []
  const regions = []
  const seenRegions = new Set()
  for (const item of rawRegions) {
    if (regions.length >= MAX_REGIONS) break
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 80) : ''
    const name = cleanLabel(item.name, '', 80)
    const centerMm = cleanVec3(item.centerMm)
    const sizeMm = cleanVec3(item.sizeMm, 0, 10_000)
    const minMm = cleanVec3(item.minMm)
    const maxMm = cleanVec3(item.maxMm)
    const normal = cleanVec3(item.normal, -2, 2)
    if (!id || !name || seenRegions.has(id) || !centerMm || !sizeMm) continue
    seenRegions.add(id)
    const half = [sizeMm[0] * 0.5, sizeMm[1] * 0.5, sizeMm[2] * 0.5]
    regions.push({
      id,
      name,
      centerMm: centerMm.map(round1),
      sizeMm: sizeMm.map(round1),
      minMm: (minMm ?? [centerMm[0] - half[0], centerMm[1] - half[1], centerMm[2] - half[2]]).map(round1),
      maxMm: (maxMm ?? [centerMm[0] + half[0], centerMm[1] + half[1], centerMm[2] + half[2]]).map(round1),
      normal: normalizeVec3(normal ?? [0, 0, 1]),
      ...(item.moving === true ? { moving: true } : {}),
    })
  }

  const rawSurfaces = Array.isArray(raw.surfaces) ? raw.surfaces : []
  const surfaces = []
  const seenSurfaces = new Set()
  for (const item of rawSurfaces) {
    if (surfaces.length >= MAX_SURFACES) break
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 96) : ''
    const mesh = typeof item.mesh === 'string' ? item.mesh.trim().slice(0, 64) : ''
    const faceId = Number.isInteger(item.faceId) ? item.faceId : null
    const centerMm = cleanVec3(item.centerMm)
    const normal = cleanVec3(item.normal, -2, 2)
    const uAxis = cleanVec3(item.uAxis, -2, 2)
    const vAxis = cleanVec3(item.vAxis, -2, 2)
    const widthMm = clamp(item.widthMm, 1, 10_000, NaN)
    const heightMm = clamp(item.heightMm, 1, 10_000, NaN)
    const corners = Array.isArray(item.cornersMm) && item.cornersMm.length === 4
      ? item.cornersMm.map(pt => cleanVec3(pt)).filter(Boolean)
      : []
    if (!id || !mesh || seenSurfaces.has(id) || !centerMm || !normal || !uAxis || !vAxis
      || !Number.isFinite(widthMm) || !Number.isFinite(heightMm) || corners.length !== 4) continue
    seenSurfaces.add(id)
    const facing = typeof item.facing === 'string' && ['front', 'back', 'left', 'right', 'top', 'bottom', 'angled'].includes(item.facing)
      ? item.facing
      : 'angled'
    surfaces.push({
      id,
      mesh,
      ...(faceId !== null ? { faceId } : {}),
      ...(typeof item.regionId === 'string' && item.regionId.trim() ? { regionId: item.regionId.trim().slice(0, 80) } : {}),
      ...(typeof item.regionName === 'string' && item.regionName.trim() ? { regionName: cleanLabel(item.regionName, '', 80) } : {}),
      facing,
      areaMm2: Math.round(clamp(item.areaMm2, 1, 1e8, widthMm * heightMm)),
      centerMm: centerMm.map(round1),
      normal: normalizeVec3(normal),
      uAxis: normalizeVec3(uAxis, [1, 0, 0]),
      vAxis: normalizeVec3(vAxis, [0, 0, 1]),
      widthMm: round1(widthMm),
      heightMm: round1(heightMm),
      cornersMm: corners.map(pt => pt.map(round1)),
    })
  }

  const frontAxis = typeof raw.frontAxis === 'string' && ['-y', '+y', '-x', '+x'].includes(raw.frontAxis)
    ? raw.frontAxis
    : undefined

  return {
    boundsMm: { min: boundsMin.map(round1), max: boundsMax.map(round1) },
    ...(frontAxis ? { frontAxis } : {}),
    regions,
    surfaces,
  }
}

/**
 * Produce a compact token-efficient summary of rigid mounting surfaces and named regions for Sol.
 * @param {object | null} summary Sanitized region & surface summary.
 * @returns {object | null} Prompt-ready spatial context.
 */
export function compactRegionsForPrompt(summary) {
  if (!summary?.boundsMm) return null
  return {
    boundsMm: {
      min: summary.boundsMm.min.map(Math.round),
      max: summary.boundsMm.max.map(Math.round),
    },
    ...(summary.frontAxis ? { frontAxis: summary.frontAxis } : {}),
    ...(summary.surfaces?.length ? {
      surfaces: summary.surfaces.slice(0, 24).map(surface => {
        const inFront = projectRegionsInFrontOfSurface(surface, summary.regions, summary.boundsMm)
        return {
          id: surface.id,
          ...(surface.regionName ? { region: surface.regionName } : {}),
          facing: surface.facing,
          center: surface.centerMm.map(Math.round),
          normal: surface.normal.map(v => Math.round(v * 10) / 10),
          size: [Math.round(surface.widthMm), Math.round(surface.heightMm)],
          ...(inFront.length ? { inFront } : {}),
        }
      }),
    } : {}),
    regions: (summary.regions ?? []).slice(0, 64).map(region => ({
      id: region.id,
      name: region.name,
      center: region.centerMm.map(Math.round),
      size: region.sizeMm.map(Math.round),
      ...(region.moving ? { moving: true } : {}),
    })),
  }
}

function findRegion(summary, ref) {
  if (!summary?.regions?.length || typeof ref !== 'string') return null
  const needle = ref.trim()
  if (!needle) return null
  const exact = summary.regions.find(region => region.id === needle)
  if (exact) return exact
  const lower = needle.toLowerCase()
  return summary.regions.find(region => region.id.toLowerCase() === lower || region.name.toLowerCase() === lower)
    ?? summary.regions.find(region => region.name.toLowerCase().includes(lower))
    ?? null
}

function findSurface(summary, ref) {
  if (!summary?.surfaces?.length || typeof ref !== 'string') return null
  const needle = ref.trim()
  if (!needle) return null
  return summary.surfaces.find(surface => surface.id === needle)
    ?? summary.surfaces.find(surface => surface.id.toLowerCase() === needle.toLowerCase())
    ?? null
}

function nearbyMovingRegions(target, allRegions, requestedIds = []) {
  const movingById = new Map()
  for (const region of allRegions ?? []) {
    if (region.moving) movingById.set(region.id, region)
  }
  const collected = new Map()
  for (const ref of requestedIds) {
    if (typeof ref !== 'string') continue
    const lower = ref.trim().toLowerCase()
    const hit = movingById.get(ref.trim())
      ?? [...movingById.values()].find(region => region.id.toLowerCase() === lower || region.name.toLowerCase() === lower)
    if (hit) collected.set(hit.id, hit.name)
  }
  if (target?.moving) collected.set(target.id, target.name)
  if (target?.minMm && target?.maxMm) {
    const reach = 12
    const nearby = []
    for (const moving of movingById.values()) {
      const dist = boxDistance(target, moving)
      if (dist <= reach) nearby.push({ moving, dist })
    }
    nearby.sort((a, b) => a.dist - b.dist)
    for (const { moving } of nearby.slice(0, 6)) collected.set(moving.id, moving.name)
  }
  return [...collected.entries()].slice(0, 8).map(([id, name]) => ({ id, name }))
}

function anchorPointsForSurface(surface, pattern) {
  const [tl, tr, bl, br] = surface.cornersMm
  if (pattern === '4_corners') return [tl, tr, bl, br]
  if (pattern === '2_sides') return [midpoint3(tl, bl), midpoint3(tr, br)]
  if (pattern === '2_vertical') return [midpoint3(tl, tr), midpoint3(bl, br)]
  return [surface.centerMm]
}

/**
 * Find the best rigid planar wall surfaces facing toward a target region (e.g. front cabin wall
 * facing forward toward the moving front steering axle).
 */
function rankRigidSurfacesForTarget(target, summary, limit = 3) {
  if (!summary?.surfaces?.length || !target) return []
  const [tx, ty, tz] = target.centerMm
  const ranked = []
  for (const surface of summary.surfaces) {
    const [sx, sy, sz] = surface.centerMm
    const dx = tx - sx, dy = ty - sy, dz = tz - sz
    const dist = Math.hypot(dx, dy, dz)
    if (dist < 1) continue
    const dir = [dx / dist, dy / dist, dz / dist]
    const facingDot = dot3(surface.normal, dir)
    // A wall facing the target (facingDot > 0.35) or a deck immediately beside/above it scores high.
    const lateralDist = Math.hypot(
      dx - surface.normal[0] * dot3([dx, dy, dz], surface.normal),
      dy - surface.normal[1] * dot3([dx, dy, dz], surface.normal),
      dz - surface.normal[2] * dot3([dx, dy, dz], surface.normal),
    )
    if (facingDot < 0.2 && dist > 45) continue
    const widthMatch = Math.min(surface.widthMm, Math.max(target.sizeMm[0], target.sizeMm[1])) / Math.max(10, Math.max(target.sizeMm[0], target.sizeMm[1]))
    // Favor vertical/outward walls directly facing the target with good width and area.
    const score = (facingDot * 45)
      + (Math.abs(surface.normal[2]) < 0.3 && facingDot > 0.55 ? 24 : 0)
      + (widthMatch * 16)
      + Math.min(18, surface.areaMm2 / 60)
      - (dist * 0.38)
      - (lateralDist * 0.45)
    ranked.push({ surface, score, facingDot })
  }
  ranked.sort((a, b) => b.score - a.score)
  return ranked.slice(0, limit).map(item => item.surface)
}

function outwardHorizontalDir(region, modelCenter) {
  const dx = region.centerMm[0] - modelCenter[0]
  const dy = region.centerMm[1] - modelCenter[1]
  if (Math.hypot(dx, dy) > 2) return normalizeVec3([dx, dy, 0], [0, -1, 0])
  if (Math.hypot(region.normal[0], region.normal[1]) > 0.2) {
    return normalizeVec3([region.normal[0], region.normal[1], 0], [0, -1, 0])
  }
  return [0, -1, 0]
}

/**
 * Compute deterministic model-local millimetre (Z up) placement on a real rigid B-Rep planar wall,
 * with exact multi-point wall anchors (`anchorPointsMm`), footprint, and outward reach depth.
 * @param {object} mount Normalized mount options (`relation`, `anchorPattern`, `clearanceMm`, `scaleRatio`, `clearMoving`).
 * @param {object} surface Rigid planar B-Rep surface entry.
 * @param {object | null} targetRegion Optional region the piece projects around or protects.
 * @param {{ min: number[], max: number[] }} modelBounds Model-local bounding box in millimetres.
 * @returns {object} Resolved placement pose shared by 3D sockets, 3D ghost, and CAD handoff.
 */
export function resolveSurfaceMountGeometry(mount, surface, targetRegion, modelBounds) {
  const mMin = modelBounds?.min ?? surface.centerMm
  const mMax = modelBounds?.max ?? surface.centerMm
  const mCenter = [(mMin[0] + mMax[0]) * 0.5, (mMin[1] + mMax[1]) * 0.5, (mMin[2] + mMax[2]) * 0.5]
  const mDiag = Math.hypot(mMax[0] - mMin[0], mMax[1] - mMin[1], mMax[2] - mMin[2])

  const relation = mount.relation
  const anchorPattern = ANCHOR_PATTERNS.includes(mount.anchorPattern)
    ? mount.anchorPattern
    : (relation === 'project_around' || relation === 'wrap_over' || relation === 'enclose' ? '4_corners' : 'center')
  const hasMoving = (mount.clearMoving?.length ?? 0) > 0 || Boolean(targetRegion?.moving)
  const clearanceMm = round1(hasMoving ? Math.max(clamp(mount.clearanceMm, 0, 25, 3), 2.5) : clamp(mount.clearanceMm, 0, 25, 0))
  const scaleRatio = clamp(mount.scaleRatio, 0.4, 2.2, 1.0)
  const anchorPointsMm = anchorPointsForSurface(surface, anchorPattern)
  const normal = surface.normal

  // Compute outward reach from this planar wall along `normal`.
  let reachDepthMm = clamp(Math.min(surface.widthMm, surface.heightMm) * 0.75 * scaleRatio, 10, mDiag * 0.45, 22)
  if ((relation === 'project_around' || relation === 'wrap_over' || relation === 'enclose') && targetRegion) {
    const corners = [
      [targetRegion.minMm[0], targetRegion.minMm[1], targetRegion.minMm[2]],
      [targetRegion.maxMm[0], targetRegion.minMm[1], targetRegion.minMm[2]],
      [targetRegion.minMm[0], targetRegion.maxMm[1], targetRegion.minMm[2]],
      [targetRegion.maxMm[0], targetRegion.maxMm[1], targetRegion.minMm[2]],
      [targetRegion.minMm[0], targetRegion.minMm[1], targetRegion.maxMm[2]],
      [targetRegion.maxMm[0], targetRegion.minMm[1], targetRegion.maxMm[2]],
      [targetRegion.minMm[0], targetRegion.maxMm[1], targetRegion.maxMm[2]],
      [targetRegion.maxMm[0], targetRegion.maxMm[1], targetRegion.maxMm[2]],
    ]
    let maxForward = 0
    for (const pt of corners) {
      const forward = dot3([pt[0] - surface.centerMm[0], pt[1] - surface.centerMm[1], pt[2] - surface.centerMm[2]], normal)
      if (forward > maxForward) maxForward = forward
    }
    if (maxForward > 4) {
      reachDepthMm = clamp(maxForward + clearanceMm + 4, 14, mDiag * 0.75, 42)
    }
  }
  reachDepthMm = round1(reachDepthMm)

  const wallW = round1(clamp(surface.widthMm * (anchorPattern === '4_corners' || anchorPattern === '2_sides' ? 0.92 : 0.72) * scaleRatio, 10, Math.max(surface.widthMm * 1.15, 16), surface.widthMm))
  const wallH = round1(clamp(surface.heightMm * (anchorPattern === '4_corners' || anchorPattern === '2_vertical' ? 0.92 : 0.75) * scaleRatio, 8, Math.max(surface.heightMm * 1.15, 14), surface.heightMm))
  const footprintMm = [wallW, wallH]
  const targetSpanMm = round1(Math.max(wallW, wallH, reachDepthMm))

  const centerMm = [
    round1(surface.centerMm[0] + normal[0] * (reachDepthMm * 0.5)),
    round1(surface.centerMm[1] + normal[1] * (reachDepthMm * 0.5)),
    round1(surface.centerMm[2] + normal[2] * (reachDepthMm * 0.5)),
  ]
  const yawDeg = Math.hypot(normal[0], normal[1]) > 0.2
    ? Math.round((Math.atan2(normal[1], normal[0]) * 180) / Math.PI) + 90
    : 0
  const mirrorX = relation === 'mirror_pair'

  return {
    anchorMm: surface.centerMm,
    anchorPattern,
    anchorPointsMm,
    centerMm,
    normal,
    uAxis: surface.uAxis,
    vAxis: surface.vAxis,
    footprintMm,
    reachDepthMm,
    targetSpanMm,
    sizeMm: [wallW, reachDepthMm, wallH],
    rotationDeg: [0, 0, Math.round(((yawDeg % 360) + 540) % 360 - 180)],
    clearanceMm,
    mirrorX,
    mirrorAxisX: round1(mCenter[0]),
  }
}

/**
 * Compute deterministic model-local millimetre (Z up) anchor, center, normal, span,
 * and orientation for a region-based mount when no planar B-Rep surface is available.
 * @param {object} mount Normalized mount metadata.
 * @param {object} region Target spatial region entry.
 * @param {{ min: number[], max: number[] }} modelBounds Model-local bounding box in millimetres.
 * @returns {object} Resolved placement pose shared by the 3D ghost, mount pad, and CAD handoff.
 */
export function resolveMountGeometry(mount, region, modelBounds) {
  const mMin = modelBounds?.min ?? region.minMm
  const mMax = modelBounds?.max ?? region.maxMm
  const mSize = [
    Math.max(1, mMax[0] - mMin[0]),
    Math.max(1, mMax[1] - mMin[1]),
    Math.max(1, mMax[2] - mMin[2]),
  ]
  const mCenter = [
    (mMin[0] + mMax[0]) * 0.5,
    (mMin[1] + mMax[1]) * 0.5,
    (mMin[2] + mMax[2]) * 0.5,
  ]
  const mDiag = Math.hypot(mSize[0], mSize[1], mSize[2])

  const [cx, cy, cz] = region.centerMm
  const [sx, sy, sz] = region.sizeMm
  const relation = mount.relation
  const scaleRatio = clamp(mount.scaleRatio, 0.4, 2.2, 1.0)
  const yawOffset = clamp(mount.yawDeg, -180, 180, 0)
  const hasMoving = (mount.clearMoving?.length ?? 0) > 0 || Boolean(region.moving)
  const clearanceMm = round1(hasMoving ? Math.max(clamp(mount.clearanceMm, 0, 25, 3), 2.5) : clamp(mount.clearanceMm, 0, 25, 0))

  let targetSpanMm
  if (relation === 'wrap_over' || relation === 'enclose' || relation === 'project_around') {
    targetSpanMm = clamp(Math.max(sx, sy) * scaleRatio + clearanceMm * 2, Math.max(12, mDiag * 0.14), mDiag * 0.82, 48)
  } else if (relation === 'flush_side' || relation === 'mirror_pair') {
    targetSpanMm = clamp(Math.max(sy, sz, sx * 0.65) * 0.55 * scaleRatio, Math.max(10, mDiag * 0.12), mDiag * 0.45, 30)
  } else {
    targetSpanMm = clamp(Math.max(sx, sy, sz * 0.8) * scaleRatio, Math.max(12, mDiag * 0.14), mDiag * 0.72, 42)
  }
  targetSpanMm = round1(targetSpanMm)

  let anchorMm = [cx, cy, cz]
  let centerMm = [cx, cy, cz]
  let normal = [...region.normal]
  let yawDeg = yawOffset
  let mirrorX = false

  if (relation === 'wrap_over' || relation === 'project_around') {
    const baseYaw = sx >= sy ? 0 : 90
    yawDeg = baseYaw + yawOffset
    const topZ = region.maxMm[2] + Math.max(clearanceMm, 2)
    anchorMm = [cx, cy, topZ]
    centerMm = [cx, cy, cz + Math.max(clearanceMm * 0.5, 1.5)]
    normal = [0, 0, 1]
  } else if (relation === 'enclose') {
    const dir = outwardHorizontalDir(region, mCenter)
    const baseYaw = Math.round((Math.atan2(dir[1], dir[0]) * 180) / Math.PI) + 90
    yawDeg = baseYaw + yawOffset
    const rad = Math.abs(dir[0]) * sx * 0.5 + Math.abs(dir[1]) * sy * 0.5 + Math.max(clearanceMm, 2)
    anchorMm = [cx + dir[0] * rad, cy + dir[1] * rad, cz + sz * 0.25]
    centerMm = [cx + dir[0] * (clearanceMm * 0.5), cy + dir[1] * (clearanceMm * 0.5), cz + clearanceMm * 0.35]
    normal = dir
  } else if (relation === 'in_front' || relation === 'behind') {
    const outward = outwardHorizontalDir(region, mCenter)
    const dir = relation === 'in_front'
      ? outward
      : (Math.hypot(cx - mCenter[0], cy - mCenter[1]) > 2 ? outward : [-outward[0], -outward[1], 0])
    const reach = Math.abs(dir[0]) * sx * 0.5 + Math.abs(dir[1]) * sy * 0.5 + Math.max(clearanceMm, 1.5)
    anchorMm = [cx + dir[0] * reach, cy + dir[1] * reach, cz]
    centerMm = [
      cx + dir[0] * (reach + targetSpanMm * 0.25),
      cy + dir[1] * (reach + targetSpanMm * 0.25),
      cz,
    ]
    normal = dir
    yawDeg = Math.round((Math.atan2(dir[1], dir[0]) * 180) / Math.PI) + 90 + yawOffset
  } else if (relation === 'on_top' || relation === 'flush_on') {
    const topZ = region.maxMm[2] + clearanceMm
    anchorMm = [cx, cy, topZ]
    centerMm = [cx, cy, topZ + targetSpanMm * 0.32]
    normal = [0, 0, 1]
    yawDeg = (sx >= sy ? 0 : 90) + yawOffset
  } else if (relation === 'under') {
    const botZ = region.minMm[2] - Math.max(clearanceMm, 1)
    anchorMm = [cx, cy, botZ]
    centerMm = [cx, cy, botZ - targetSpanMm * 0.25]
    normal = [0, 0, -1]
    yawDeg = (sx >= sy ? 0 : 90) + yawOffset
  } else if (relation === 'flush_side' || relation === 'mirror_pair') {
    mirrorX = relation === 'mirror_pair'
    const fromCenter = [cx - mCenter[0], cy - mCenter[1], cz - mCenter[2]]
    let n = [...region.normal]
    if (mirrorX) {
      const sideSign = cx >= mCenter[0] ? 1 : -1
      n = [sideSign, 0, 0]
      const sideX = sideSign > 0 ? region.maxMm[0] + clearanceMm : region.minMm[0] - clearanceMm
      anchorMm = [sideX, cy, cz]
      centerMm = [sideX + sideSign * targetSpanMm * 0.22, cy, cz]
      yawDeg = (sideSign > 0 ? 90 : -90) + yawOffset
    } else {
      const dot = n[0] * fromCenter[0] + n[1] * fromCenter[1] + n[2] * fromCenter[2]
      if (dot < -0.05) n = [-n[0], -n[1], -n[2]]
      n = normalizeVec3(n, outwardHorizontalDir(region, mCenter))
      const reach = Math.abs(n[0]) * sx * 0.5 + Math.abs(n[1]) * sy * 0.5 + Math.abs(n[2]) * sz * 0.5 + clearanceMm
      anchorMm = [cx + n[0] * reach, cy + n[1] * reach, cz + n[2] * reach]
      centerMm = [
        cx + n[0] * (reach + targetSpanMm * 0.22),
        cy + n[1] * (reach + targetSpanMm * 0.22),
        cz + n[2] * (reach + targetSpanMm * 0.22),
      ]
      yawDeg = Math.round((Math.atan2(n[1], n[0]) * 180) / Math.PI) + 90 + yawOffset
    }
    normal = n
  }

  const sizeMm = [
    round1(relation === 'wrap_over' || relation === 'enclose' ? Math.max(sx + clearanceMm * 2, targetSpanMm * 0.65) : targetSpanMm),
    round1(relation === 'wrap_over' || relation === 'enclose' ? Math.max(sy + clearanceMm * 2, targetSpanMm * 0.45) : targetSpanMm * 0.65),
    round1(relation === 'wrap_over' || relation === 'enclose' ? Math.max(sz + clearanceMm * 1.5, targetSpanMm * 0.42) : targetSpanMm * 0.55),
  ]

  const roundedAnchor = anchorMm.map(round1)
  return {
    anchorMm: roundedAnchor,
    anchorPattern: 'center',
    anchorPointsMm: [roundedAnchor],
    centerMm: centerMm.map(round1),
    normal: normalizeVec3(normal),
    targetSpanMm,
    sizeMm,
    rotationDeg: [0, 0, Math.round(((yawDeg % 360) + 540) % 360 - 180)],
    clearanceMm,
    mirrorX,
    mirrorAxisX: round1(mCenter[0]),
  }
}

/**
 * Validate and resolve one LLM-emitted placement mount line against known model surfaces & regions.
 * Prefers rigid B-Rep planar mounting surfaces (`surfaceId`) and automatically grounds moving-part
 * targets onto the best facing rigid wall when surfaces are available.
 * @param {unknown} raw Untrusted mount JSON from the LLM stream.
 * @param {number} index 1-based mount index.
 * @param {object | null} summary Model region & surface summary.
 * @returns {object | null} Normalized mount object with resolved millimetre coordinates, or null.
 */
export function normalizeMountCandidate(raw, index, summary) {
  if (!raw || typeof raw !== 'object' || !summary?.boundsMm) return null
  const requestedSurface = findSurface(summary, raw.surfaceId)
  const targetRef = typeof raw.targetRegionId === 'string' ? raw.targetRegionId
    : typeof raw.regionId === 'string' ? raw.regionId
    : typeof raw.region === 'string' ? raw.region
    : typeof raw.regionName === 'string' ? raw.regionName
    : ''
  const targetRegion = findRegion(summary, targetRef)

  let surface = requestedSurface
  let relation = typeof raw.relation === 'string' && LLM_RELATIONS.includes(raw.relation)
    ? raw.relation
    : (surface ? 'flush_on' : 'on_top')
  let anchorPattern = typeof raw.anchorPattern === 'string' && ANCHOR_PATTERNS.includes(raw.anchorPattern)
    ? raw.anchorPattern
    : null

  // Structural grounding rule: never mount a cage/guard onto a moving part when a rigid facing wall exists!
  if (!surface && targetRegion?.moving && summary.surfaces?.length) {
    const facingWalls = rankRigidSurfacesForTarget(targetRegion, summary, 1)
    if (facingWalls.length) {
      surface = facingWalls[0]
      relation = 'project_around'
      if (!anchorPattern) anchorPattern = '4_corners'
    }
  }

  if (surface) {
    const requestedMoving = Array.isArray(raw.clearMoving) ? raw.clearMoving : []
    const clearMoving = nearbyMovingRegions(targetRegion ?? {
      id: surface.id,
      name: surface.regionName ?? surface.mesh,
      minMm: surface.centerMm.map(v => v - 15),
      maxMm: surface.centerMm.map(v => v + 15),
      sizeMm: [30, 30, 30],
      moving: false,
    }, summary.regions, requestedMoving)
    const pattern = anchorPattern ?? (relation === 'project_around' || relation === 'wrap_over' || relation === 'enclose' ? '4_corners' : 'center')
    const geometry = resolveSurfaceMountGeometry({
      relation,
      anchorPattern: pattern,
      clearanceMm: raw.clearanceMm,
      scaleRatio: raw.scaleRatio,
      clearMoving,
    }, surface, targetRegion, summary.boundsMm)
    const fallbackLabel = surface.regionName ? `${surface.regionName} (${surface.facing})` : `${surface.facing} wall`
    const label = cleanLabel(raw.label, fallbackLabel, 36)
    const note = cleanLabel(raw.note, '', 96)
    return {
      id: `m${index}`,
      label,
      ...(note ? { note } : {}),
      surfaceId: surface.id,
      mesh: surface.mesh,
      ...(surface.faceId !== undefined ? { faceId: surface.faceId } : {}),
      regionId: targetRegion?.id ?? surface.regionId ?? null,
      regionName: targetRegion?.name ?? surface.regionName ?? surface.mesh,
      relation,
      recommended: raw.recommended === true,
      isCustom: false,
      clearMoving,
      mountSurface: {
        id: surface.id,
        mesh: surface.mesh,
        ...(surface.faceId !== undefined ? { faceId: surface.faceId } : {}),
        ...(surface.regionName ? { regionName: surface.regionName } : {}),
        facing: surface.facing,
        centerMm: surface.centerMm,
        normal: surface.normal,
        uAxis: surface.uAxis,
        vAxis: surface.vAxis,
        widthMm: surface.widthMm,
        heightMm: surface.heightMm,
      },
      ...(targetRegion ? {
        targetRegion: {
          id: targetRegion.id,
          name: targetRegion.name,
          centerMm: targetRegion.centerMm,
          sizeMm: targetRegion.sizeMm,
          ...(targetRegion.moving ? { moving: true } : {}),
        },
      } : {}),
      ...geometry,
    }
  }

  if (!targetRegion) return null
  const label = cleanLabel(raw.label, targetRegion.name, 36)
  const note = cleanLabel(raw.note, '', 96)
  const requestedMoving = Array.isArray(raw.clearMoving) ? raw.clearMoving : []
  const clearMoving = nearbyMovingRegions(targetRegion, summary.regions, requestedMoving)
  const geometry = resolveMountGeometry({
    relation,
    clearanceMm: raw.clearanceMm,
    scaleRatio: raw.scaleRatio,
    yawDeg: raw.yawDeg,
    clearMoving,
  }, targetRegion, summary.boundsMm)

  return {
    id: `m${index}`,
    label,
    ...(note ? { note } : {}),
    regionId: targetRegion.id,
    regionName: targetRegion.name,
    relation,
    recommended: raw.recommended === true,
    isCustom: false,
    clearMoving,
    targetRegion: {
      id: targetRegion.id,
      name: targetRegion.name,
      centerMm: targetRegion.centerMm,
      sizeMm: targetRegion.sizeMm,
      ...(targetRegion.moving ? { moving: true } : {}),
    },
    ...geometry,
  }
}

const RELATION_CUES = [
  { relation: 'wrap_over', pattern: /\b(cage|arch|guard|roll\s*bar|over|around|hoop|halo|fender|cover)\b/iu },
  { relation: 'enclose', pattern: /\b(enclose|shroud|housing|bumper|shield|wrap)\b/iu },
  { relation: 'mirror_pair', pattern: /\b(both\s+sides|side\s+handles|twin|pair|mirrors?|wings?|ears?|exhausts?)\b/iu },
  { relation: 'in_front', pattern: /\b(front|nose|grille|headlight|plow|push\s*bar|bull\s*bar)\b/iu },
  { relation: 'behind', pattern: /\b(back|rear|tail|behind|exhaust|tow|trunk)\b/iu },
  { relation: 'under', pattern: /\b(under|bottom|belly|skid|underbody)\b/iu },
  { relation: 'flush_side', pattern: /\b(handle|badge|emblem|vent|door|side|wall|panel|flank|button)\b/iu },
  { relation: 'on_top', pattern: /\b(top|roof|spoiler|wing|crest|crown|hat|turret|dome|rack|scoop)\b/iu },
]

function inferRelationFromUtterance(text) {
  for (const cue of RELATION_CUES) {
    if (cue.pattern.test(text)) return cue.relation
  }
  return 'on_top'
}

/**
 * Derive 2–3 grounded fallback placement mounts from utterance keywords, rigid B-Rep surfaces,
 * and named regions whenever the LLM omits explicit mount lines.
 * @param {string} utterance Current spoken/typed fragment.
 * @param {object | null} summary Spatial region & surface summary.
 * @returns {object[]} Up to 3 normalized mounts (empty when no model regions exist).
 */
export function buildFallbackMounts(utterance, summary) {
  if (!summary?.regions?.length || !summary.boundsMm) return []
  const text = typeof utterance === 'string' ? utterance.toLowerCase() : ''
  const tokens = text.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(token => token.length >= 3)
  const relation = inferRelationFromUtterance(text)
  const isFrameLike = /\b(cage|guard|frame|enclosure|canopy|cover|rack|shroud)\b/u.test(text)

  const scored = summary.regions.map(region => {
    const nameLower = region.name.toLowerCase()
    const idLower = region.id.toLowerCase()
    let score = 0
    for (const token of tokens) {
      if (nameLower.includes(token) || idLower.includes(token)) score += 3
    }
    if (text.includes('front') && /\b(front|nose|face)\b/u.test(nameLower)) score += 2
    if ((text.includes('back') || text.includes('rear')) && /\b(rear|back|tail)\b/u.test(nameLower)) score += 2
    if ((text.includes('top') || text.includes('roof')) && /\b(top|roof|upper|deck)\b/u.test(nameLower)) score += 2
    if (text.includes('side') && /\b(side|wall|panel|flank)\b/u.test(nameLower)) score += 2
    return { region, score }
  }).sort((a, b) => b.score - a.score)

  const topTarget = scored[0]?.score > 0 ? scored[0].region : null
  // When targeting a moving part (or protective frame around a part) and rigid B-Rep walls exist,
  // ground candidate mounts directly on the top rigid walls facing that target.
  if (topTarget && summary.surfaces?.length && (topTarget.moving || isFrameLike)) {
    const walls = rankRigidSurfacesForTarget(topTarget, summary, 3)
    if (walls.length) {
      return walls.map((surface, idx) => normalizeMountCandidate({
        label: surface.regionName ? `${surface.regionName} ${surface.facing} wall` : `${surface.facing} wall`,
        surfaceId: surface.id,
        targetRegionId: topTarget.id,
        relation: 'project_around',
        anchorPattern: isFrameLike ? '4_corners' : '2_sides',
        recommended: idx === 0,
      }, idx + 1, summary)).filter(Boolean)
    }
  }

  const picked = []
  const usedIds = new Set()
  for (const item of scored) {
    if (picked.length >= 3) break
    if (item.score <= 0 && picked.length >= 1) break
    if (usedIds.has(item.region.id)) continue
    usedIds.add(item.region.id)
    picked.push(item.region)
  }
  if (picked.length < 2) {
    const sortedZ = [...summary.regions].sort((a, b) => b.maxMm[2] - a.maxMm[2])
    const sortedY = [...summary.regions].sort((a, b) => a.centerMm[1] - b.centerMm[1])
    for (const candidate of [sortedZ[0], sortedY[0], sortedY.at(-1)]) {
      if (!candidate || usedIds.has(candidate.id) || picked.length >= 3) continue
      usedIds.add(candidate.id)
      picked.push(candidate)
    }
  }

  return picked.slice(0, MAX_MOUNTS).map((region, idx) => normalizeMountCandidate({
    label: region.name,
    regionId: region.id,
    relation,
    recommended: idx === 0,
  }, idx + 1, summary)).filter(Boolean)
}

/**
 * Create a normalized custom surface mount from a direct 3D model click.
 * @param {object} raw Click payload (`pointMm`, `normal`, optional `regionId`, `regionName`, `label`).
 * @param {object | null} summary Model region summary.
 * @returns {object | null} Normalized custom mount or null when coordinates are invalid.
 */
export function createCustomSurfaceMount(raw, summary) {
  if (!raw || typeof raw !== 'object') return null
  const pointMm = cleanVec3(raw.pointMm)
  if (!pointMm) return null
  const normal = normalizeVec3(cleanVec3(raw.normal, -2, 2) ?? [0, 0, 1])
  const region = typeof raw.regionId === 'string' ? findRegion(summary, raw.regionId) : null
  const mMin = summary?.boundsMm?.min ?? [pointMm[0] - 40, pointMm[1] - 40, pointMm[2] - 40]
  const mMax = summary?.boundsMm?.max ?? [pointMm[0] + 40, pointMm[1] + 40, pointMm[2] + 40]
  const mDiag = Math.hypot(mMax[0] - mMin[0], mMax[1] - mMin[1], mMax[2] - mMin[2])
  const targetSpanMm = round1(clamp(mDiag * 0.24, 12, 56, 32))
  const clearMoving = nearbyMovingRegions(region ?? {
    id: 'custom',
    name: 'Custom spot',
    minMm: pointMm.map(v => v - 4),
    maxMm: pointMm.map(v => v + 4),
    sizeMm: [8, 8, 8],
    moving: false,
  }, summary?.regions ?? [])
  const clearanceMm = clearMoving.length ? 2.5 : 0
  const label = cleanLabel(
    raw.label || (raw.regionName ? `On ${raw.regionName}` : region ? `On ${region.name}` : 'Custom spot'),
    'Custom spot',
    36,
  )
  const yawDeg = Math.hypot(normal[0], normal[1]) > 0.2
    ? Math.round((Math.atan2(normal[1], normal[0]) * 180) / Math.PI) + 90
    : 0
  const roundedPoint = pointMm.map(round1)

  return {
    id: 'custom',
    label,
    regionId: region?.id ?? (typeof raw.regionId === 'string' ? raw.regionId.slice(0, 80) : null),
    regionName: region?.name ?? (typeof raw.regionName === 'string' ? cleanLabel(raw.regionName, '', 80) : null),
    relation: 'custom_surface',
    recommended: false,
    isCustom: true,
    clearMoving,
    ...(region ? {
      targetRegion: {
        id: region.id,
        name: region.name,
        centerMm: region.centerMm,
        sizeMm: region.sizeMm,
        ...(region.moving ? { moving: true } : {}),
      },
    } : {}),
    anchorMm: roundedPoint,
    anchorPattern: 'center',
    anchorPointsMm: [roundedPoint],
    centerMm: [
      round1(pointMm[0] + normal[0] * (clearanceMm + targetSpanMm * 0.22)),
      round1(pointMm[1] + normal[1] * (clearanceMm + targetSpanMm * 0.22)),
      round1(pointMm[2] + normal[2] * (clearanceMm + targetSpanMm * 0.22)),
    ],
    normal,
    targetSpanMm,
    sizeMm: [targetSpanMm, round1(targetSpanMm * 0.65), round1(targetSpanMm * 0.55)],
    rotationDeg: [0, 0, Math.round(((yawDeg % 360) + 540) % 360 - 180)],
    clearanceMm,
    mirrorX: false,
    mirrorAxisX: round1((mMin[0] + mMax[0]) * 0.5),
  }
}

/**
 * Resolve a card's inline coupled `mount` (and optional `alternates`) against known model
 * surfaces & regions so every ribbon interpretation owns its own mount points.
 * @param {unknown} rawMount Inline `mount` object emitted inside a card line.
 * @param {number} cardIndex 1-based card index for stable per-card mount IDs.
 * @param {object | null} summary Sanitized model region & surface summary.
 * @returns {{ primary: object, mounts: object[] } | null} Resolved primary mount and alternates, or null.
 */
export function normalizeCardMounts(rawMount, cardIndex, summary) {
  if (!rawMount || typeof rawMount !== 'object' || !summary?.boundsMm) return null
  const prefix = `c${cardIndex}-m`
  const mounts = []
  const seen = new Set()
  const add = (candidate, recommended) => {
    if (!candidate || typeof candidate !== 'object' || mounts.length >= MAX_MOUNTS) return
    const normalized = normalizeMountCandidate({
      ...candidate,
      recommended,
    }, mounts.length + 1, summary)
    if (!normalized) return
    const dedupeKey = normalized.surfaceId
      ? `surface:${normalized.surfaceId}:${normalized.anchorPattern}`
      : `${normalized.regionId}:${normalized.relation}`
    if (seen.has(dedupeKey)) return
    seen.add(dedupeKey)
    mounts.push({
      ...normalized,
      id: `${prefix}${mounts.length + 1}`,
      recommended,
    })
  }

  add(rawMount, true)
  const alternates = Array.isArray(rawMount.alternates) ? rawMount.alternates : []
  for (const alt of alternates) {
    if (!alt || typeof alt !== 'object') continue
    add({
      targetRegionId: alt.targetRegionId ?? rawMount.targetRegionId,
      relation: alt.relation ?? rawMount.relation,
      anchorPattern: alt.anchorPattern ?? rawMount.anchorPattern,
      clearanceMm: alt.clearanceMm ?? rawMount.clearanceMm,
      clearMoving: alt.clearMoving ?? rawMount.clearMoving,
      ...alt,
    }, false)
  }
  if (!mounts.length) return null
  return { primary: mounts[0], mounts }
}

/**
 * Format a resolved mount into the exact `confirmedPlacement` contract passed to the CAD agent.
 * @param {object | null} mount Active mount object.
 * @returns {object | null} Serializable CAD placement payload.
 */
export function formatConfirmedPlacement(mount) {
  if (!mount) return null
  return {
    id: mount.id,
    label: mount.label,
    relation: mount.relation,
    ...(mount.isCustom ? { isCustom: true } : {}),
    ...(mount.mountSurface ? { mountSurface: mount.mountSurface } : {}),
    ...(mount.targetRegion ? { targetRegion: mount.targetRegion } : {}),
    anchorPattern: mount.anchorPattern ?? 'center',
    anchorPointsMm: mount.anchorPointsMm ?? [mount.anchorMm],
    anchorMm: mount.anchorMm,
    centerMm: mount.centerMm,
    sizeMm: mount.sizeMm,
    ...(mount.footprintMm ? { footprintMm: mount.footprintMm } : {}),
    ...(Number.isFinite(mount.reachDepthMm) ? { reachDepthMm: mount.reachDepthMm } : {}),
    targetSpanMm: mount.targetSpanMm,
    rotationDeg: mount.rotationDeg,
    normal: mount.normal,
    ...(mount.uAxis ? { uAxis: mount.uAxis, vAxis: mount.vAxis } : {}),
    clearanceMm: mount.clearanceMm,
    ...(mount.mirrorX ? { mirrorX: true, mirrorAxisX: mount.mirrorAxisX } : {}),
    ...(mount.clearMoving?.length ? { clearMoving: mount.clearMoving } : {}),
  }
}
