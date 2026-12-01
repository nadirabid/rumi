/**
 * Comprehensive parametric CAD shape catalog, LLM-boundary validation, and canonical
 * procedural op-tree expansion shared between the Three.js ribbon and build123d.
 */

export const EDGE_STYLES = Object.freeze(['round', 'chamfered', 'blocky'])
export const FILL_MODES = Object.freeze(['solid', 'hollow'])
export const MOUNT_PLANES = Object.freeze(['none', 'flat', 'outward'])
export const SHAPE_SPACES = Object.freeze(['unit', 'mount_mm', 'model_mm'])
export const RAW_OPS = Object.freeze(['revolve', 'sweep', 'loft', 'extrude', 'compose'])

const clamp = (value, min, max, fallback) => {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, num))
}
const pickEnum = (value, allowed, fallback) => (typeof value === 'string' && allowed.includes(value) ? value : fallback)
const bool = (value, fallback = false) => (typeof value === 'boolean' ? value : fallback)

/**
 * Build a 2D closed profile of a regular polygon or gear or rounded rectangle.
 * Coordinates live in unit-ish preview space (~[-1, 1]) scaled at B-Rep realization time.
 */
function rectPts(w, h, edgeStyle = 'blocky') {
  const hw = w / 2, hh = h / 2
  if (edgeStyle === 'blocky') return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]]
  const c = Math.min(hw, hh) * (edgeStyle === 'chamfered' ? 0.28 : 0.34)
  if (edgeStyle === 'chamfered') {
    return [
      [-hw + c, -hh], [hw - c, -hh], [hw, -hh + c], [hw, hh - c],
      [hw - c, hh], [-hw + c, hh], [-hw, hh - c], [-hw, -hh + c],
    ]
  }
  const pts = []
  const corners = [
    [hw - c, -hh + c, -Math.PI / 2, 0],
    [hw - c, hh - c, 0, Math.PI / 2],
    [-hw + c, hh - c, Math.PI / 2, Math.PI],
    [-hw + c, -hh + c, Math.PI, Math.PI * 1.5],
  ]
  for (const [cx, cy, a0, a1] of corners) {
    for (let i = 0; i <= 4; i++) {
      const a = a0 + ((a1 - a0) * i) / 4
      pts.push([cx + Math.cos(a) * c, cy + Math.sin(a) * c])
    }
  }
  return pts
}

function gearPts(teeth = 12, rOuter = 0.94, rRoot = 0.72) {
  const n = Math.round(clamp(teeth, 6, 28, 12))
  const step = (Math.PI * 2) / n
  const pts = []
  for (let i = 0; i < n; i++) {
    const a = i * step
    pts.push([Math.cos(a) * rRoot, Math.sin(a) * rRoot])
    pts.push([Math.cos(a + step * 0.16) * rOuter, Math.sin(a + step * 0.16) * rOuter])
    pts.push([Math.cos(a + step * 0.44) * rOuter, Math.sin(a + step * 0.44) * rOuter])
    pts.push([Math.cos(a + step * 0.62) * rRoot, Math.sin(a + step * 0.62) * rRoot])
  }
  return pts
}

function ratchetPts(teeth = 10, rOuter = 0.95, rRoot = 0.70) {
  const n = Math.round(clamp(teeth, 6, 20, 10))
  const step = (Math.PI * 2) / n
  const pts = []
  for (let i = 0; i < n; i++) {
    const a = i * step
    pts.push([Math.cos(a) * rRoot, Math.sin(a) * rRoot])
    pts.push([Math.cos(a + step * 0.12) * rOuter, Math.sin(a + step * 0.12) * rOuter])
    pts.push([Math.cos(a + step * 0.78) * rRoot, Math.sin(a + step * 0.78) * rRoot])
  }
  return pts
}

function starPts(points = 5, rOuter = 0.9, rInner = 0.42) {
  const n = Math.round(clamp(points, 3, 12, 5))
  const pts = []
  for (let i = 0; i < n * 2; i++) {
    const a = (i / (n * 2)) * Math.PI * 2 + Math.PI / 2
    const r = i % 2 === 0 ? rOuter : rInner
    pts.push([Math.cos(a) * r, Math.sin(a) * r])
  }
  return pts
}

function regularPolyPts(sides = 6, radius = 0.85) {
  const n = Math.round(clamp(sides, 3, 12, 6))
  const pts = []
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2
    pts.push([Math.cos(a) * radius, Math.sin(a) * radius])
  }
  return pts
}

function crossSectionForEdge(edgeStyle) {
  if (edgeStyle === 'blocky') return 'rect'
  if (edgeStyle === 'chamfered') return 'oct'
  return 'circle'
}

function loftShapeForEdge(edgeStyle) {
  if (edgeStyle === 'blocky') return 'rect'
  if (edgeStyle === 'chamfered') return 'chamfer_rect'
  return 'rounded_rect'
}

/**
 * Comprehensive 64-piece catalog spanning base solids, bars/handles/pipes, rings/collars,
 * brackets/details, wings/fins/contours, cutouts/vents, and separate-print mechanisms.
 * Each preset compiles declaratively into canonical `{ op, ... }` primitives.
 */
export const CATALOG = Object.freeze([
  // ── Family 1: Base Forms & Shells (9) ─────────────────────────────────────
  {
    id: 'box_block', family: 'base', label: 'Block',
    hint: 'aspect(upright|wide|flat),edgeStyle,fill',
    expand(p) {
      const aspect = pickEnum(p.aspect, ['upright', 'wide', 'flat', 'cube'], 'upright')
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'chamfered')
      const hollow = pickEnum(p.fill, FILL_MODES, 'solid') === 'hollow'
      const [w, d, h] = aspect === 'upright' ? [1.0, 0.56, 1.48]
        : aspect === 'wide' ? [1.55, 0.72, 0.92]
        : aspect === 'flat' ? [1.5, 1.15, 0.34]
        : [1.1, 1.1, 1.1]
      const outer = { op: 'extrude', points: rectPts(w, d, edgeStyle), depth: h, bevel: edgeStyle === 'blocky' ? 0 : 0.05 }
      if (!hollow) return outer
      return { op: 'compose', children: [outer, { op: 'extrude', points: rectPts(w * 0.74, d * 0.74, edgeStyle), depth: h * 0.86, pos: [0, 0, h * 0.12], role: 'cutout' }] }
    },
  },
  {
    id: 'trapezoid', family: 'base', label: 'Trapezoid',
    hint: 'topRatio(0.2..1.6),invert(bool),edgeStyle',
    expand(p) {
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'chamfered')
      const ratio = clamp(p.topRatio, 0.25, 1.6, 0.52)
      const inv = bool(p.invert, false)
      const rBot = inv ? 0.78 * ratio : 0.78
      const rTop = inv ? 0.78 : 0.78 * ratio
      const shape = loftShapeForEdge(edgeStyle)
      return {
        op: 'loft',
        sections: [
          { z: -0.68, shape, rx: rBot, ry: 0.44 },
          { z: 0.68, shape, rx: rTop, ry: 0.40 },
        ],
      }
    },
  },
  {
    id: 'wedge_prism', family: 'base', label: 'Wedge',
    hint: 'orientation(ramp|upright|inverted),edgeStyle',
    expand(p) {
      const orientation = pickEnum(p.orientation, ['ramp', 'upright', 'inverted'], 'ramp')
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'chamfered')
      const bevel = edgeStyle === 'blocky' ? 0 : 0.04
      if (orientation === 'upright') {
        return { op: 'extrude', axis: 'y', points: [[-0.78, -0.62], [0.78, -0.62], [0, 0.76]], depth: 0.48, bevel }
      }
      if (orientation === 'inverted') {
        return { op: 'extrude', axis: 'y', points: [[-0.78, 0.62], [0.78, 0.62], [0, -0.76]], depth: 0.48, bevel }
      }
      return { op: 'extrude', axis: 'y', points: [[-0.86, -0.52], [0.86, -0.52], [0.86, 0.56]], depth: 0.88, bevel }
    },
  },
  {
    id: 'round_roof', family: 'base', label: 'Round roof',
    hint: 'span,height,fill',
    expand(p) {
      const span = clamp(p.span, 0.6, 1.6, 1.0)
      const h = clamp(p.height, 0.4, 1.4, 0.82)
      const hollow = pickEnum(p.fill, FILL_MODES, 'solid') === 'hollow'
      const pts = []
      const n = 16
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * Math.PI
        pts.push([Math.cos(a) * 0.75 * span, -0.35 + Math.sin(a) * h])
      }
      if (hollow) {
        for (let i = n; i >= 0; i--) {
          const a = (i / n) * Math.PI
          pts.push([Math.cos(a) * 0.52 * span, -0.35 + Math.sin(a) * h * 0.72])
        }
      }
      return { op: 'extrude', axis: 'y', points: pts, depth: 1.15, bevel: 0.03 }
    },
  },
  {
    id: 'dome_shell', family: 'base', label: 'Dome',
    hint: 'heightRatio(0.4..1.5),invert(bool=bowl),fill',
    expand(p) {
      const h = clamp(p.heightRatio, 0.35, 1.5, 0.88)
      const inv = bool(p.invert, false)
      const hollow = pickEnum(p.fill, FILL_MODES, 'solid') === 'hollow'
      const prof = []
      const steps = 12
      for (let i = 0; i <= steps; i++) {
        const a = (i / steps) * (Math.PI / 2)
        const r = Math.cos(a) * 0.86
        const z = (inv ? -1 : 1) * (Math.sin(a) * h - h * 0.4)
        prof.push([Math.max(0.01, r), z])
      }
      if (hollow) {
        for (let i = steps; i >= 0; i--) {
          const a = (i / steps) * (Math.PI / 2)
          const r = Math.cos(a) * 0.68
          const z = (inv ? -1 : 1) * (Math.sin(a) * (h * 0.78) - h * 0.4)
          prof.push([Math.max(0.01, r), z])
        }
      } else {
        prof.push([0.01, prof[0][1]])
      }
      return { op: 'revolve', profile: prof, arcDeg: 360 }
    },
  },
  {
    id: 'oval_capsule', family: 'base', label: 'Oval / capsule',
    hint: 'stretch(0.6..2.0),flatten(0.4..1.2),fill',
    expand(p) {
      const stretch = clamp(p.stretch, 0.6, 1.9, 1.25)
      const flat = clamp(p.flatten, 0.45, 1.15, 0.82)
      const prof = []
      for (let i = 0; i <= 16; i++) {
        const a = -Math.PI / 2 + (i / 16) * Math.PI
        prof.push([Math.max(0.01, Math.cos(a) * 0.62 * flat), Math.sin(a) * 0.68 * stretch])
      }
      return { op: 'revolve', profile: prof, arcDeg: 360, rot: [0, 90, 0] }
    },
  },
  {
    id: 'cone_nose', family: 'base', label: 'Cone / nose',
    hint: 'bluntness(0=sharp..1=ogive),height,fill',
    expand(p) {
      const blunt = clamp(p.bluntness, 0, 1, 0.45)
      const h = clamp(p.height, 0.8, 1.8, 1.35)
      const prof = []
      for (let i = 0; i <= 12; i++) {
        const t = i / 12
        const r = Math.max(0.01, 0.72 * Math.pow(1 - t, 1 - blunt * 0.45))
        prof.push([r, -h * 0.5 + t * h])
      }
      prof.push([0.01, -h * 0.5])
      return { op: 'revolve', profile: prof, arcDeg: 360 }
    },
  },
  {
    id: 'pyramid_poly', family: 'base', label: 'Polygon / star',
    hint: 'sides(3..10),star(bool),taper(0..1)',
    expand(p) {
      const isStar = bool(p.star, false)
      const sides = Math.round(clamp(p.sides, 3, 10, isStar ? 5 : 6))
      const taper = clamp(p.taper, 0, 0.95, 0)
      if (isStar) return { op: 'extrude', points: starPts(sides, 0.88, 0.42), depth: 0.42, bevel: 0.03 }
      if (taper > 0.1) {
        return {
          op: 'loft',
          sections: [
            { z: -0.62, shape: 'poly', sides, rx: 0.82, ry: 0.82 },
            { z: 0.62, shape: 'poly', sides, rx: Math.max(0.06, 0.82 * (1 - taper)), ry: Math.max(0.06, 0.82 * (1 - taper)) },
          ],
        }
      }
      return { op: 'extrude', points: regularPolyPts(sides, 0.82), depth: 0.76, bevel: 0.04 }
    },
  },
  {
    id: 'compartment_box', family: 'base', label: 'Hollow box',
    hint: 'dividers(0..3),wall,edgeStyle',
    expand(p) {
      const divs = Math.round(clamp(p.dividers, 0, 3, 2))
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'chamfered')
      const children = [
        { op: 'extrude', points: rectPts(1.55, 1.0, edgeStyle), depth: 0.14, pos: [0, 0, -0.34] },
        { op: 'extrude', points: rectPts(1.55, 0.11, 'blocky'), depth: 0.68, pos: [0, -0.45, 0] },
        { op: 'extrude', points: rectPts(1.55, 0.11, 'blocky'), depth: 0.68, pos: [0, 0.45, 0] },
        { op: 'extrude', points: rectPts(0.11, 1.0, 'blocky'), depth: 0.68, pos: [-0.72, 0, 0] },
        { op: 'extrude', points: rectPts(0.11, 1.0, 'blocky'), depth: 0.68, pos: [0.72, 0, 0] },
      ]
      for (let i = 1; i <= divs; i++) {
        const x = -0.72 + (1.44 * i) / (divs + 1)
        children.push({ op: 'extrude', points: rectPts(0.08, 0.84, 'blocky'), depth: 0.52, pos: [x, 0, -0.06] })
      }
      return { op: 'compose', children }
    },
  },

  // ── Family 2: Handles, Bars, Arches & Pipes (11) ──────────────────────────
  {
    id: 'arch_handle', family: 'bars', label: 'Arch handle', mountWall: 'outward',
    hint: 'span(0.6..1.6),projection(0.4..1.2),edgeStyle,mountPlane(outward|flat)',
    expand(p) {
      const span = clamp(p.span, 0.6, 1.6, 1.15)
      const proj = clamp(p.projection, 0.35, 1.25, 0.72)
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'round')
      const flat = pickEnum(p.mountPlane, MOUNT_PLANES, 'outward') === 'flat'
      const section = crossSectionForEdge(edgeStyle)
      const path = []
      const steps = edgeStyle === 'blocky' ? 4 : edgeStyle === 'chamfered' ? 6 : 12
      for (let i = 0; i <= steps; i++) {
        const a = -Math.PI / 2 + (i / steps) * Math.PI
        const out = Math.cos(a) * proj
        const along = Math.sin(a) * (span * 0.62)
        path.push(flat ? [out - 0.15, 0, along] : [0, -out, along])
      }
      return { op: 'sweep', path, rStart: 0.14, rEnd: 0.14, section, mountWall: flat ? 'flat' : 'outward' }
    },
  },
  {
    id: 'u_handle', family: 'bars', label: 'U-bar handle', mountWall: 'outward',
    hint: 'span,projection,edgeStyle',
    expand(p) {
      const span = clamp(p.span, 0.6, 1.6, 1.18) * 0.58
      const proj = clamp(p.projection, 0.35, 1.2, 0.62)
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'chamfered')
      const section = crossSectionForEdge(edgeStyle)
      const path = edgeStyle === 'round'
        ? [[0, 0, -span], [0, -proj * 0.85, -span], [0, -proj, -span * 0.72], [0, -proj, span * 0.72], [0, -proj * 0.85, span], [0, 0, span]]
        : [[0, 0, -span], [0, -proj, -span], [0, -proj, span], [0, 0, span]]
      return { op: 'sweep', path, smooth: edgeStyle === 'round', rStart: 0.13, rEnd: 0.13, section, mountWall: 'outward' }
    },
  },
  {
    id: 'flat_arc', family: 'bars', label: 'Flat arc / rail', mountWall: 'flat',
    hint: 'fill(solid|hollow),grooves(0..3),edgeStyle',
    expand(p) {
      const hollow = pickEnum(p.fill, FILL_MODES, 'hollow') === 'hollow'
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'round')
      const steps = edgeStyle === 'blocky' ? 4 : edgeStyle === 'chamfered' ? 6 : 16
      const pts = []
      for (let i = 0; i <= steps; i++) {
        const a = -Math.PI / 2 + (i / steps) * Math.PI
        pts.push([Math.cos(a) * 0.76 - 0.18, Math.sin(a) * 0.76])
      }
      if (hollow) {
        for (let i = steps; i >= 0; i--) {
          const a = -Math.PI / 2 + (i / steps) * Math.PI
          pts.push([Math.cos(a) * 0.50 - 0.18, Math.sin(a) * 0.50])
        }
      }
      return { op: 'extrude', axis: 'y', points: pts, depth: 0.22, bevel: 0.02, mountWall: 'flat' }
    },
  },
  {
    id: 'straight_bar', family: 'bars', label: 'Bar / pipe',
    hint: 'radius,fill(solid|hollow),flange(bool),edgeStyle',
    expand(p) {
      const r = clamp(p.radius, 0.14, 0.55, 0.28)
      const hollow = pickEnum(p.fill, FILL_MODES, 'hollow') === 'hollow'
      const flange = bool(p.flange, false)
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'round')
      const children = [{ op: 'sweep', path: [[0, 0, -0.85], [0, 0, 0.85]], rStart: r, rEnd: r, section: crossSectionForEdge(edgeStyle), hollow }]
      if (flange) children.push({ op: 'revolve', profile: [[r * 0.75, -0.88], [r * 1.55, -0.88], [r * 1.55, -0.74], [r * 0.75, -0.74]], arcDeg: 360 })
      return children.length === 1 ? children[0] : { op: 'compose', children }
    },
  },
  {
    id: 'elbow_pipe', family: 'bars', label: 'Bent pipe',
    hint: 'angleDeg(30..180),flare(0.6..1.8),flange(bool),edgeStyle',
    expand(p) {
      const ang = (clamp(p.angleDeg, 30, 180, 90) * Math.PI) / 180
      const flare = clamp(p.flare, 0.6, 1.8, 1.0)
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'round')
      const path = []
      for (let i = 0; i <= 8; i++) {
        const a = (i / 8) * ang
        path.push([Math.sin(a) * 0.82 - 0.28, 0, -0.45 + (1 - Math.cos(a)) * 0.82])
      }
      const children = [{ op: 'sweep', path, rStart: 0.24, rEnd: 0.24 * flare, section: crossSectionForEdge(edgeStyle), hollow: pickEnum(p.fill, FILL_MODES, 'hollow') === 'hollow' }]
      if (bool(p.flange, true)) children.push({ op: 'revolve', profile: [[0.18, -0.52], [0.40, -0.52], [0.40, -0.40], [0.18, -0.40]], arcDeg: 360, pos: [-0.28, 0, 0] })
      return children.length === 1 ? children[0] : { op: 'compose', children }
    },
  },
  {
    id: 's_bend', family: 'bars', label: 'S-bend pipe',
    hint: 'offset(0.2..1.0),flare,edgeStyle',
    expand(p) {
      const off = clamp(p.offset, 0.2, 1.0, 0.56)
      const flare = clamp(p.flare, 0.7, 1.6, 1.0)
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'round')
      return {
        op: 'sweep',
        path: [[-off * 0.5, 0, -0.82], [-off * 0.5, 0, -0.28], [off * 0.5, 0, 0.28], [off * 0.5, 0, 0.82]],
        rStart: 0.23, rEnd: 0.23 * flare, section: crossSectionForEdge(edgeStyle), hollow: true,
      }
    },
  },
  {
    id: 't_junction', family: 'bars', label: 'T-junction',
    hint: 'radius,flange(bool)',
    expand(p) {
      const r = clamp(p.radius, 0.16, 0.36, 0.24)
      return {
        op: 'compose',
        children: [
          { op: 'sweep', path: [[-0.82, 0, 0], [0.82, 0, 0]], rStart: r, rEnd: r, hollow: true },
          { op: 'sweep', path: [[0, 0, 0], [0, 0, 0.82]], rStart: r * 0.94, rEnd: r * 0.94, hollow: true },
        ],
      }
    },
  },
  {
    id: 'fork_pipe', family: 'bars', label: 'Y-splitter',
    hint: 'spreadDeg(25..75),flare',
    expand(p) {
      const spread = Math.sin((clamp(p.spreadDeg, 25, 75, 42) * Math.PI) / 180) * 0.85
      const flare = clamp(p.flare, 0.7, 1.6, 1.08)
      return {
        op: 'compose',
        children: [
          { op: 'sweep', path: [[0, 0, -0.86], [0, 0, -0.10], [0, 0, 0.10]], rStart: 0.26, rEnd: 0.24, hollow: true },
          { op: 'sweep', path: [[0, 0, -0.05], [-spread * 0.45, 0, 0.35], [-spread, 0, 0.84]], rStart: 0.22, rEnd: 0.22 * flare, hollow: true },
          { op: 'sweep', path: [[0, 0, -0.05], [spread * 0.45, 0, 0.35], [spread, 0, 0.84]], rStart: 0.22, rEnd: 0.22 * flare, hollow: true },
        ],
      }
    },
  },
  {
    id: 'funnel_nozzle', family: 'bars', label: 'Flared spout',
    hint: 'flare(1.1..2.4),curve(0..1),hollow(bool)',
    expand(p) {
      const flare = clamp(p.flare, 1.1, 2.4, 1.75)
      const curve = clamp(p.curve, 0, 1, 0.55)
      return {
        op: 'sweep',
        path: [[0, 0, -0.82], [curve * 0.15, 0, -0.25], [curve * 0.48, 0, 0.35], [curve * 0.72, 0, 0.80]],
        rStart: 0.22, rEnd: 0.22 * flare, hollow: bool(p.hollow, true),
      }
    },
  },
  {
    id: 'u_channel', family: 'bars', label: 'U-channel / chute',
    hint: 'width,depth,edgeStyle',
    expand(p) {
      const w = clamp(p.width, 0.6, 1.5, 0.95) * 0.5
      const h = clamp(p.depth, 0.3, 1.0, 0.52)
      const t = 0.14
      const pts = [[-w, h * 0.5], [-w, -h * 0.5], [w, -h * 0.5], [w, h * 0.5], [w - t, h * 0.5], [w - t, -h * 0.5 + t], [-w + t, -h * 0.5 + t], [-w + t, h * 0.5]]
      return { op: 'extrude', axis: 'y', points: pts, depth: 1.45, bevel: 0.02 }
    },
  },
  {
    id: 'coil_pipe', family: 'bars', label: 'Spiral coil',
    hint: 'turns(1.5..4),taper(0.2..1.0)',
    expand(p) {
      const turns = clamp(p.turns, 1.5, 4, 2.5)
      const taper = clamp(p.taper, 0.25, 1.0, 0.85)
      const path = []
      const n = 28
      for (let i = 0; i <= n; i++) {
        const u = i / n
        const a = u * turns * Math.PI * 2
        const r = 0.56 * (1 - (1 - taper) * u)
        path.push([Math.cos(a) * r, Math.sin(a) * r, -0.75 + u * 1.5])
      }
      return { op: 'sweep', path, rStart: 0.13, rEnd: 0.13 * taper }
    },
  },

  // ── Family 3: Rings, Collars & Cups (6) ───────────────────────────────────
  {
    id: 'ring_collar', family: 'rings', label: 'Ring / collar',
    hint: 'wall(0.1..0.45),height(0.2..1.2),edgeStyle',
    expand(p) {
      const wall = clamp(p.wall, 0.1, 0.45, 0.22)
      const h = clamp(p.height, 0.2, 1.2, 0.44) * 0.5
      const ro = 0.84, ri = Math.max(0.2, ro - wall)
      return { op: 'revolve', profile: [[ri, -h], [ro, -h], [ro, h], [ri, h], [ri, -h]], arcDeg: 360 }
    },
  },
  {
    id: 'flanged_ring', family: 'rings', label: 'Flanged collar',
    hint: 'flangeR(0.8..1.25),height',
    expand(p) {
      const fl = clamp(p.flangeR, 0.85, 1.2, 1.04)
      const h = clamp(p.height, 0.4, 1.2, 0.9) * 0.5
      return {
        op: 'revolve',
        profile: [[0.48, -h], [fl, -h], [fl, -h + 0.18], [0.74, -h + 0.18], [0.74, h], [0.48, h], [0.48, -h]],
        arcDeg: 360,
      }
    },
  },
  {
    id: 'ribbed_collar', family: 'rings', label: 'Ribbed grip',
    hint: 'ribs(6..16),height',
    expand(p) {
      const ribs = Math.round(clamp(p.ribs, 6, 16, 10))
      const h = clamp(p.height, 0.4, 1.3, 0.96) * 0.5
      return {
        op: 'compose',
        children: [
          { op: 'revolve', profile: [[0.50, -h], [0.78, -h], [0.78, h], [0.50, h], [0.50, -h]], arcDeg: 360 },
          { op: 'sweep', path: [[0.79, 0, -h * 0.86], [0.79, 0, h * 0.86]], rStart: 0.10, rEnd: 0.10, repeat: { count: ribs, axis: 'z' } },
        ],
      }
    },
  },
  {
    id: 'stepped_bushing', family: 'rings', label: 'Stepped collar',
    hint: 'height',
    expand(p) {
      const h = clamp(p.height, 0.6, 1.4, 1.15) * 0.5
      return {
        op: 'revolve',
        profile: [[0.38, -h], [0.92, -h], [0.92, -h * 0.35], [0.74, -h * 0.35], [0.74, h * 0.35], [0.58, h * 0.35], [0.58, h], [0.38, h], [0.38, -h]],
        arcDeg: 360,
      }
    },
  },
  {
    id: 'split_clip', family: 'rings', label: 'Split C-clip',
    hint: 'gapDeg(35..120),height',
    expand(p) {
      const arc = 360 - clamp(p.gapDeg, 35, 130, 75)
      const h = clamp(p.height, 0.25, 1.0, 0.58) * 0.5
      return { op: 'revolve', profile: [[0.56, -h], [0.86, -h], [0.86, h], [0.56, h], [0.56, -h]], arcDeg: arc }
    },
  },
  {
    id: 'bowl_cup', family: 'rings', label: 'Cup / bowl',
    hint: 'flare(0.8..1.5),height',
    expand(p) {
      const flare = clamp(p.flare, 0.85, 1.5, 1.18)
      const h = clamp(p.height, 0.45, 1.35, 0.96) * 0.5
      const rB = 0.56, rT = Math.min(0.96, rB * flare)
      return {
        op: 'revolve',
        profile: [[0.01, -h], [rB, -h], [rT, h], [rT - 0.12, h], [rB - 0.10, -h + 0.14], [0.01, -h + 0.14]],
        arcDeg: 360,
      }
    },
  },

  // ── Family 4: Brackets, Mounts & Surface Details (8) ──────────────────────
  {
    id: 'l_bracket', family: 'brackets', label: 'L-bracket',
    hint: 'gusset(bool),edgeStyle',
    expand(p) {
      const gusset = bool(p.gusset, true)
      const pts = [[-0.72, -0.72], [0.78, -0.72], [0.78, -0.44], [-0.44, -0.44], [-0.44, 0.78], [-0.72, 0.78]]
      const children = [{ op: 'extrude', axis: 'y', points: pts, depth: 0.72, bevel: 0.03 }]
      if (gusset) children.push({ op: 'extrude', axis: 'y', points: [[-0.44, -0.44], [0.46, -0.44], [-0.44, 0.46]], depth: 0.16 })
      return { op: 'compose', children }
    },
  },
  {
    id: 'u_bracket', family: 'brackets', label: 'U-bracket',
    hint: 'span,height',
    expand(p) {
      const w = clamp(p.span, 0.7, 1.5, 1.15) * 0.5
      const h = clamp(p.height, 0.5, 1.3, 0.92) * 0.5
      const t = 0.22
      const pts = [[-w, h], [-w, -h], [w, -h], [w, h], [w - t, h], [w - t, -h + t], [-w + t, -h + t], [-w + t, h]]
      return { op: 'extrude', axis: 'y', points: pts, depth: 0.68, bevel: 0.03 }
    },
  },
  {
    id: 'gusset_rib', family: 'brackets', label: 'Support rib',
    hint: 'curve(bool),thickness',
    expand(p) {
      const curved = bool(p.curve, false)
      const pts = curved
        ? [[-0.76, -0.64], [0.76, -0.64], [0.22, -0.22], [-0.26, 0.22], [-0.76, 0.76]]
        : [[-0.76, -0.64], [0.76, -0.64], [-0.76, 0.76]]
      return { op: 'extrude', axis: 'y', points: pts, depth: clamp(p.thickness, 0.14, 0.45, 0.22), bevel: 0.02 }
    },
  },
  {
    id: 'slotted_plate', family: 'brackets', label: 'Slotted plate',
    hint: 'slots(1..3),edgeStyle',
    expand(p) {
      const slots = Math.round(clamp(p.slots, 1, 3, 2))
      const children = [{ op: 'extrude', points: rectPts(1.6, 0.76, 'round'), depth: 0.20, bevel: 0.02 }]
      for (let i = 0; i < slots; i++) {
        const x = slots === 1 ? 0 : -0.45 + (0.9 * i) / (slots - 1)
        children.push({ op: 'extrude', points: rectPts(0.28, 0.34, 'round'), depth: 0.28, pos: [x, 0, 0], role: 'cutout' })
      }
      return { op: 'compose', children }
    },
  },
  {
    id: 'saddle_clamp', family: 'brackets', label: 'Pipe clamp',
    hint: 'pipeR',
    expand(p) {
      const r = clamp(p.pipeR, 0.32, 0.56, 0.44)
      const pts = [[-0.92, -0.35], [-r - 0.16, -0.35]]
      for (let i = 0; i <= 10; i++) {
        const a = Math.PI - (i / 10) * Math.PI
        pts.push([Math.cos(a) * (r + 0.16), -0.35 + Math.sin(a) * (r + 0.16)])
      }
      pts.push([0.92, -0.35], [0.92, -0.18], [r + 0.02, -0.18])
      for (let i = 0; i <= 10; i++) {
        const a = (i / 10) * Math.PI
        pts.push([Math.cos(a) * r, -0.35 + Math.sin(a) * r])
      }
      pts.push([-0.92, -0.18])
      return { op: 'extrude', axis: 'y', points: pts, depth: 0.56, bevel: 0.02 }
    },
  },
  {
    id: 'hook_loop', family: 'brackets', label: 'Hook / loop', mountWall: 'outward',
    hint: 'curve,edgeStyle',
    expand(p) {
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'round')
      const path = [[0, 0, 0.65], [0, -0.22, 0.38], [0, -0.36, -0.24], [0, -0.68, -0.58], [0, -0.92, -0.28], [0, -0.82, 0.08]]
      return { op: 'sweep', path, rStart: 0.14, rEnd: 0.12, section: crossSectionForEdge(edgeStyle), mountWall: 'outward' }
    },
  },
  {
    id: 'mounting_boss', family: 'brackets', label: 'Mounting post',
    hint: 'height,outerR',
    expand(p) {
      const r = clamp(p.outerR, 0.32, 0.68, 0.48)
      const h = clamp(p.height, 0.5, 1.3, 0.92) * 0.5
      return {
        op: 'revolve',
        profile: [[r * 0.42, -h], [r * 1.35, -h], [r * 1.15, -h + 0.22], [r, -h + 0.36], [r, h], [r * 0.42, h], [r * 0.42, -h]],
        arcDeg: 360,
      }
    },
  },
  {
    id: 'badge_plaque', family: 'brackets', label: 'Badge / buttons', mountWall: 'flat',
    hint: 'shape(triangle|circle|shield|row|star),invert(bool),relief(raised|inset)',
    expand(p) {
      const shape = pickEnum(p.shape, ['triangle', 'circle', 'shield', 'row', 'star'], 'triangle')
      const inv = bool(p.invert, false)
      const inset = pickEnum(p.relief, ['raised', 'inset'], 'raised') === 'inset'
      if (shape === 'row') {
        return {
          op: 'compose', mountWall: 'flat',
          children: [-0.52, 0, 0.52].map(x => ({ op: 'extrude', axis: 'y', points: rectPts(0.34, 0.34, 'chamfered'), depth: 0.22, pos: [x, 0, 0], role: inset ? 'cutout' : 'solid' })),
        }
      }
      const pts = shape === 'triangle'
        ? (inv ? [[-0.68, 0.56], [0.68, 0.56], [0, -0.68]] : [[-0.68, -0.56], [0.68, -0.56], [0, 0.68]])
        : shape === 'star' ? starPts(5, 0.72, 0.34)
        : shape === 'shield' ? [[-0.58, 0.66], [0.58, 0.66], [0.58, -0.08], [0, -0.72], [-0.58, -0.08]]
        : regularPolyPts(18, 0.68)
      return { op: 'extrude', axis: 'y', points: pts, depth: 0.20, bevel: 0.03, mountWall: 'flat', role: inset ? 'cutout' : 'solid' }
    },
  },

  // ── Family 5: Wings, Fins, Spikes & Contours (9) ──────────────────────────
  {
    id: 'spoiler_wing', family: 'aero', label: 'Spoiler / wing',
    hint: 'struts(0..2),endplates(bool),edgeStyle',
    expand(p) {
      const struts = Math.round(clamp(p.struts, 0, 2, 2))
      const endplates = bool(p.endplates, true)
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'chamfered')
      const children = [{ op: 'extrude', points: rectPts(1.62, 0.54, edgeStyle), depth: 0.14, pos: [0, 0, 0.36], rot: [-10, 0, 0] }]
      if (struts >= 1) {
        const xs = struts === 1 ? [0] : [-0.46, 0.46]
        for (const x of xs) children.push({ op: 'extrude', axis: 'x', points: [[-0.22, -0.52], [0.22, -0.52], [0.12, 0.36], [-0.14, 0.36]], depth: 0.12, pos: [x, 0, 0] })
      }
      if (endplates) {
        for (const side of [-0.82, 0.82]) children.push({ op: 'extrude', axis: 'x', points: [[-0.34, 0.10], [0.34, 0.14], [0.28, 0.56], [-0.24, 0.52]], depth: 0.09, pos: [side, 0, 0] })
      }
      return { op: 'compose', children }
    },
  },
  {
    id: 'airfoil_wing', family: 'aero', label: 'Tapered wing',
    hint: 'sweep(0..1),taper(0.2..0.9)',
    expand(p) {
      const sweep = clamp(p.sweep, 0, 1, 0.55)
      const taper = clamp(p.taper, 0.2, 0.9, 0.42)
      return {
        op: 'loft',
        sections: [
          { z: -0.78, shape: 'airfoil', rx: 0.78, ry: 0.24, x: -0.18 },
          { z: 0.0, shape: 'airfoil', rx: 0.78 * (0.5 + taper * 0.5), ry: 0.20, x: sweep * 0.24 },
          { z: 0.78, shape: 'airfoil', rx: 0.78 * taper, ry: 0.13, x: sweep * 0.65 },
        ],
      }
    },
  },
  {
    id: 'dorsal_fin', family: 'aero', label: 'Swept fin',
    hint: 'sweep(0..1),notch(0..0.8),ribs(0..4),edgeStyle',
    expand(p) {
      const sweep = clamp(p.sweep, 0.1, 1.0, 0.55)
      const notch = clamp(p.notch, 0, 0.75, 0.32)
      const ribs = Math.round(clamp(p.ribs, 0, 4, 0))
      const pts = [
        [-0.76, -0.58], [0.70, -0.58], [0.46 - notch * 0.35, -0.06],
        [0.58 - notch * 0.55, 0.22], [0.34 + sweep * 0.42, 0.72], [-0.04 + sweep * 0.18, 0.62], [-0.46, 0.06],
      ]
      const children = [{ op: 'extrude', axis: 'y', points: pts, depth: 0.22, bevel: 0.03 }]
      for (let i = 0; i < ribs; i++) {
        const z = -0.34 + i * 0.24
        children.push({ op: 'sweep', path: [[-0.36 + i * 0.08, 0, z], [0.32 - i * 0.05, 0, z + 0.05]], rStart: 0.075, rEnd: 0.055 })
      }
      return children.length === 1 ? children[0] : { op: 'compose', children }
    },
  },
  {
    id: 'crescent_blade', family: 'aero', label: 'Crescent wing',
    hint: 'curve(0.2..1.0)',
    expand(p) {
      const c = clamp(p.curve, 0.2, 1.0, 0.72)
      return {
        op: 'loft',
        sections: [
          { z: -0.76, shape: 'airfoil', rx: 0.68, ry: 0.22, x: -0.18 },
          { z: -0.12, shape: 'airfoil', rx: 0.58, ry: 0.19, x: 0.04 },
          { z: 0.44, shape: 'airfoil', rx: 0.40, ry: 0.15, x: c * 0.48 },
          { z: 0.84, shape: 'airfoil', rx: 0.16, ry: 0.09, x: c * 0.84 },
        ],
      }
    },
  },
  {
    id: 'spike_row', family: 'aero', label: 'Spikes / ridge',
    hint: 'count(1..6),curve(0..1),edgeStyle',
    expand(p) {
      const count = Math.round(clamp(p.count, 1, 6, 3))
      const curve = clamp(p.curve, 0, 1, 0.35)
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'chamfered')
      const children = [{ op: 'extrude', points: rectPts(1.56, 0.42, edgeStyle), depth: 0.18, pos: [0, 0, -0.46] }]
      for (let i = 0; i < count; i++) {
        const x = count === 1 ? 0 : -0.56 + (1.12 * i) / (count - 1)
        const h = 0.58 + (i === Math.floor(count / 2) ? 0.18 : 0)
        children.push({
          op: 'sweep',
          path: [[x, 0, -0.38], [x - curve * 0.08, 0, -0.38 + h * 0.55], [x - curve * 0.22, 0, -0.38 + h]],
          rStart: Math.min(0.20, 0.55 / count + 0.05), rEnd: 0.025, section: crossSectionForEdge(edgeStyle),
        })
      }
      return { op: 'compose', children }
    },
  },
  {
    id: 'hood_scoop', family: 'aero', label: 'Scoop / visor',
    hint: 'fill(solid|hollow),taper,edgeStyle',
    expand(p) {
      const edgeStyle = pickEnum(p.edgeStyle, EDGE_STYLES, 'round')
      const shape = loftShapeForEdge(edgeStyle)
      return {
        op: 'loft',
        sections: [
          { z: -0.68, shape, rx: 0.78, ry: 0.42 },
          { z: -0.08, shape, rx: 0.68, ry: 0.44, y: 0.05 },
          { z: 0.46, shape: 'oval', rx: 0.52, ry: 0.30, y: 0.12 },
          { z: 0.82, shape: 'oval', rx: 0.30, ry: 0.12, y: 0.16 },
        ],
        hollow: pickEnum(p.fill, FILL_MODES, 'hollow') === 'hollow',
      }
    },
  },
  {
    id: 'grip_handle', family: 'aero', label: 'Contoured grip',
    hint: 'guard(bool)',
    expand(p) {
      const children = [{
        op: 'revolve',
        profile: [[0.01, -0.82], [0.34, -0.80], [0.24, -0.38], [0.30, 0.0], [0.23, 0.42], [0.32, 0.78], [0.01, 0.82]],
        arcDeg: 360,
      }]
      if (bool(p.guard, true)) children.push({ op: 'extrude', points: rectPts(1.18, 0.36, 'chamfered'), depth: 0.16, pos: [0, 0, 0.58] })
      return children.length === 1 ? children[0] : { op: 'compose', children }
    },
  },
  {
    id: 'corrugated_strip', family: 'aero', label: 'Wavy trim',
    hint: 'waves(3..8)',
    expand(p) {
      const waves = Math.round(clamp(p.waves, 3, 8, 5))
      const pts = []
      const n = waves * 6
      for (let i = 0; i <= n; i++) {
        const u = i / n
        pts.push([-0.82 + u * 1.64, 0.18 + Math.sin(u * waves * Math.PI * 2) * 0.14])
      }
      for (let i = n; i >= 0; i--) {
        const u = i / n
        pts.push([-0.82 + u * 1.64, -0.18 + Math.sin(u * waves * Math.PI * 2) * 0.14])
      }
      return { op: 'extrude', axis: 'y', points: pts, depth: 0.46, bevel: 0.02 }
    },
  },
  {
    id: 'crown_crest', family: 'aero', label: 'Crown / crest',
    hint: 'points(5..12)',
    expand(p) {
      const n = Math.round(clamp(p.points, 5, 12, 8))
      return {
        op: 'compose',
        children: [
          { op: 'revolve', profile: [[0.56, -0.44], [0.80, -0.44], [0.80, 0.04], [0.56, 0.04], [0.56, -0.44]], arcDeg: 360 },
          { op: 'sweep', path: [[0.68, 0, 0.0], [0.76, 0, 0.56]], rStart: 0.14, rEnd: 0.03, repeat: { count: n, axis: 'z' } },
        ],
      }
    },
  },

  // ── Family 6: Cutouts, Vents & Openings (5) ───────────────────────────────
  {
    id: 'arched_opening', family: 'cutouts', label: 'Arched opening', mountWall: 'flat',
    hint: 'archRatio',
    expand() {
      const pts = [[-0.78, -0.68], [0.78, -0.68], [0.78, 0.68], [-0.78, 0.68]]
      const hole = [[-0.42, -0.68], [-0.42, 0.02]]
      for (let i = 0; i <= 10; i++) {
        const a = Math.PI - (i / 10) * Math.PI
        hole.push([Math.cos(a) * 0.42, 0.02 + Math.sin(a) * 0.42])
      }
      hole.push([0.42, -0.68])
      return {
        op: 'compose',
        children: [
          { op: 'extrude', axis: 'y', points: pts, depth: 0.22 },
          { op: 'extrude', axis: 'y', points: hole, depth: 0.30, role: 'cutout' },
        ],
      }
    },
  },
  {
    id: 'vent_louver', family: 'cutouts', label: 'Vent / louver', mountWall: 'flat',
    hint: 'slots(3..6)',
    expand(p) {
      const slots = Math.round(clamp(p.slots, 3, 6, 4))
      const children = [{ op: 'extrude', axis: 'y', points: rectPts(1.48, 1.06, 'chamfered'), depth: 0.18 }]
      for (let i = 0; i < slots; i++) {
        const z = -0.34 + (0.68 * i) / (slots - 1)
        children.push({ op: 'extrude', axis: 'y', points: rectPts(1.06, 0.10, 'round'), depth: 0.26, pos: [0, 0, z], role: 'cutout' })
      }
      return { op: 'compose', children }
    },
  },
  {
    id: 'keyhole_slot', family: 'cutouts', label: 'Keyhole slot', mountWall: 'flat',
    hint: 'depth',
    expand() {
      return {
        op: 'compose',
        children: [
          { op: 'extrude', axis: 'y', points: rectPts(1.12, 1.32, 'round'), depth: 0.22 },
          { op: 'extrude', axis: 'y', points: regularPolyPts(14, 0.30), depth: 0.30, pos: [0, 0, -0.22], role: 'cutout' },
          { op: 'extrude', axis: 'y', points: rectPts(0.24, 0.62, 'round'), depth: 0.30, pos: [0, 0, 0.16], role: 'cutout' },
        ],
      }
    },
  },
  {
    id: 'hex_socket', family: 'cutouts', label: 'Hex socket',
    hint: 'depth',
    expand() {
      return {
        op: 'compose',
        children: [
          { op: 'revolve', profile: [[0.01, -0.34], [0.84, -0.34], [0.84, 0.34], [0.01, 0.34]], arcDeg: 360 },
          { op: 'extrude', points: regularPolyPts(6, 0.46), depth: 0.46, pos: [0, 0, 0.14], role: 'cutout' },
        ],
      }
    },
  },
  {
    id: 'rib_pattern', family: 'cutouts', label: 'Grip grooves', mountWall: 'flat',
    hint: 'count(3..7)',
    expand(p) {
      const count = Math.round(clamp(p.count, 3, 7, 5))
      const children = [{ op: 'extrude', axis: 'y', points: rectPts(1.48, 0.88, 'chamfered'), depth: 0.20 }]
      for (let i = 0; i < count; i++) {
        const x = -0.52 + (1.04 * i) / (count - 1)
        children.push({ op: 'sweep', path: [[x, -0.11, -0.32], [x, -0.11, 0.32]], rStart: 0.055, rEnd: 0.055 })
      }
      return { op: 'compose', children }
    },
  },

  // ── Family 7: Hinges, Doors, Wheels & Click-Stop Mechanisms (16 — 1:1 with rumi_joints.py) ──
  {
    id: 'compact_hinge', family: 'mechanisms', label: 'Flush hinge', jointsRecipe: 'K.pin_hinge',
    hint: 'angleDeg(0..110)',
    expand(p) {
      const open = clamp(p.angleDeg, 0, 110, 42)
      return {
        op: 'compose',
        children: [
          { op: 'extrude', points: rectPts(0.84, 0.72, 'chamfered'), depth: 0.18, pos: [-0.48, 0, 0] },
          { op: 'revolve', profile: [[0.01, -0.32], [0.13, -0.32], [0.13, 0.32], [0.01, 0.32]], arcDeg: 360, rot: [90, 0, 0] },
          { op: 'extrude', points: rectPts(0.84, 0.72, 'chamfered'), depth: 0.18, pos: [0.46, 0, 0.18], rot: [0, -open, 0] },
        ],
      }
    },
  },
  {
    id: 'barrel_hinge', family: 'mechanisms', label: 'Barrel hinge', jointsRecipe: 'K.pin_hinge',
    hint: 'style(pin|snap)',
    expand() {
      return {
        op: 'compose',
        children: [
          { op: 'revolve', profile: [[0.01, -0.78], [0.18, -0.78], [0.18, 0.78], [0.01, 0.78]], arcDeg: 360 },
          { op: 'revolve', profile: [[0.20, -0.64], [0.36, -0.64], [0.36, -0.10], [0.20, -0.10]], arcDeg: 360 },
          { op: 'revolve', profile: [[0.20, 0.10], [0.36, 0.10], [0.36, 0.64], [0.20, 0.64]], arcDeg: 360 },
          { op: 'extrude', axis: 'y', points: [[0.22, -0.62], [0.92, -0.62], [0.92, -0.12], [0.22, -0.12]], depth: 0.16 },
          { op: 'extrude', axis: 'y', points: [[-0.92, 0.12], [-0.22, 0.12], [-0.22, 0.62], [-0.92, 0.62]], depth: 0.16 },
        ],
      }
    },
  },
  {
    id: 'living_hinge', family: 'mechanisms', label: 'Living hinge', jointsRecipe: 'K.living_hinge',
    hint: 'slots(3..6)',
    expand(p) {
      const slots = Math.round(clamp(p.slots, 3, 6, 4))
      const children = [
        { op: 'extrude', points: rectPts(0.56, 1.0, 'chamfered'), depth: 0.22, pos: [-0.56, 0, 0] },
        { op: 'extrude', points: rectPts(0.56, 1.0, 'chamfered'), depth: 0.22, pos: [0.56, 0, 0] },
        { op: 'extrude', points: rectPts(0.62, 0.96, 'blocky'), depth: 0.08, pos: [0, 0, -0.05] },
      ]
      for (let i = 0; i < slots; i++) {
        const x = -0.20 + (0.40 * i) / (slots - 1)
        children.push({ op: 'extrude', points: rectPts(0.05, 0.72, 'blocky'), depth: 0.16, pos: [x, 0, -0.05], role: 'cutout' })
      }
      return { op: 'compose', children }
    },
  },
  {
    id: 'ball_socket', family: 'mechanisms', label: 'Ball & socket', jointsRecipe: 'K.ball_socket',
    hint: 'tiltDeg',
    expand() {
      const socket = []
      for (let i = 0; i <= 10; i++) {
        const a = -0.35 + (i / 10) * 1.9
        socket.push([Math.max(0.02, Math.cos(a) * 0.56), Math.sin(a) * 0.56 - 0.15])
      }
      return {
        op: 'compose',
        children: [
          { op: 'revolve', profile: socket, arcDeg: 300 },
          { op: 'revolve', profile: Array.from({ length: 13 }, (_, i) => { const a = -Math.PI / 2 + (i / 12) * Math.PI; return [Math.max(0.01, Math.cos(a) * 0.36), Math.sin(a) * 0.36 + 0.16] }), arcDeg: 360 },
          { op: 'sweep', path: [[0, 0, 0.42], [0.22, 0, 0.92]], rStart: 0.14, rEnd: 0.14 },
        ],
      }
    },
  },
  {
    id: 'opening_door', family: 'mechanisms', label: 'Hinged door', jointsRecipe: 'K.pin_hinge', mountWall: 'flat',
    hint: 'hingeEdge(top|side|bottom),holdOpen(bool)',
    expand(p) {
      const edge = pickEnum(p.hingeEdge, ['top', 'side', 'bottom'], 'top')
      const frame = [
        { op: 'extrude', axis: 'y', points: rectPts(1.36, 1.06, 'chamfered'), depth: 0.14, pos: [0, 0.14, 0] },
        { op: 'extrude', axis: 'y', points: rectPts(1.04, 0.76, 'blocky'), depth: 0.24, pos: [0, 0.14, 0], role: 'cutout' },
      ]
      const door = edge === 'top'
        ? { op: 'extrude', axis: 'y', points: rectPts(1.02, 0.74, 'chamfered'), depth: 0.12, pos: [0, -0.36, 0.32], rot: [56, 0, 0] }
        : edge === 'bottom'
          ? { op: 'extrude', axis: 'y', points: rectPts(1.02, 0.74, 'chamfered'), depth: 0.12, pos: [0, -0.36, -0.32], rot: [-56, 0, 0] }
          : { op: 'extrude', axis: 'y', points: rectPts(1.02, 0.74, 'chamfered'), depth: 0.12, pos: [-0.24, -0.34, 0], rot: [0, 0, -52] }
      const hinge = edge === 'side'
        ? { op: 'revolve', profile: [[0.01, -0.36], [0.10, -0.36], [0.10, 0.36], [0.01, 0.36]], arcDeg: 360, pos: [-0.54, 0.04, 0] }
        : { op: 'revolve', profile: [[0.01, -0.44], [0.10, -0.44], [0.10, 0.44], [0.01, 0.44]], arcDeg: 360, pos: [0, 0.04, edge === 'top' ? 0.38 : -0.38], rot: [0, 90, 0] }
      return { op: 'compose', children: [...frame, door, hinge] }
    },
  },
  {
    id: 'folding_ramp', family: 'mechanisms', label: 'Folding ramp', jointsRecipe: 'K.pin_hinge+K.dovetail_slide',
    hint: 'extend(bool)',
    expand(p) {
      const ext = bool(p.extend, true)
      const children = [
        { op: 'extrude', axis: 'y', points: rectPts(1.22, 0.92, 'chamfered'), depth: 0.16, pos: [0, 0.42, 0.24] },
        { op: 'extrude', points: rectPts(1.06, 0.88, 'chamfered'), depth: 0.10, pos: [0, -0.02, -0.18], rot: [28, 0, 0] },
      ]
      if (ext) children.push({ op: 'extrude', points: rectPts(0.86, 0.82, 'chamfered'), depth: 0.08, pos: [0, -0.58, -0.46], rot: [28, 0, 0] })
      return { op: 'compose', children }
    },
  },
  {
    id: 'click_slider', family: 'mechanisms', label: 'Click-stop lift', jointsRecipe: 'K.detent_slider',
    hint: 'orientation(vertical|horizontal),detents(bool)',
    expand(p) {
      const horiz = pickEnum(p.orientation, ['vertical', 'horizontal'], 'vertical') === 'horizontal'
      const detents = bool(p.detents, true)
      const children = [
        { op: 'extrude', points: rectPts(0.54, 0.26, 'chamfered'), depth: 1.56 },
        { op: 'extrude', points: rectPts(0.76, 0.46, 'chamfered'), depth: 0.36, pos: [0, 0, 0.24] },
      ]
      if (detents) {
        for (let i = -3; i <= 3; i++) {
          children.push({ op: 'extrude', points: rectPts(0.14, 0.30, 'blocky'), depth: 0.08, pos: [0.26, 0, i * 0.20] })
        }
      }
      return { op: 'compose', children, ...(horiz ? { rot: [0, 90, 0] } : {}) }
    },
  },
  {
    id: 'telescoping_tube', family: 'mechanisms', label: 'Telescoping tube', jointsRecipe: 'K.telescoping_tube',
    hint: 'stages(2..3)',
    expand() {
      return {
        op: 'compose',
        children: [
          { op: 'revolve', profile: [[0.36, -0.82], [0.54, -0.82], [0.54, 0.05], [0.36, 0.05], [0.36, -0.82]], arcDeg: 360 },
          { op: 'revolve', profile: [[0.22, -0.10], [0.34, -0.10], [0.34, 0.62], [0.22, 0.62], [0.22, -0.10]], arcDeg: 360 },
          { op: 'revolve', profile: [[0.01, 0.45], [0.20, 0.45], [0.20, 0.88], [0.01, 0.88]], arcDeg: 360 },
        ],
      }
    },
  },
  {
    id: 'click_swivel', family: 'mechanisms', label: 'Click swivel', jointsRecipe: 'K.turntable',
    hint: 'kind(turntable|ratchet),detents(bool)',
    expand(p) {
      const isRatchet = pickEnum(p.kind, ['turntable', 'ratchet'], 'turntable') === 'ratchet'
      if (isRatchet) {
        return {
          op: 'compose',
          children: [
            { op: 'extrude', points: ratchetPts(10, 0.90, 0.66), depth: 0.28 },
            { op: 'revolve', profile: [[0.18, -0.26], [0.36, -0.26], [0.36, 0.26], [0.18, 0.26]], arcDeg: 360 },
          ],
        }
      }
      return {
        op: 'compose',
        children: [
          { op: 'revolve', profile: [[0.01, -0.42], [0.84, -0.42], [0.84, -0.16], [0.01, -0.16]], arcDeg: 360 },
          { op: 'revolve', profile: [[0.01, -0.10], [0.74, -0.10], [0.74, 0.24], [0.01, 0.24]], arcDeg: 360 },
          { op: 'revolve', profile: [[0.01, 0.24], [0.30, 0.24], [0.30, 0.42], [0.01, 0.42]], arcDeg: 360 },
        ],
      }
    },
  },
  {
    id: 'spur_gear', family: 'mechanisms', label: 'Spur gear', jointsRecipe: 'K.spur_gear',
    hint: 'teeth(8..24)',
    expand(p) {
      const teeth = Math.round(clamp(p.teeth, 8, 24, 12))
      return {
        op: 'compose',
        children: [
          { op: 'extrude', points: gearPts(teeth, 0.92, 0.72), depth: 0.30 },
          { op: 'revolve', profile: [[0.20, -0.26], [0.40, -0.26], [0.40, 0.26], [0.20, 0.26]], arcDeg: 360 },
        ],
      }
    },
  },
  {
    id: 'gear_pair', family: 'mechanisms', label: 'Gear pair', jointsRecipe: 'K.gear_pair',
    hint: 'teethA,teethB',
    expand(p) {
      const tA = Math.round(clamp(p.teethA, 8, 18, 10))
      const tB = Math.round(clamp(p.teethB, 8, 20, 14))
      return {
        op: 'compose',
        children: [
          { op: 'extrude', points: gearPts(tA, 0.56, 0.42), depth: 0.26, pos: [-0.46, 0, 0] },
          { op: 'extrude', points: gearPts(tB, 0.68, 0.54), depth: 0.26, pos: [0.46, 0, 0] },
        ],
      }
    },
  },
  {
    id: 'rack_pinion', family: 'mechanisms', label: 'Rack & pinion', jointsRecipe: 'K.rack_pinion',
    hint: 'teeth',
    expand() {
      const children = [
        { op: 'extrude', points: gearPts(10, 0.54, 0.40), depth: 0.26, pos: [0, 0.32, 0] },
        { op: 'extrude', points: rectPts(1.56, 0.22, 'blocky'), depth: 0.26, pos: [0, -0.34, 0] },
      ]
      for (let i = -3; i <= 3; i++) {
        children.push({ op: 'extrude', points: rectPts(0.11, 0.14, 'blocky'), depth: 0.26, pos: [i * 0.22, -0.18, 0] })
      }
      return { op: 'compose', children }
    },
  },
  {
    id: 'wheel_axle', family: 'mechanisms', label: 'Wheel & axle', jointsRecipe: 'K.wheel+K.bayonet_axle',
    hint: 'spokes(3..8),tread(bool)',
    expand(p) {
      const spokes = Math.round(clamp(p.spokes, 3, 8, 5))
      return {
        op: 'compose',
        rot: [90, 0, 0],
        children: [
          { op: 'revolve', profile: [[0.64, -0.26], [0.92, -0.26], [0.92, 0.26], [0.64, 0.26], [0.64, -0.26]], arcDeg: 360 },
          { op: 'revolve', profile: [[0.14, -0.34], [0.34, -0.34], [0.34, 0.34], [0.14, 0.34]], arcDeg: 360 },
          { op: 'sweep', path: [[0, 0, 0], [0.74, 0, 0]], rStart: 0.10, rEnd: 0.09, repeat: { count: spokes, axis: 'z' } },
        ],
      }
    },
  },
  {
    id: 'snap_latch', family: 'mechanisms', label: 'Snap clasp / button', jointsRecipe: 'K.snap_hook',
    hint: 'kind(button|hook|bayonet)',
    expand(p) {
      const kind = pickEnum(p.kind, ['button', 'hook', 'bayonet'], 'button')
      if (kind === 'hook') {
        return { op: 'extrude', axis: 'y', points: [[-0.68, -0.58], [0.68, -0.58], [0.68, -0.34], [0.16, -0.34], [0.16, 0.44], [0.40, 0.56], [0.16, 0.72], [-0.12, 0.72], [-0.12, -0.34], [-0.68, -0.34]], depth: 0.46, bevel: 0.02 }
      }
      if (kind === 'bayonet') {
        return {
          op: 'compose',
          children: [
            { op: 'revolve', profile: [[0.01, -0.44], [0.76, -0.44], [0.76, -0.18], [0.46, -0.18], [0.46, 0.44], [0.01, 0.44]], arcDeg: 360 },
            { op: 'extrude', points: rectPts(1.16, 0.22, 'chamfered'), depth: 0.16, pos: [0, 0, 0.24] },
          ],
        }
      }
      return {
        op: 'compose', mountWall: 'flat',
        children: [
          { op: 'revolve', profile: [[0.44, -0.16], [0.68, -0.16], [0.68, 0.14], [0.44, 0.14], [0.44, -0.16]], arcDeg: 360, rot: [90, 0, 0] },
          { op: 'revolve', profile: [[0.01, -0.14], [0.38, -0.14], [0.38, 0.28], [0.01, 0.28]], arcDeg: 360, rot: [90, 0, 0] },
        ],
      }
    },
  },
  {
    id: 'bolt_nut', family: 'mechanisms', label: 'Bolt & nut', jointsRecipe: 'K.bolt_nut',
    hint: 'length',
    expand() {
      return {
        op: 'compose',
        children: [
          { op: 'extrude', points: regularPolyPts(6, 0.56), depth: 0.30, pos: [0, 0, 0.58] },
          { op: 'revolve', profile: [[0.01, -0.78], [0.28, -0.78], [0.28, 0.48], [0.01, 0.48]], arcDeg: 360 },
          { op: 'extrude', points: regularPolyPts(6, 0.54), depth: 0.28, pos: [0, 0, -0.42] },
        ],
      }
    },
  },
  {
    id: 'flexure_spring', family: 'mechanisms', label: 'Flex spring', jointsRecipe: 'K.flexure_spring',
    hint: 'waves(3..6)',
    expand(p) {
      const waves = Math.round(clamp(p.waves, 3, 6, 4))
      const path = []
      for (let i = 0; i <= waves * 2; i++) {
        const z = -0.76 + (1.52 * i) / (waves * 2)
        const x = i === 0 || i === waves * 2 ? 0 : (i % 2 === 1 ? 0.52 : -0.52)
        path.push([x, 0, z])
      }
      return { op: 'sweep', path, smooth: true, rStart: 0.10, rEnd: 0.10, section: 'rect' }
    },
  },
])

export const CATALOG_BY_ID = new Map(CATALOG.map(entry => [entry.id, entry]))

/** Compact ~600-token catalog reference embedded in the static cached system prompt. */
export const CATALOG_PROMPT_SUMMARY = CATALOG.map(
  item => `${item.id} (${item.label}${item.jointsRecipe ? `, ${item.jointsRecipe}` : ''}): ${item.hint}`,
).join('\n')

function cleanVec(value, len, min = -10, max = 10) {
  if (!Array.isArray(value) || value.length !== len) return null
  const out = []
  for (let i = 0; i < len; i++) {
    const n = Number(value[i])
    if (!Number.isFinite(n)) return null
    out.push(Math.max(min, Math.min(max, n)))
  }
  return out
}

function cleanCustomOp(raw, depth = 0, isMm = false) {
  if (!raw || typeof raw !== 'object' || depth > 3) return null
  const op = raw.op
  if (!RAW_OPS.includes(op)) return null
  const space = depth === 0 && (raw.space === 'mount_mm' || raw.space === 'model_mm') ? raw.space : null
  const mm = isMm || space === 'mount_mm' || space === 'model_mm'
  const coordLimit = mm ? 400 : 5
  const base = {
    op,
    ...(space ? { space } : {}),
    ...(cleanVec(raw.pos, 3, -coordLimit, coordLimit) ? { pos: cleanVec(raw.pos, 3, -coordLimit, coordLimit) } : {}),
    ...(cleanVec(raw.rot, 3, -360, 360) ? { rot: cleanVec(raw.rot, 3, -360, 360) } : {}),
    ...(raw.role === 'cutout' ? { role: 'cutout' } : {}),
    ...(MOUNT_PLANES.includes(raw.mountWall) && raw.mountWall !== 'none' ? { mountWall: raw.mountWall } : {}),
  }
  if (raw.repeat && typeof raw.repeat === 'object') {
    const count = Math.round(clamp(raw.repeat.count, 2, 16, 0))
    const axis = pickEnum(raw.repeat.axis, ['x', 'y', 'z'], 'z')
    if (count >= 2) base.repeat = { count, axis }
  }
  if (raw.mirror === 'x' || raw.mirror === 'y' || raw.mirror === 'z') base.mirror = raw.mirror

  if (op === 'revolve') {
    if (!Array.isArray(raw.profile) || raw.profile.length < 2 || raw.profile.length > 48) return null
    const profile = raw.profile.map(pt => cleanVec(pt, 2, -coordLimit, coordLimit)).filter(Boolean).map(([r, z]) => [Math.max(0.01, Math.abs(r)), z])
    if (profile.length < 2) return null
    return { ...base, profile, arcDeg: clamp(raw.arcDeg, 20, 360, 360) }
  }
  if (op === 'sweep') {
    if (!Array.isArray(raw.path) || raw.path.length < 2 || raw.path.length > 48) return null
    const path = raw.path.map(pt => cleanVec(pt, 3, -coordLimit, coordLimit)).filter(Boolean)
    if (path.length < 2) return null
    const rMin = mm ? 0.4 : 0.02
    const rMax = mm ? 60 : 1.5
    const rFallback = mm ? 2.2 : 0.16
    const rStart = clamp(raw.rStart, rMin, rMax, rFallback)
    return {
      ...base,
      path,
      rStart,
      rEnd: clamp(raw.rEnd, rMin, rMax, rStart),
      section: pickEnum(raw.section, ['circle', 'oval', 'rect', 'oct', 'hex'], 'circle'),
      smooth: bool(raw.smooth, true),
      hollow: bool(raw.hollow, false),
    }
  }
  if (op === 'loft') {
    if (!Array.isArray(raw.sections) || raw.sections.length < 2 || raw.sections.length > 10) return null
    const rMin = mm ? 0.4 : 0.02
    const rMax = mm ? 300 : 2.5
    const rDefault = mm ? 10 : 0.5
    const sections = raw.sections.map(sec => {
      if (!sec || typeof sec !== 'object') return null
      const z = clamp(sec.z, -coordLimit, coordLimit, NaN)
      if (!Number.isFinite(z)) return null
      const rx = clamp(sec.rx, rMin, rMax, rDefault)
      return {
        z,
        shape: pickEnum(sec.shape, ['circle', 'oval', 'rect', 'rounded_rect', 'chamfer_rect', 'airfoil', 'poly'], 'circle'),
        rx,
        ry: clamp(sec.ry, rMin, rMax, rx),
        x: clamp(sec.x, -coordLimit, coordLimit, 0),
        y: clamp(sec.y, -coordLimit, coordLimit, 0),
        rotDeg: clamp(sec.rotDeg, -360, 360, 0),
        sides: Math.round(clamp(sec.sides, 3, 12, 6)),
      }
    }).filter(Boolean)
    if (sections.length < 2) return null
    return { ...base, sections, hollow: bool(raw.hollow, false) }
  }
  if (op === 'extrude') {
    if (!Array.isArray(raw.points) || raw.points.length < 3 || raw.points.length > 64) return null
    const points = raw.points.map(pt => cleanVec(pt, 2, -coordLimit, coordLimit)).filter(Boolean)
    if (points.length < 3) return null
    return {
      ...base,
      points,
      depth: clamp(raw.depth, mm ? 0.5 : 0.04, mm ? 400 : 3.0, mm ? 6 : 0.35),
      bevel: clamp(raw.bevel, 0, mm ? 15 : 0.25, mm ? 0.4 : 0.02),
      axis: pickEnum(raw.axis, ['x', 'y', 'z'], 'z'),
    }
  }
  // compose
  if (!Array.isArray(raw.children) || raw.children.length < 1 || raw.children.length > 32) return null
  const children = raw.children.map(child => cleanCustomOp(child, depth + 1, mm)).filter(Boolean)
  if (!children.length) return null
  return { ...base, children }
}

/**
 * Sanitize one card emitted by the LLM or client before storing or rendering.
 * @param {unknown} raw Untrusted card payload.
 * @param {number} index 1-based slot index.
 * @returns {object | null} Validated card object, or null when malformed.
 */
export function normalizeRibbonCard(raw, index) {
  if (!raw || typeof raw !== 'object') return null
  const label = typeof raw.label === 'string' ? raw.label.trim().replace(/\s+/g, ' ').slice(0, 40) : ''
  const note = typeof raw.note === 'string' ? raw.note.trim().replace(/\s+/g, ' ').slice(0, 120) : ''
  const nestedOps = raw.ops && typeof raw.ops === 'object' && !Array.isArray(raw.ops)
    ? (typeof raw.space === 'string' && !raw.ops.space ? { space: raw.space, ...raw.ops } : raw.ops)
    : null
  const spec = raw.spec ?? nestedOps ?? raw

  // Form A: Catalog preset reference
  const presetId = typeof spec.preset === 'string' ? spec.preset.trim()
    : typeof raw.preset === 'string' ? raw.preset.trim()
    : typeof spec.id === 'string' && CATALOG_BY_ID.has(spec.id.trim()) ? spec.id.trim()
    : null
  if (presetId && CATALOG_BY_ID.has(presetId)) {
    const entry = CATALOG_BY_ID.get(presetId)
    const rawParams = (spec.params && typeof spec.params === 'object' && !Array.isArray(spec.params)) ? spec.params : {}
    const params = {}
    for (const [k, v] of Object.entries(rawParams)) {
      if (typeof k !== 'string' || k.length > 32) continue
      if (typeof v === 'number' && Number.isFinite(v)) params[k] = Math.max(-1000, Math.min(1000, v))
      else if (typeof v === 'boolean') params[k] = v
      else if (typeof v === 'string' && v.length <= 32) params[k] = v
    }
    return {
      index,
      id: `${presetId}-${index}`,
      label: label || entry.label,
      ...(note ? { note } : {}),
      kind: 'catalog',
      family: entry.family,
      ...(entry.jointsRecipe ? { jointsRecipe: entry.jointsRecipe } : {}),
      spec: { kind: 'catalog', preset: presetId, params },
    }
  }

  // Form B: Dynamic raw CAD op spec
  const custom = cleanCustomOp(spec)
  if (!custom) return null
  return {
    index,
    id: `custom-${index}`,
    label: label || 'Custom shape',
    ...(note ? { note } : {}),
    kind: 'custom',
    family: 'custom',
    spec: { kind: 'custom', ...custom },
  }
}

/**
 * Expand a normalized card spec into a canonical drawable op tree for Three.js and build123d.
 * @param {object} spec Normalized card spec (`catalog` or `custom`).
 * @returns {object | null} Canonical op tree (`revolve`, `sweep`, `loft`, `extrude`, `compose`).
 */
export function expandPieceSpec(spec) {
  if (!spec || typeof spec !== 'object') return null
  if (spec.kind === 'catalog' && CATALOG_BY_ID.has(spec.preset)) {
    const entry = CATALOG_BY_ID.get(spec.preset)
    const expanded = entry.expand(spec.params ?? {})
    if (entry.mountWall && !expanded.mountWall && expanded.mountWall !== 'none') {
      return { ...expanded, mountWall: spec.params?.mountPlane ?? entry.mountWall }
    }
    return expanded
  }
  if (spec.kind === 'custom' || RAW_OPS.includes(spec.op)) return cleanCustomOp(spec)
  return null
}
