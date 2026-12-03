/** Viewer-owned Gaussian surface-to-wireframe treatment on temporary display copies. */
import * as THREE from 'three'
import { CURSOR_FALLOFF } from './cursor-geometry.js'
import { createSurfaceIndex, partPath } from './surfaces.js'

/**
 * Blend the model's shaded surface into teal fill and dark triangle edges before tone mapping.
 * @param {THREE.Object3D} root - Displayed design hierarchy; original resources are retained for restoration.
 * @param {object} highlight - Validated model-local Gaussian regions.
 * @param {object | null} hover - Shared world-space sphere uniform; null disables cursor reveal.
 * @param {object | null} activity Shared mode/phase uniform; null disables activity treatment.
 * @param {object} [editPick] Shared render-mode uniform for sampling a live edit.
 * @returns {object} Visibility, suspend/resume controls retaining prepared display resources, and a disposer restoring originals.
 */
export function createHighlight(root, highlight, hover = null, activity = null, editPick = { value: false }) {
  const activityUniform = activity ?? { value: new THREE.Vector2() }
  const activityBounds = { value: new THREE.Vector2() }
  const activityMin = { value: new THREE.Vector3() }
  const activitySize = { value: new THREE.Vector3(1, 1, 1) }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, low = Infinity, high = -Infinity
  const enabled = { value: 1 }
  const diagEnabled = { value: 0 }
  const diagXray = { value: 1 }
  const diagContact = { value: new THREE.Vector4(0, 0, 0, 0) }
  let diagnosticState = null
  let diagnosticSuppressed = false
  const entries = []
  const hoverSphere = hover?.sphere ?? hover ?? { value: new THREE.Vector4() }
  const inverses = Array.from({ length: 8 }, () => new THREE.Matrix4())
  const count = { value: 0 }
  let selection = null
  const agentModes = { patch: 0, surface: 1, part: 2, edge: 3 }
  function syncMaterialFlags(mat, { transparent, opacity, depthWrite, side }) {
    // Flipping `transparent` or `side` changes Three.js shader defines (`#define OPAQUE`, `DOUBLE_SIDED`).
    const programChanged = mat.transparent !== transparent || mat.side !== side
    mat.transparent = transparent
    mat.opacity = opacity
    mat.depthWrite = depthWrite
    mat.side = side
    if (programChanged) mat.needsUpdate = true
  }
  function boxOverlapCenter(boxA, boxB) {
    const out = new THREE.Vector3()
    for (const axis of ['x', 'y', 'z']) {
      const lo = Math.max(boxA.min[axis], boxB.min[axis])
      const hi = Math.min(boxA.max[axis], boxB.max[axis])
      if (lo <= hi) out[axis] = (lo + hi) * 0.5
      else out[axis] = boxA.max[axis] < boxB.min[axis]
        ? (boxA.max[axis] + boxB.min[axis]) * 0.5
        : (boxB.max[axis] + boxA.min[axis]) * 0.5
    }
    return out
  }
  function entryLocalBox(entry, fadePart, fadeOffsetLocalMm) {
    if (fadePart && entry.node.name === fadePart && Array.isArray(fadeOffsetLocalMm) && fadeOffsetLocalMm.length === 3) {
      return entry.localBox.clone().translate(new THREE.Vector3(...fadeOffsetLocalMm))
    }
    return entry.localBox
  }
  function applyDiagnosticState() {
    if (!diagnosticState || diagnosticSuppressed) {
      diagEnabled.value = 0
      diagXray.value = 1
      diagContact.value.set(0, 0, 0, 0)
      for (const entry of entries) {
        entry.diagRole.value = 0
        entry.diagCenter.value.set(0, 0, 0, 0)
        entry.diagRadius.value = 0
        entry.diagHasOtherBox.value = 0
        entry.node.renderOrder = entry.originalRenderOrder
        entry.materials.forEach((mat, index) => {
          syncMaterialFlags(mat, entry.originalMaterialState[index])
        })
      }
      return
    }
    const { redParts, amberParts, probeParts, dimRest, localize = true, repairing, contactLocalMm, fadePart, fadeOffsetLocalMm } = diagnosticState
    const involvedEntries = entries.filter(entry => {
      const name = entry.node.name
      return redParts.has(name) || amberParts.has(name) || probeParts.has(name) || (fadePart && name === fadePart)
    })
    const anyMatched = involvedEntries.length > 0
    diagEnabled.value = anyMatched || contactLocalMm ? 1 : 0
    diagXray.value = dimRest === 'xray' ? 1 : 0
    if (contactLocalMm) diagContact.value.set(contactLocalMm[0], contactLocalMm[1], contactLocalMm[2], 1)
    else diagContact.value.set(0, 0, 0, 0)

    const smallerDiag = involvedEntries.reduce((smallest, entry) => (
      entry.localDiag > 0 ? Math.min(smallest, entry.localDiag) : smallest
    ), Infinity)
    const localRadius = Number.isFinite(smallerDiag)
      ? THREE.MathUtils.clamp(smallerDiag * 0.5, 8, 18)
      : 14

    for (const entry of entries) {
      const name = entry.node.name
      let role = 0
      if (fadePart && name === fadePart) role = 5
      else if (redParts.has(name)) role = repairing ? 3 : 1
      else if (amberParts.has(name)) role = 2
      else if (probeParts.has(name)) role = 4
      else if (anyMatched && dimRest === 'xray') role = 5
      else if (anyMatched && dimRest === 'dim') role = 6

      entry.diagCenter.value.set(0, 0, 0, 0)
      entry.diagRadius.value = 0
      entry.diagHasOtherBox.value = 0

      // Localize diagnostic highlights on large bodies only for contact/pairwise checks (never multi-part geometry lists).
      if (localize && role >= 1 && role <= 4) {
        const mates = involvedEntries.filter(other => other !== entry && !other.localBox.isEmpty())
        let otherBox = null
        if (mates.length && (contactLocalMm || mates.length === 1)) {
          otherBox = new THREE.Box3()
          for (const mate of mates) otherBox.union(entryLocalBox(mate, fadePart, fadeOffsetLocalMm))
        }
        const anchor = contactLocalMm
          ? new THREE.Vector3(...contactLocalMm)
          : (mates.length === 1 && otherBox && !entry.localBox.isEmpty() ? boxOverlapCenter(entry.localBox, otherBox) : null)
        const shouldLocalize = Boolean(anchor) && entry.localDiag > localRadius * 2.1
        if (shouldLocalize && anchor) {
          role = role === 1 ? 7 : role === 2 ? 8 : role === 3 ? 9 : 10
          entry.diagCenter.value.set(anchor.x, anchor.y, anchor.z, 1)
          entry.diagRadius.value = localRadius
          if (otherBox && !otherBox.isEmpty()) {
            entry.diagOtherMin.value.copy(otherBox.min)
            entry.diagOtherMax.value.copy(otherBox.max)
            entry.diagHasOtherBox.value = 1
          }
        }
      }

      entry.diagRole.value = role
      const useTransparentGlass = role === 5 || (dimRest === 'xray' && role >= 7)
      if (useTransparentGlass) {
        entry.node.renderOrder = role === 5 ? 1 : 2
        entry.materials.forEach((mat, index) => {
          syncMaterialFlags(mat, {
            transparent: true,
            opacity: entry.originalMaterialState[index].opacity,
            depthWrite: false,
            side: THREE.FrontSide,
          })
        })
      } else {
        entry.node.renderOrder = entry.originalRenderOrder
        entry.materials.forEach((mat, index) => {
          syncMaterialFlags(mat, entry.originalMaterialState[index])
        })
      }
    }
  }
  function update(next) {
    selection = next.selection ?? null
    if (selection && entries.length && !entries.some(entry => JSON.stringify(selection.partPath) === JSON.stringify(partPath(entry.node, root))
      && entry.copy.userData.rumiSurfaceIndex.ids.includes(selection.surfaceId))) throw new Error('Cursor selection does not match this model revision')
    for (const entry of entries) updateSelection(entry)
    count.value = next.blobs.length
    next.blobs.forEach((blob, index) => inverses[index].compose(
      new THREE.Vector3(...blob.center),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(...blob.rotationDegrees.map(THREE.MathUtils.degToRad), 'XYZ')),
      new THREE.Vector3(...blob.radii),
    ).invert())
  }
  function updateSelection(entry) {
    entry.agentMesh.value = !selection || JSON.stringify(selection.partPath) === JSON.stringify(partPath(entry.node, root)) ? 1 : 0
    entry.agentSurface.value = selection?.surfaceId ?? -1
    entry.agentMode.value = selection ? agentModes[selection.mode] : -1
  }
  update(highlight)
  root.updateWorldMatrix(true, true)
  const unplace = root.parent ? root.parent.matrixWorld.clone().invert() : new THREE.Matrix4()
  const dispose = () => {
    for (const entry of entries.splice(0)) {
      entry.node.geometry = entry.geometry
      entry.node.material = entry.material
      entry.node.renderOrder = entry.originalRenderOrder
      entry.copy.dispose()
      for (const material of entry.materials) material.dispose()
    }
  }
  try {
    root.traverse(node => {
      if (!node.isMesh) return
      const geometry = node.geometry
      const material = node.material
      const copy = geometry.index ? geometry.toNonIndexed() : geometry.clone()
      const entry = {
        node, geometry, material, copy, materials: [], originalMaterialState: [], originalRenderOrder: node.renderOrder,
        localBox: new THREE.Box3(), localDiag: 0,
        agentMesh: { value: 1 }, agentSurface: { value: -1 }, agentMode: { value: -1 }, diagRole: { value: 0 },
        diagCenter: { value: new THREE.Vector4(0, 0, 0, 0) }, diagRadius: { value: 0 },
        diagOtherMin: { value: new THREE.Vector3() }, diagOtherMax: { value: new THREE.Vector3() },
        diagHasOtherBox: { value: 0 },
      }
      updateSelection(entry)
      const spatial = createSurfaceIndex(copy)
      copy.userData.rumiSurfaceIndex = spatial
      if (geometry.userData.rumiBrepFaces) copy.userData.rumiBrepFaces = geometry.userData.rumiBrepFaces
      copy.setAttribute('rumiSurface', new THREE.BufferAttribute(spatial.ids, 1))
      copy.setAttribute('rumiBoundary', new THREE.BufferAttribute(spatial.boundary, 3))
      entries.push(entry)
      const position = copy.getAttribute('position')
      const bary = new Float32Array(position.count * 3)
      const local = new Float32Array(position.count * 3)
      const matrix = unplace.clone().multiply(node.matrixWorld)
      const point = new THREE.Vector3()
      for (let i = 0; i < position.count; i++) {
        bary[i * 3 + i % 3] = 1
        point.fromBufferAttribute(position, i).applyMatrix4(matrix).toArray(local, i * 3)
        entry.localBox.expandByPoint(point)
        minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x)
        minY = Math.min(minY, point.y); maxY = Math.max(maxY, point.y)
        low = Math.min(low, point.z); high = Math.max(high, point.z)
      }
      if (!entry.localBox.isEmpty()) entry.localDiag = entry.localBox.getSize(point).length()
      copy.setAttribute('rumiBarycentric', new THREE.BufferAttribute(bary, 3))
      copy.setAttribute('rumiLocalPoint', new THREE.BufferAttribute(local, 3))
      copy.computeBoundingBox()
      copy.computeBoundingSphere()
      entry.materials = (Array.isArray(material) ? material : [material]).map(original => {
        const clone = original.clone()
        entry.originalMaterialState.push({
          transparent: clone.transparent,
          opacity: clone.opacity,
          depthWrite: clone.depthWrite,
          side: clone.side,
        })
        clone.onBeforeCompile = (shader, renderer) => {
          original.onBeforeCompile(shader, renderer)
          shader.uniforms.rumiActivity = activityUniform
          shader.uniforms.rumiActivityBounds = activityBounds
          shader.uniforms.rumiActivityMin = activityMin
          shader.uniforms.rumiActivitySize = activitySize
          shader.uniforms.rumiRegions = { value: inverses }
          shader.uniforms.rumiRegionCount = count
          shader.uniforms.rumiHover = hoverSphere
          shader.uniforms.rumiReveal = enabled
          shader.uniforms.rumiCursorMesh = hover?.mesh ?? { value: -1 }
          shader.uniforms.rumiCursorSurface = hover?.surface ?? { value: -1 }
          shader.uniforms.rumiCursorMode = hover?.mode ?? { value: 0 }
          shader.uniforms.rumiEditPick = editPick
          shader.uniforms.rumiMeshId = { value: node.id }
          shader.uniforms.rumiAgentMesh = entry.agentMesh
          shader.uniforms.rumiAgentSurface = entry.agentSurface
          shader.uniforms.rumiAgentMode = entry.agentMode
          shader.uniforms.rumiDiagRole = entry.diagRole
          shader.uniforms.rumiDiagEnabled = diagEnabled
          shader.uniforms.rumiDiagXray = diagXray
          shader.uniforms.rumiDiagContact = diagContact
          shader.uniforms.rumiDiagCenter = entry.diagCenter
          shader.uniforms.rumiDiagRadius = entry.diagRadius
          shader.uniforms.rumiDiagOtherMin = entry.diagOtherMin
          shader.uniforms.rumiDiagOtherMax = entry.diagOtherMax
          shader.uniforms.rumiDiagHasOtherBox = entry.diagHasOtherBox
          shader.vertexShader = 'attribute float rumiSurface; attribute vec3 rumiBoundary; varying float rumiSurfaceId; varying vec3 rumiBorder; attribute vec3 rumiBarycentric; attribute vec3 rumiLocalPoint; varying vec3 rumiBary; varying vec3 rumiPoint; varying vec3 rumiWorldPoint;\n' + shader.vertexShader
          shader.vertexShader = shader.vertexShader.replace('#include <project_vertex>', '#include <project_vertex>\nrumiSurfaceId = rumiSurface; rumiBorder = rumiBoundary; rumiBary = rumiBarycentric; rumiPoint = rumiLocalPoint; rumiWorldPoint = (modelMatrix * vec4(transformed, 1.0)).xyz;')
          shader.fragmentShader = `uniform bool rumiEditPick; uniform vec2 rumiActivity, rumiActivityBounds; uniform vec3 rumiActivityMin, rumiActivitySize; uniform float rumiCursorMesh, rumiCursorSurface, rumiCursorMode, rumiMeshId, rumiAgentMesh, rumiAgentSurface, rumiAgentMode, rumiDiagRole, rumiDiagEnabled, rumiDiagXray, rumiDiagRadius, rumiDiagHasOtherBox; uniform vec4 rumiDiagContact, rumiDiagCenter; uniform vec3 rumiDiagOtherMin, rumiDiagOtherMax; varying float rumiSurfaceId; varying vec3 rumiBorder; uniform mat4 rumiRegions[8]; uniform int rumiRegionCount; uniform float rumiReveal; uniform vec4 rumiHover; varying vec3 rumiBary; varying vec3 rumiPoint; varying vec3 rumiWorldPoint;\n` + shader.fragmentShader
          shader.fragmentShader = shader.fragmentShader.replace('#include <alphatest_fragment>', `#include <alphatest_fragment>
            if (rumiEditPick) {
              if (diffuseColor.a <= 0.0) discard;
              gl_FragColor = vec4(rumiMeshId, rumiSurfaceId, distance(rumiWorldPoint, cameraPosition), 2.0);
              return;
            }`)
          shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `
            float field = 0.0;
            for (int i = 0; i < 8; i++) {
              if (i >= rumiRegionCount) break;
              vec3 q = (rumiRegions[i] * vec4(rumiPoint, 1.0)).xyz;
              field = max(field, exp(-1.5 * dot(q, q)));
            }
            float amount = smoothstep(0.08, 0.42, field) * rumiReveal;
            float cursorAmount = 0.0;
            if (rumiHover.w > 0.0) {
              vec3 q = (rumiWorldPoint - rumiHover.xyz) / rumiHover.w;
              cursorAmount = smoothstep(${CURSOR_FALLOFF.threshold}, 0.42, exp(-${CURSOR_FALLOFF.exponent} * dot(q, q)));
            }
            vec3 edges = smoothstep(vec3(0.0), fwidth(rumiBary) * 1.25, rumiBary);
            float edge = 1.0 - min(min(edges.x, edges.y), edges.z);
            vec3 borderEdges = (1.0 - smoothstep(vec3(0.0), fwidth(rumiBary) * 5.0, rumiBary)) * rumiBorder;
            float border = max(max(borderEdges.x, borderEdges.y), borderEdges.z);
            float sameSurface = abs(rumiSurfaceId - rumiCursorSurface) < 0.5 ? 1.0 : 0.0;
            if (rumiCursorMode == 1.0 || rumiCursorMode == 2.0) cursorAmount = rumiHover.w > 0.0 ? 0.85 : 0.0;
            if (rumiCursorMode != 2.0) cursorAmount *= sameSurface;
            if (rumiCursorMode == 3.0) cursorAmount *= border;
            cursorAmount *= abs(rumiCursorMesh - rumiMeshId) < 0.5 ? 1.0 : 0.0;
            if (rumiAgentMode >= 0.0) {
              if (rumiAgentMode == 1.0 || rumiAgentMode == 2.0) amount = 0.85 * rumiReveal;
              if (rumiAgentMode != 2.0) amount *= abs(rumiSurfaceId - rumiAgentSurface) < 0.5 ? 1.0 : 0.0;
              if (rumiAgentMode == 3.0) amount *= border;
              amount *= rumiAgentMesh;
            }
            // Linear-light Crisp Clay Accents colors sampled from the Rumi lightbulb icon.
            vec3 underlying = mix(vec3(0.03, 0.52, 0.52), vec3(0.004, 0.055, 0.058), edge);
            outgoingLight = mix(outgoingLight, underlying, amount);
            bool diagActive = rumiDiagEnabled > 0.5 && rumiDiagRole > 0.5;
            if (rumiActivity.x > 0.5 && !diagActive) {
              float phase = rumiActivity.y * 6.2831853;
              float level = clamp((rumiPoint.z - rumiActivityBounds.x) / max(rumiActivityBounds.y, 0.001), 0.0, 1.0);
              vec3 normPos = clamp((rumiPoint - rumiActivityMin) / rumiActivitySize, 0.0, 1.0);
              vec3 faceNormal = normalize(cross(dFdx(rumiWorldPoint), dFdy(rumiWorldPoint)));
              vec3 viewDir = normalize(cameraPosition - rumiWorldPoint);
              float rim = pow(1.0 - abs(dot(faceNormal, viewDir)), 3.0);
              if (rumiActivity.x < 1.5) {
                float wave = 0.5 + 0.5 * sin(level * 6.2831853 - phase);
                outgoingLight = mix(outgoingLight, vec3(0.03, 0.58, 0.58), 0.12 + 0.30 * wave * wave + 0.18 * rim);
              } else if (rumiActivity.x < 2.5) {
                float scanCenter = 0.5 - 0.5 * cos(phase);
                float scan = 1.0 - smoothstep(0.035, 0.18, abs(level - scanCenter));
                outgoingLight = mix(outgoingLight, vec3(0.03, 0.58, 0.58), 0.12 + scan * 0.55 + 0.12 * rim);
              } else if (rumiActivity.x < 3.5) {
                float diag = normPos.x * 0.35 + normPos.y * 0.65 + normPos.z * 0.95;
                float forgeWave = 0.5 + 0.5 * sin(diag * 7.5 - phase);
                float crest = pow(forgeWave, 4.0);
                vec3 forgeColor = mix(vec3(0.02, 0.16, 0.68), vec3(0.24, 0.58, 1.0), crest * 0.65 + rim * 0.35);
                outgoingLight = mix(outgoingLight, forgeColor, 0.12 + 0.34 * forgeWave * forgeWave + 0.24 * rim);
              } else if (rumiActivity.x < 4.5) {
                float bucket = mod(floor(rumiSurfaceId + 0.5) + mod(rumiMeshId, 17.0) * 3.0, 6.0);
                float activeBucket = rumiActivity.y * 6.0;
                float bDist = min(abs(bucket - activeBucket), 6.0 - abs(bucket - activeBucket));
                float partLit = 1.0 - smoothstep(0.18, 1.05, bDist);
                float luma = dot(outgoingLight, vec3(0.2126, 0.7152, 0.0722));
                vec3 calmBase = mix(outgoingLight, vec3(luma) * vec3(0.96, 0.94, 0.88), 0.38 * (1.0 - partLit));
                vec3 auraColor = mix(vec3(0.84, 0.54, 0.02), vec3(0.98, 0.86, 0.22), rim * 0.55);
                outgoingLight = mix(calmBase, auraColor, partLit * (0.36 + 0.32 * rim) + 0.10 * rim);
              } else if (rumiActivity.x < 5.5) {
                // Grounded rule: reserve red strictly for verified collisions; clearance scans stay cool cobalt-aqua.
                float scanCenter = 0.5 - 0.5 * cos(phase);
                float scan = 1.0 - smoothstep(0.04, 0.20, abs(level - scanCenter));
                vec3 scanColor = mix(vec3(0.04, 0.34, 0.78), vec3(0.16, 0.78, 0.86), scan * 0.72 + rim * 0.28);
                outgoingLight = mix(outgoingLight, scanColor, 0.14 + scan * 0.44 + 0.18 * rim);
              } else if (rumiActivity.x < 6.5) {
                float frontier = rumiActivity.y;
                float below = smoothstep(frontier + 0.06, frontier - 0.06, level);
                float frontierBand = exp(-pow((level - frontier) / 0.075, 2.0));
                float layerRipple = 0.5 + 0.5 * sin(level * 44.0);
                vec3 emTint = mix(vec3(0.02, 0.48, 0.22), vec3(0.22, 0.88, 0.54), frontierBand);
                outgoingLight = mix(outgoingLight, emTint, below * (0.12 + 0.14 * layerRipple) + frontierBand * 0.58 + 0.12 * rim);
              } else if (rumiActivity.x < 7.5) {
                vec2 centered = normPos.xy - vec2(0.5);
                float angle = length(centered) > 0.0001 ? atan(centered.y, centered.x) : 0.0;
                float swirl = 0.5 + 0.5 * sin(angle * 2.0 + level * 4.0 - phase * 2.0);
                vec3 kineticColor = mix(vec3(0.02, 0.52, 0.54), vec3(0.24, 0.88, 0.88), rim * 0.55 + swirl * 0.35);
                outgoingLight = mix(outgoingLight, kineticColor, 0.14 + 0.24 * swirl + 0.30 * rim);
              } else if (rumiActivity.x < 8.5) {
                vec3 orbDir = normalize(vec3(cos(phase), sin(phase), 0.38));
                float keyDiff = max(dot(faceNormal, orbDir), 0.0);
                vec3 halfVec = normalize(orbDir + viewDir);
                float keySpec = pow(max(dot(faceNormal, halfVec), 0.0), 14.0);
                float align = clamp(0.5 + dot(normalize(vec3(normPos.xy - vec2(0.5), 0.001)), orbDir) * 0.5, 0.0, 1.0);
                vec3 litBase = outgoingLight * (0.64 + 0.52 * keyDiff);
                float bloom = clamp(keySpec * 0.65 + keyDiff * align * 0.34 + rim * align * 0.42, 0.0, 0.85);
                outgoingLight = mix(litBase, vec3(0.18, 0.54, 0.96), bloom);
              } else {
                float distCenter = length(normPos - vec3(0.5));
                float focusMask = rumiRegionCount > 0 ? smoothstep(0.04, 0.45, field) : exp(-2.2 * distCenter * distCenter);
                float ringWave = 0.5 + 0.5 * sin(distCenter * 18.0 - phase * 2.0);
                vec3 roseColor = mix(vec3(0.88, 0.11, 0.16), vec3(1.0, 0.44, 0.49), ringWave * 0.45 + rim * 0.4);
                outgoingLight = mix(outgoingLight, roseColor, 0.08 + focusMask * (0.28 + 0.32 * ringWave) + 0.20 * rim);
              }
            }
            if (diagActive) {
              vec3 diagNormal = normalize(cross(dFdx(rumiWorldPoint), dFdy(rumiWorldPoint)));
              vec3 diagView = normalize(cameraPosition - rumiWorldPoint);
              float diagRim = pow(1.0 - abs(dot(diagNormal, diagView)), 2.4);
              float diagLuma = dot(outgoingLight, vec3(0.2126, 0.7152, 0.0722));
              if (rumiDiagRole < 1.5) {
                vec3 redTone = vec3(0.84, 0.075, 0.025) * (0.45 + 0.72 * clamp(diagLuma, 0.0, 1.2)) + vec3(0.32, 0.06, 0.04) * diagRim;
                outgoingLight = mix(outgoingLight, redTone, 0.82);
                if (rumiDiagContact.w > 0.5) {
                  float d = distance(rumiPoint, rumiDiagContact.xyz);
                  outgoingLight = mix(outgoingLight, vec3(1.0, 0.88, 0.64), exp(-(d * d) / 26.0) * 0.78);
                }
              } else if (rumiDiagRole < 2.5) {
                vec3 amberTone = vec3(0.88, 0.36, 0.01) * (0.45 + 0.72 * clamp(diagLuma, 0.0, 1.2)) + vec3(0.35, 0.18, 0.03) * diagRim;
                outgoingLight = mix(outgoingLight, amberTone, 0.80);
                if (rumiDiagContact.w > 0.5) {
                  float d = distance(rumiPoint, rumiDiagContact.xyz);
                  outgoingLight = mix(outgoingLight, vec3(1.0, 0.92, 0.68), exp(-(d * d) / 36.0) * 0.56);
                }
              } else if (rumiDiagRole < 3.5) {
                float pulse = 0.5 + 0.5 * sin(rumiActivity.y * 6.2831853 - rumiPoint.z * 0.12);
                vec3 repairTone = vec3(0.84, 0.09, 0.035) * (0.45 + 0.72 * clamp(diagLuma, 0.0, 1.2)) + vec3(0.34, 0.09, 0.05) * diagRim;
                outgoingLight = mix(outgoingLight, repairTone, 0.50 + 0.34 * pulse);
                if (rumiDiagContact.w > 0.5) {
                  float d = distance(rumiPoint, rumiDiagContact.xyz);
                  outgoingLight = mix(outgoingLight, vec3(1.0, 0.86, 0.62), exp(-(d * d) / 30.0) * (0.46 + 0.34 * pulse));
                }
              } else if (rumiDiagRole < 4.5) {
                float wave = 0.5 + 0.5 * sin(rumiActivity.y * 6.2831853 + rumiPoint.z * 0.12);
                vec3 aquaTone = vec3(0.03, 0.62, 0.62) * (0.48 + 0.70 * clamp(diagLuma, 0.0, 1.2)) + vec3(0.24, 0.88, 0.88) * diagRim;
                outgoingLight = mix(outgoingLight, aquaTone, 0.44 + 0.28 * wave + 0.16 * diagRim);
              } else if (rumiDiagRole < 5.5) {
                vec3 glassTone = mix(vec3(diagLuma), vec3(0.46, 0.54, 0.66), 0.52) + vec3(0.42, 0.52, 0.68) * diagRim * 0.48;
                outgoingLight = glassTone;
                diffuseColor.a *= clamp(0.15 + diagRim * 0.28, 0.08, 0.46);
              } else if (rumiDiagRole < 6.5) {
                outgoingLight = mix(outgoingLight, vec3(diagLuma) * 0.82, 0.70);
              } else {
                // Localized diagnostic highlight on large bodies so only the contact region between the two meshes lights up.
                float dCenter = rumiDiagCenter.w > 0.5 ? distance(rumiPoint, rumiDiagCenter.xyz) : 0.0;
                float rLocal = max(rumiDiagRadius, 6.0);
                float radial = rumiDiagCenter.w > 0.5 ? (1.0 - smoothstep(rLocal * 0.42, rLocal * 1.15, dCenter)) : 1.0;
                float boxMask = 1.0;
                if (rumiDiagHasOtherBox > 0.5) {
                  vec3 dBoxVec = max(max(rumiDiagOtherMin - rumiPoint, rumiPoint - rumiDiagOtherMax), vec3(0.0));
                  float dBox = length(dBoxVec);
                  float nearOther = 1.0 - smoothstep(1.2, max(rLocal * 0.85, 5.5), dBox);
                  float nearCore = rumiDiagCenter.w > 0.5 ? (1.0 - smoothstep(rLocal * 0.22, rLocal * 0.62, dCenter)) : 0.0;
                  boxMask = max(nearOther, nearCore);
                }
                float localMask = clamp(radial * boxMask, 0.0, 1.0);
                float ringBand = exp(-pow((localMask - 0.32) / 0.14, 2.0)) * step(0.05, localMask);
                vec3 activeColor;
                float activeWeight = 0.86;
                if (rumiDiagRole < 7.5) {
                  activeColor = vec3(0.86, 0.075, 0.025) * (0.46 + 0.72 * clamp(diagLuma, 0.0, 1.2)) + vec3(0.36, 0.07, 0.04) * diagRim;
                  if (rumiDiagContact.w > 0.5) {
                    float dHit = distance(rumiPoint, rumiDiagContact.xyz);
                    activeColor = mix(activeColor, vec3(1.0, 0.88, 0.64), exp(-(dHit * dHit) / 26.0) * 0.78);
                  }
                } else if (rumiDiagRole < 8.5) {
                  activeColor = vec3(0.90, 0.38, 0.015) * (0.46 + 0.72 * clamp(diagLuma, 0.0, 1.2)) + vec3(0.38, 0.20, 0.03) * diagRim;
                  if (rumiDiagContact.w > 0.5) {
                    float dHit = distance(rumiPoint, rumiDiagContact.xyz);
                    activeColor = mix(activeColor, vec3(1.0, 0.93, 0.70), exp(-(dHit * dHit) / 34.0) * 0.58);
                  }
                } else if (rumiDiagRole < 9.5) {
                  float pulse = 0.5 + 0.5 * sin(rumiActivity.y * 6.2831853 - rumiPoint.z * 0.12);
                  activeColor = vec3(0.86, 0.09, 0.035) * (0.46 + 0.72 * clamp(diagLuma, 0.0, 1.2)) + vec3(0.36, 0.09, 0.05) * diagRim;
                  activeWeight = 0.58 + 0.32 * pulse;
                  if (rumiDiagContact.w > 0.5) {
                    float dHit = distance(rumiPoint, rumiDiagContact.xyz);
                    activeColor = mix(activeColor, vec3(1.0, 0.86, 0.62), exp(-(dHit * dHit) / 28.0) * (0.48 + 0.34 * pulse));
                  }
                } else {
                  float wave = 0.5 + 0.5 * sin(rumiActivity.y * 6.2831853 + rumiPoint.z * 0.12);
                  activeColor = vec3(0.03, 0.64, 0.64) * (0.48 + 0.70 * clamp(diagLuma, 0.0, 1.2)) + vec3(0.26, 0.90, 0.90) * diagRim;
                  activeWeight = 0.54 + 0.28 * wave;
                }
                if (rumiDiagXray > 0.5) {
                  vec3 baseGlass = mix(vec3(diagLuma), vec3(0.50, 0.54, 0.64), 0.52) + vec3(0.46, 0.50, 0.64) * diagRim * 0.46;
                  float glassAlpha = clamp(0.14 + diagRim * 0.26, 0.08, 0.42);
                  float blendAmt = clamp(localMask * activeWeight + ringBand * 0.22, 0.0, 1.0);
                  outgoingLight = mix(baseGlass, activeColor, blendAmt);
                  diffuseColor.a *= mix(glassAlpha, 0.90, smoothstep(0.06, 0.55, localMask));
                } else {
                  vec3 dimBase = mix(outgoingLight, vec3(diagLuma) * 0.82, 0.70);
                  float blendAmt = clamp(localMask * activeWeight + ringBand * 0.20, 0.0, 1.0);
                  outgoingLight = mix(dimBase, activeColor, blendAmt);
                }
              }
            }
            vec3 cursorColor = vec3(0.16, 0.44, 0.88);
            outgoingLight = mix(outgoingLight, cursorColor, 0.62 * cursorAmount * (1.0 - step(0.01, amount)));
            #include <opaque_fragment>`)
        }
        clone.customProgramCacheKey = () => `${original.customProgramCacheKey()}:rumi-highlight:activity-8`
        return clone
      })
      node.geometry = copy
      node.material = Array.isArray(material) ? entry.materials : entry.materials[0]
    })
    if (!Number.isFinite(low)) { low = 0; high = 0; minX = 0; maxX = 0; minY = 0; maxY = 0 }
    activityBounds.value.set(low, Math.max(high - low, 0.001))
    activityMin.value.set(minX, minY, low)
    activitySize.value.set(Math.max(maxX - minX, 0.001), Math.max(maxY - minY, 0.001), Math.max(high - low, 0.001))
    update(highlight)
    applyDiagnosticState()
  } catch (error) {
    dispose()
    throw error
  }
  return {
    update,
    setVisible(visible) { enabled.value = visible ? 1 : 0 },
    setDiagnostic(next) {
      diagnosticState = next ?? null
      applyDiagnosticState()
    },
    setDiagnosticSuppressed(suppressed) {
      const flag = Boolean(suppressed)
      if (diagnosticSuppressed === flag) return
      diagnosticSuppressed = flag
      applyDiagnosticState()
    },
    suspend() {
      for (const entry of entries) {
        entry.node.geometry = entry.geometry
        entry.node.material = entry.material
        entry.node.renderOrder = entry.originalRenderOrder
      }
    },
    resume() {
      for (const entry of entries) {
        entry.node.geometry = entry.copy
        entry.node.material = Array.isArray(entry.material) ? entry.materials : entry.materials[0]
      }
      applyDiagnosticState()
    },
    dispose,
  }
}
