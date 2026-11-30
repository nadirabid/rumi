import { USDAParser } from 'three/addons/loaders/usd/USDAParser.js'
/** Restrict project USD to a self-contained static layer before any asset resolver runs. */
export const USD_MAX_BYTES = 64 * 1024 * 1024

/** Validate the supported portable USD profile without resolving references.
 * @param {Uint8Array} bytes Complete ASCII USD layer.
 * @returns {string} UTF-8 layer ready for the USD parser.
 */
export function validateUsd(bytes) {
  if (bytes.byteLength < 10 || bytes.byteLength > USD_MAX_BYTES) throw new Error('USD must be between 10 bytes and 64 MiB')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (!text.startsWith('#usda 1.0')) throw new Error('Export a self-contained ASCII USD layer as model.usda')
  // Reject even quoted occurrences: a project layer may never resolve another file or URL.
  if (text.includes('@') || /\b(subLayers|references|payload|variants|variantSet|inherits|specializes|timeSamples|clips)\b/.test(text)) {
    throw new Error('Flatten USD into one static layer without asset paths, references, variants or animation')
  }
  return text
}

/** Inspect legacy manufacturing intent without allocating render geometry.
 * @param {Uint8Array} bytes Immutable source USD bytes.
 * @returns {boolean} Whether moving joints require redesign for separate printing.
 */
export function usdRequiresSeparatePrint(bytes) {
  const specs = new USDAParser().parseData(validateUsd(bytes)).specsByPath
  const root = `/${specs['/']?.fields.defaultPrim}`
  const moving = Object.values(specs).some(spec => ['PhysicsRevoluteJoint', 'PhysicsPrismaticJoint'].includes(spec.fields.typeName))
  return moving && specs[`${root}.rumi:manufacturingMode`]?.fields.default !== 'separate'
}

function parseUsdJsonAttr(text, attrName) {
  const re = new RegExp(`string\\s+${attrName}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`)
  const match = re.exec(text)
  if (!match) return null
  try {
    return JSON.parse(JSON.parse(`"${match[1]}"`))
  } catch {
    return null
  }
}

function pairKey(a, b) {
  return a && b ? (a < b ? `${a}\0${b}` : `${b}\0${a}`) : ''
}

/**
 * Extract a compact read-only summary of existing joints and snap flexures from a validated USDA layer.
 * Runs without allocating render geometry so `meshState` always exposes existing joints on open.
 * @param {string} text Validated ASCII USD text.
 * @returns {Array<object> | null} Compact joint list, or null when the model declares no joints.
 */
export function summarizeUsdJoints(text) {
  const flexures = parseUsdJsonAttr(text, 'rumi:snapFlexures')
  const disassembly = parseUsdJsonAttr(text, 'rumi:disassembly')
  const flexByPair = new Map()
  if (Array.isArray(flexures)) {
    for (const f of flexures) {
      const key = pairKey(f?.part, f?.mate)
      if (!key) continue
      const list = flexByPair.get(key) ?? []
      list.push(f)
      flexByPair.set(key, list)
    }
  }
  const snapStepPairs = new Set()
  if (Array.isArray(disassembly)) {
    for (const step of disassembly) {
      for (const act of step?.actions ?? []) {
        if (act?.kind === 'snap') {
          const key = pairKey(step.part, act.mate)
          if (key) snapStepPairs.add(key)
        }
      }
    }
  }

  const joints = []
  const jointRe = /def\s+Physics(Fixed|Revolute|Prismatic|Spherical)Joint\s+"([^"]+)"[^{]*\{([^}]*)\}/g
  for (let m; (m = jointRe.exec(text));) {
    const kind = m[1].toLowerCase()
    const id = m[2]
    const body = m[3]
    const parent = /rel\s+physics:body0\s*=\s*<[^>]*\/([^/>]+)>/.exec(body)?.[1] ?? null
    const child = /rel\s+physics:body1\s*=\s*<[^>]*\/([^/>]+)>/.exec(body)?.[1] ?? null
    const retainer = /token\s+rumi:retainer\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? null
    const control = /string\s+rumi:control\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? null
    const key = pairKey(parent, child)
    const matchedFlex = key ? flexByPair.get(key) : null
    let snap = null
    if (matchedFlex?.length) {
      const f = matchedFlex[0]
      snap = {
        verified: true,
        ...(f.recipe ? { recipe: f.recipe } : {}),
        ...(f.material ? { material: f.material } : {}),
        ...(typeof f.thicknessMm === 'number' ? { thicknessMm: f.thicknessMm } : {}),
        ...(typeof f.lengthMm === 'number' ? { lengthMm: f.lengthMm } : {}),
        ...(typeof f.deflectionMm === 'number' ? { deflectionMm: f.deflectionMm } : {}),
        ...(matchedFlex.length > 1 ? { count: matchedFlex.length } : {}),
      }
    } else if (retainer === 'snap' || (key && snapStepPairs.has(key))) {
      snap = { verified: false }
    }
    joints.push({
      id,
      kind,
      ...(parent ? { parent } : {}),
      ...(child ? { child } : {}),
      ...(retainer ? { retainer } : {}),
      ...(control ? { control } : {}),
      ...(snap ? { snap } : {}),
    })
  }
  return joints.length ? joints : null
}
