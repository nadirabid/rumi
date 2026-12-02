/** Compile Rumi USD assembly couplings into in-memory MJCF and solve coupled poses with MuJoCo WASM. */

const DEG_TO_RAD = Math.PI / 180
const RAD_TO_DEG = 180 / Math.PI
const MM_TO_M = 0.001
const M_TO_MM = 1000
const WASM_ASSET_PATH = '/api/print-studio/assets/mujoco.wasm'

let mujocoModulePromise = null
let modelCounter = 0

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function fmt(value) {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-12) return '0'
  return Number(value.toPrecision(8)).toString()
}

function vecStr(v) {
  return `${fmt(v[0])} ${fmt(v[1])} ${fmt(v[2])}`
}

async function loadMujocoRuntime() {
  if (mujocoModulePromise) return mujocoModulePromise
  mujocoModulePromise = (async () => {
    const mod = await import('@mujoco/mujoco')
    const loadMujoco = mod.default ?? mod
    if (typeof window !== 'undefined' && typeof fetch === 'function') {
      const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : window.location.href
      const wasmUrl = new URL(WASM_ASSET_PATH, base).href
      return loadMujoco({ locateFile: () => wasmUrl })
    }
    return loadMujoco()
  })().catch(error => {
    mujocoModulePromise = null
    throw error
  })
  return mujocoModulePromise
}

/**
 * Compile a validated Rumi assembly with couplings into an MJCF XML model and metadata map.
 * Fixed children collapse into their nearest movable ancestor body so every MuJoCo DOF corresponds
 * to an actual movable joint (or a pin-slot helper slider).
 * @param {object} assembly Validated assembly description (millimetres, degrees, Z up).
 * @param {Record<string, { mass?: number, com?: number[], inertia?: number[] }>} [masses] Optional USD mass properties.
 * @returns {{ xml: string, joints: Map<string, object>, actuators: Map<string, number> }}
 */
export function buildAssemblyMjcf(assembly, masses = {}) {
  const childrenByPart = new Map(assembly.parts.map(part => [part.id, []]))
  const incoming = new Map()
  for (const conn of assembly.connections) {
    incoming.set(conn.child, conn)
    childrenByPart.get(conn.parent).push(conn)
  }

  // Collapse fixed descendants into their nearest movable (or root) body.
  const bodyOfPart = new Map([[assembly.root, assembly.root]])
  const bodyOrigin = new Map([[assembly.root, [0, 0, 0]]])
  const bodyChildren = new Map([[assembly.root, []]])
  const bodyJoint = new Map()
  const queue = [assembly.root]
  for (let i = 0; i < queue.length; i++) {
    const partId = queue[i]
    const ownerBody = bodyOfPart.get(partId)
    for (const conn of childrenByPart.get(partId)) {
      if (conn.kind === 'fixed') {
        bodyOfPart.set(conn.child, ownerBody)
      } else {
        const originM = conn.pivot.map(v => v * MM_TO_M)
        bodyOfPart.set(conn.child, conn.child)
        bodyOrigin.set(conn.child, originM)
        bodyChildren.set(conn.child, [])
        bodyChildren.get(ownerBody).push(conn.child)
        bodyJoint.set(conn.child, conn)
      }
      queue.push(conn.child)
    }
  }

  const couplings = assembly.couplings ?? []
  const followerSet = new Set(couplings.map(item => item.follower))
  const slotHelpersByBody = new Map()
  const equalities = []
  const jointById = new Map(assembly.connections.filter(c => c.kind !== 'fixed').map(c => [c.id, c]))

  const toLocal = (partId, worldAnchorMm) => {
    const bodyId = bodyOfPart.get(partId)
    const origin = bodyOrigin.get(bodyId)
    return [
      worldAnchorMm[0] * MM_TO_M - origin[0],
      worldAnchorMm[1] * MM_TO_M - origin[1],
      worldAnchorMm[2] * MM_TO_M - origin[2],
    ]
  }

  for (const coupling of couplings) {
    if (coupling.kind === 'ratio') {
      const driver = jointById.get(coupling.driver)
      const follower = jointById.get(coupling.follower)
      const dScale = driver.kind === 'revolute' ? DEG_TO_RAD : MM_TO_M
      const fScale = follower.kind === 'revolute' ? DEG_TO_RAD : MM_TO_M
      const ratioSi = coupling.ratio * (fScale / dScale)
      equalities.push(
        `    <joint name="${escapeXml(coupling.id)}" joint1="${escapeXml(follower.id)}" joint2="${escapeXml(driver.id)}" `
        + `polycoef="0 ${fmt(ratioSi)} 0 0 0" solref="0.008 1" solimp="0.999 0.9999 0.00001"/>`,
      )
    } else if (coupling.kind === 'pin-slot') {
      const slotBody = bodyOfPart.get(coupling.slotPart)
      const pinBody = bodyOfPart.get(coupling.pinPart)
      const helperBody = `_slot_${coupling.id}`
      const helperJoint = `_slot_jnt_${coupling.id}`
      const relPos = toLocal(coupling.slotPart, coupling.anchor)
      const pinAnchor = toLocal(coupling.pinPart, coupling.anchor)
      const rangeM = coupling.slotRange
        ? [coupling.slotRange[0] * MM_TO_M, coupling.slotRange[1] * MM_TO_M]
        : [-0.05, 0.05]
      if (!slotHelpersByBody.has(slotBody)) slotHelpersByBody.set(slotBody, [])
      slotHelpersByBody.get(slotBody).push({
        bodyName: helperBody,
        jointName: helperJoint,
        pos: relPos,
        axis: coupling.slotAxis,
        range: rangeM,
      })
      equalities.push(
        `    <connect name="${escapeXml(coupling.id)}" body1="${escapeXml(pinBody)}" body2="${escapeXml(helperBody)}" `
        + `anchor="${vecStr(pinAnchor)}" solref="0.008 1" solimp="0.999 0.9999 0.00001"/>`,
      )
    } else if (coupling.kind === 'connect') {
      const bodyA = bodyOfPart.get(coupling.partA)
      const bodyB = bodyOfPart.get(coupling.partB)
      const anchorA = toLocal(coupling.partA, coupling.anchor)
      equalities.push(
        `    <connect name="${escapeXml(coupling.id)}" body1="${escapeXml(bodyA)}" body2="${escapeXml(bodyB)}" `
        + `anchor="${vecStr(anchorA)}" solref="0.008 1" solimp="0.999 0.9999 0.00001"/>`,
      )
    }
  }

  const joints = new Map()
  const actuators = new Map()
  const actuatorLines = []
  let qposIndex = 0
  let actuatorIndex = 0

  function emitBody(bodyId, indent) {
    const lines = []
    for (const childId of bodyChildren.get(bodyId) ?? []) {
      const conn = bodyJoint.get(childId)
      const parentOrigin = bodyOrigin.get(bodyId)
      const childOrigin = bodyOrigin.get(childId)
      const rel = [
        childOrigin[0] - parentOrigin[0],
        childOrigin[1] - parentOrigin[1],
        childOrigin[2] - parentOrigin[2],
      ]
      // Use well-conditioned unit-scale inertia so zero-gravity quasistatic solves never diverge on tiny parts.
      const massInfo = masses[childId]
      const massWeight = Number.isFinite(massInfo?.mass) && massInfo.mass > 0
        ? Math.max(0.5, Math.min(2.0, massInfo.mass / 0.02))
        : 1.0
      const mass = massWeight
      const diagI = [0.01 * massWeight, 0.01 * massWeight, 0.01 * massWeight]
      const isRev = conn.kind === 'revolute'
      const scale = isRev ? DEG_TO_RAD : MM_TO_M
      const rangeLo = conn.range[0] * scale
      const rangeHi = conn.range[1] * scale
      const type = isRev ? 'hinge' : 'slide'
      joints.set(conn.id, { qposIndex, kind: conn.kind, scale, invScale: isRev ? RAD_TO_DEG : M_TO_MM })
      qposIndex += 1

      lines.push(`${indent}<body name="${escapeXml(childId)}" pos="${vecStr(rel)}">`)
      lines.push(`${indent}  <inertial pos="0 0 0" mass="${fmt(mass)}" diaginertia="${vecStr(diagI)}"/>`)
      lines.push(
        `${indent}  <joint name="${escapeXml(conn.id)}" type="${type}" pos="0 0 0" axis="${vecStr(conn.axis)}" `
        + `limited="true" range="${fmt(rangeLo)} ${fmt(rangeHi)}" damping="0"/>`,
      )
      if (!followerSet.has(conn.id)) {
        const kp = isRev ? 50 : 5000
        const kv = isRev ? 2.0 : 200
        actuators.set(conn.id, actuatorIndex)
        actuatorLines.push(
          `    <position name="_act_${escapeXml(conn.id)}" joint="${escapeXml(conn.id)}" kp="${kp}" kv="${kv}"/>`,
        )
        actuatorIndex += 1
      }
      for (const helper of slotHelpersByBody.get(childId) ?? []) {
        qposIndex += 1
        lines.push(`${indent}  <body name="${escapeXml(helper.bodyName)}" pos="${vecStr(helper.pos)}">`)
        lines.push(`${indent}    <inertial pos="0 0 0" mass="0.01" diaginertia="0.0001 0.0001 0.0001"/>`)
        lines.push(
          `${indent}    <joint name="${escapeXml(helper.jointName)}" type="slide" pos="0 0 0" axis="${vecStr(helper.axis)}" `
          + `limited="true" range="${fmt(helper.range[0])} ${fmt(helper.range[1])}" damping="0"/>`,
        )
        lines.push(`${indent}  </body>`)
      }
      lines.push(...emitBody(childId, `${indent}  `))
      lines.push(`${indent}</body>`)
    }
    return lines
  }

  const rootHelpers = []
  for (const helper of slotHelpersByBody.get(assembly.root) ?? []) {
    qposIndex += 1
    rootHelpers.push(`    <body name="${escapeXml(helper.bodyName)}" pos="${vecStr(helper.pos)}">`)
    rootHelpers.push('      <inertial pos="0 0 0" mass="0.01" diaginertia="0.0001 0.0001 0.0001"/>')
    rootHelpers.push(
      `      <joint name="${escapeXml(helper.jointName)}" type="slide" pos="0 0 0" axis="${vecStr(helper.axis)}" `
      + `limited="true" range="${fmt(helper.range[0])} ${fmt(helper.range[1])}" damping="0"/>`,
    )
    rootHelpers.push('    </body>')
  }

  const bodyLines = [...rootHelpers, ...emitBody(assembly.root, '    ')]
  const xml = [
    '<mujoco model="rumi_assembly">',
    '  <compiler angle="radian"/>',
    '  <option timestep="0.004" gravity="0 0 0" iterations="50" solver="Newton" integrator="implicitfast"/>',
    '  <worldbody>',
    ...bodyLines,
    '  </worldbody>',
    ...(equalities.length ? ['  <equality>', ...equalities, '  </equality>'] : []),
    ...(actuatorLines.length ? ['  <actuator>', ...actuatorLines, '  </actuator>'] : []),
    '</mujoco>',
    '',
  ].join('\n')

  return { xml, joints, actuators }
}

/**
 * Build a live MuJoCo WASM coupled-mechanism solver for an assembly with couplings.
 * Returns null if the runtime is unavailable (for example headless Node packaging without WASM).
 * @param {object} assembly Validated assembly description containing `couplings`.
 * @param {Record<string, object>} [masses] Optional USD mass properties per part id.
 * @returns {Promise<object | null>} Solver with `solve(driverTargets)` and `dispose()`.
 */
export async function createMujocoSolver(assembly, masses = {}) {
  if (!assembly?.couplings?.length) return null
  let mj
  try {
    mj = await loadMujocoRuntime()
  } catch (_error) {
    return null
  }
  const { xml, joints, actuators } = buildAssemblyMjcf(assembly, masses)
  const dir = '/rumi_mj'
  try { mj.FS.mkdir(dir) } catch (_exists) { /* directory already created */ }
  const filename = `${dir}/model_${++modelCounter}.xml`
  mj.FS.writeFile(filename, xml)
  let model, data
  try {
    model = mj.MjModel.mj_loadXML(filename)
    data = new mj.MjData(model)
  } finally {
    try { mj.FS.unlink(filename) } catch (_ignore) { /* best-effort cleanup */ }
  }
  let disposed = false
  const prevQpos = new Float64Array(model.nq)

  return {
    xml,
    /**
     * Step MuJoCo to steady state for the requested driver joint targets (degrees / mm) and return
     * solved coordinates for every movable joint in the assembly.
     * @param {Map<string, number>} driverValues Map from joint id to saved-relative target value.
     * @returns {Map<string, number>} Solved joint coordinates in assembly units (degrees / mm).
     */
    solve(driverValues) {
      if (disposed) return new Map()
      const ctrl = data.ctrl
      for (const [jointId, actIdx] of actuators) {
        const info = joints.get(jointId)
        const target = driverValues.get(jointId) ?? 0
        ctrl[actIdx] = target * info.scale
      }
      const qpos = data.qpos
      const qvel = data.qvel
      // Step until velocities and equality residuals settle (typically 10-30 steps, ~0.2 ms).
      for (let step = 0; step < 80; step++) {
        prevQpos.set(qpos)
        mj.mj_step(model, data)
        if (step >= 8) {
          let maxDelta = 0
          for (let i = 0; i < prevQpos.length; i++) {
            const delta = Math.abs(qpos[i] - prevQpos[i])
            if (delta > maxDelta) maxDelta = delta
          }
          if (maxDelta < 1e-7) break
        }
      }
      qvel.fill(0)
      const solved = new Map()
      for (const [jointId, info] of joints) {
        solved.set(jointId, qpos[info.qposIndex] * info.invScale)
      }
      return solved
    },
    dispose() {
      if (disposed) return
      disposed = true
      data.delete()
      model.delete()
    },
  }
}
