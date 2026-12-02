/**
 * Crisp Clay Accents palette for the Print Studio 3D viewer, sampled from the Rumi app icon
 * (sculpted clay lightbulb on a cross-ply filament tile).
 */
export const VIEWER_PALETTE = Object.freeze({
  /** Warm filament tan for the build plate, grid, and build-volume envelope. */
  plate: '#b89868',
  /** Clay cobalt for default uncolored solids. */
  solid: '#1764ce',
  /** Clay vermilion for blocked or out-of-bounds parts. */
  blocked: '#ee4b2b',
  /** Clay cobalt for multi-pin markers on the mesh. */
  pin: 0x1764ce,
  /** Light sky-cobalt tint for hovered and pinned named regions. */
  cursor: 0x5ea2f0,
  /** Clay aqua for agent-driven region highlights and surface overlays. */
  agent: 0x0ec2c2,
  /** Clay aqua stages for 3D flush mounting sockets and B-Rep wall highlights. */
  mount: 0x0dbaba,
  mountActive: 0x1ed6d6,
  mountHover: 0x66ecec,
  /** Shape ribbon turntable pieces, ghost preview, cutouts, and reference wall. */
  ribbonSolid: 0x1f6fd8,
  ribbonSelected: 0x0ec2c2,
  ribbonGhost: 0x0ec2c2,
  ribbonCutout: 0x332b26,
  ribbonGhostCutout: 0x094345,
  ribbonWall: 0xb89868,
})
