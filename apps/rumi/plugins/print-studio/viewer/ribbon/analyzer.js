/**
 * Parallel live-transcript and draft analyzer that streams dynamic 3D CAD shape ribbon
 * options using the fastest configured model route (defaulting to gpt-6.2-sol ultrafast).
 */
import { CATALOG_PROMPT_SUMMARY, expandPieceSpec, normalizeRibbonCard } from './catalog.js'
import {
  buildFallbackMounts,
  compactRegionsForPrompt,
  createCustomSurfaceMount,
  formatConfirmedPlacement,
  normalizeCardMounts,
  normalizeMountCandidate,
} from './placement.js'

const MAX_SESSIONS = 8
const MAX_RECENT_CARDS = 50
const MAX_HISTORY = 5
const MAX_MOUNTS = 4
const FALLBACK_ERROR_CODES = new Set([
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'NO_CREDENTIAL_STORE',
  'AUTH_REQUIRED',
  'PROVIDER_NOT_FOUND',
  'UNKNOWN_PROVIDER',
  'ADAPTER_NOT_FOUND',
  'MODEL_UNSUPPORTED',
  'MODEL_NOT_FOUND',
  'UNKNOWN_MODEL',
  'UNSUPPORTED_PROVIDER',
])

const RIBBON_SYSTEM_PROMPT = [
  'You power Rumi’s live vertical 3D shape ribbon for kids designing 3D-printable models.',
  'Read the current spoken/typed fragment and optional model context, and decide whether showing 4–5 concrete 3D piece cards right now will help the child visually pick or disambiguate the 3D part or feature they are describing.',
  '',
  'Output STRICT NDJSON only — one JSON object per line, no markdown fences, no commentary.',
  'Line 1 MUST be either:',
  '  {"show":false}',
  'or:',
  '  {"show":true,"topic":"2-4 word topic"}',
  'Decision rule:',
  '- Emit {"show":true,"topic":"..."} when the person is describing a 3D part, attachment, enclosure, frame, cutout, mechanism, or visual redesign/replacement (or visually refining currently visibleCards) where seeing 4–5 concrete 3D shape options helps them pick what it looks like.',
  '- Emit {"show":false} for questions or explanations ("why did you...", "wouldn\'t it snag..."), fit/tolerance/flex/printability fixes with no new shape choice ("make it flex", "I printed it and it stuck"), removals/undo/moves/recolors/continuations ("get rid of...", "paint it blue", "keep going"), picking an already-shown option ("let\'s go with #4"), or incomplete sentence fragments before any part or shape is named.',
  '',
  'When show is true, emit 4–5 lines (never more than maxCards).',
  'COUPLED (MOUNT + MESH) CARD CONTRACT: whenever `surfaces` or `regions` are present in the input, EVERY card line MUST decide its mounting location AND its mesh together in the SAME JSON object — put `"mount"` FIRST inside each card object, followed immediately by its geometry built for that exact mount:',
  '  {"label":"Short Name","note":"brief cue","mount":{"label":"2-4 word wall spot","surfaceId":"<exact id from surfaces>","targetRegionId":"<optional reached/protected id from regions>","relation":"project_around|flush_on|mirror_pair|wrap_over|in_front|behind|on_top|under|flush_side","anchorPattern":"4_corners|2_sides|2_vertical|center","clearanceMm":3,"alternates":[{"surfaceId":"<optional alternate rigid surface id>","label":"alt spot"}]},"space":"mount_mm","op":"compose|sweep|loft|extrude|revolve",...}',
  'Or, ONLY when a single standard catalog part genuinely matches the request (e.g., a gear, hinge, dome, collar, wheel, or simple single-bar handle), you may emit a catalog preset with its mount:',
  '  {"label":"Short Name","note":"brief cue","mount":{...},"preset":"<catalog_id>","params":{...}}',
  'Never force-fit a single-bar handle or flat washer ring when the user asks for a multi-beam frame, exoskeleton, cage, truss, enclosure, canopy, rack, or custom structural form — compose the real 3D structure directly in `space:"mount_mm"`.',
  '',
  'Structural mounting rules (domain-general):',
  '- Never attach a part onto a `moving:true` sub-part or leave it floating in air. Always choose `mount.surfaceId` from `surfaces` — a rigid planar wall or deck on the fixed body where the part’s base or legs physically attach.',
  '- Separate attachment from reach: when a part wraps around, shields, houses, or spans over another region (especially a moving part), pick `mount.surfaceId` as a rigid wall/deck facing or bordering that region, set `mount.targetRegionId` to the reached/protected region, set `relation:"project_around"`, and pick `anchorPattern:"4_corners"` for four-point frames/enclosures, `"2_sides"` or `"2_vertical"` for two-point arches/rails, or `"center"` for single-point attachments.',
  '- Different cards may target DIFFERENT rigid surfaces or anchor patterns when multiple valid structural interpretations exist (e.g., one option anchored at 4 corners of a vertical wall, another anchored to an adjacent deck, another as a 2-side arched frame). Include 1–2 plausible `"alternates"` surfaces on each card’s `mount` when appropriate.',
  '- Include nearby `moving:true` regionIds in `mount.clearMoving` and keep `clearanceMm >= 3` when spanning near moving parts.',
  '',
  'Mount-local millimetre coordinate frame (`"space":"mount_mm"`):',
  '- Origin `(0, 0, 0)` is the center of `mount.surfaceId` (`size: [W, H]` mm).',
  '- `X` runs across the surface width (`-W/2` to `+W/2` mm). Use `"mirror":"x"` on symmetric left/right beams so half the children describe the full symmetric structure cleanly.',
  '- `+Y` projects OUTWARD from the mounting surface (`y = 0` is flush against the wall; `y > 0` extends outward in mm; `y < 0` cuts into the wall). Anchor mounting roots right at `y = 0` (e.g., at `x ≈ ±(W/2 - 3), z ≈ ±(H/2 - 3)` for `4_corners`).',
  '- `Z` runs along the surface height (`-H/2` to `+H/2` mm, +Z is up on walls).',
  '- Use each surface’s `inFront` list directly: every `inFront` box `{id, x:[min,max], y:[min,max], z:[min,max], moving?}` is ALREADY expressed in that exact `(X, Y, Z)` mount_mm frame. Size frames/guards to clear `moving:true` boxes by `>= clearanceMm` and use realistic 3D-printable beam/wall radii (`rStart` typically `1.8`–`3.0` mm on small/medium models; `smooth:false` for crisp straight structural beams, `smooth:true` for curved roll bars).',
  '',
  'Visual disambiguation rule: make the 4–5 cards deliberately distinct in silhouette, structural layout, edge style (`round` vs `chamfered`/`oct` vs `blocky`/`rect`), solid vs open beam/hollow, or mounting layout.',
  'If visibleCards or selectedCard are present and the user refines them ("like #2, wider", "more blocky", or a vary request), generate 4–5 focused variations around that piece in the same mount frame.',
  '',
  'Custom op fields (use `space:"mount_mm"` in millimetres when `mount.surfaceId` is set; omit `space` for unit-space [-1, 1] scratch shapes when no model is loaded):',
  '- revolve: profile:[[r,z],...], arcDeg?(20..360)',
  '- sweep: path:[[x,y,z],...], rStart, rEnd?, section?("circle"|"oval"|"rect"|"oct"|"hex"), smooth?(bool), hollow?(bool)',
  '- loft: sections:[{z,shape:"circle"|"oval"|"rect"|"rounded_rect"|"chamfer_rect"|"airfoil"|"poly",rx,ry,x?,y?,rotDeg?},...]',
  '- extrude: points:[[x,y],...], depth, bevel?, axis?("z"|"y"|"x")',
  '- compose: children:[...] (up to 32), pos?, rot?, repeat?:{count,axis}, mirror?("x"|"y"|"z"), role?("cutout")',
  '',
  'Optional catalog IDs (universal modifiers: edgeStyle:"round"|"chamfered"|"blocky", fill:"solid"|"hollow", mountPlane:"flat"|"outward"):',
  CATALOG_PROMPT_SUMMARY,
].join('\n')

function isFallbackError(error) {
  const code = error?.code
  if (typeof code === 'string' && FALLBACK_ERROR_CODES.has(code)) return true
  const message = typeof error?.message === 'string' ? error.message : ''
  return /no (?:api key|credential)|missing credential|unknown provider|provider .* not found|adapter .* not found|sign in/iu.test(message)
}

function wordCount(text) {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  return trimmed ? trimmed.split(/\s+/u).length : 0
}

function tryParseJsonLine(line) {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('```')) return null
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try { return JSON.parse(trimmed.slice(start, end + 1)) }
  catch (_malformedLine) { return null }
}

function normalizeNameKey(label) {
  return typeof label === 'string' ? label.trim().toLowerCase().replace(/\s+/g, ' ') : ''
}

function extractTokens(text) {
  const clean = typeof text === 'string' ? text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ') : ''
  return clean.split(/[\s-]+/).filter(token => token.length >= 3)
}

function rememberCard(entry, card) {
  const key = normalizeNameKey(card?.label)
  if (!key) return
  const placement = card.mount ? formatConfirmedPlacement(card.mount) : null
  entry.recent.delete(key)
  entry.recent.set(key, {
    label: card.label,
    ...(card.note ? { note: card.note } : {}),
    kind: card.kind,
    family: card.family,
    ...(card.jointsRecipe ? { jointsRecipe: card.jointsRecipe } : {}),
    ...(placement ? { placement } : {}),
    spec: card.spec,
    ops: card.ops,
  })
  while (entry.recent.size > MAX_RECENT_CARDS) {
    const oldest = entry.recent.keys().next().value
    entry.recent.delete(oldest)
  }
}

function matchRecentCards(entry, queryText, excludeKeys = new Set()) {
  if (!entry?.recent?.size || typeof queryText !== 'string' || !queryText.trim()) return []
  const lower = queryText.toLowerCase()
  const queryTokens = new Set(extractTokens(queryText))
  const ordered = [...entry.recent.entries()].reverse()
  const matches = []
  for (const [key, item] of ordered) {
    if (excludeKeys.has(key)) continue
    if (key.length >= 4 && lower.includes(key)) {
      matches.push(item)
    } else {
      const labelTokens = extractTokens(key)
      if (labelTokens.length >= 2 && labelTokens.every(token => queryTokens.has(token))) {
        matches.push(item)
      }
    }
    if (matches.length >= 6) break
  }
  return matches
}

/**
 * Create the session-scoped live shape ribbon analyzer and state store.
 * @param {object} deps Collaborators: `ctx`, `config`, `onChange`, `onSettled`, `onSelect`, `diagnostics`.
 * @returns {object} Live transcript/draft ingestion, card selection, branching, and disposal controls.
 */
export function createShapeRibbon({
  ctx,
  getLlm = null,
  config,
  onChange = () => {},
  onSettled = () => {},
  onSelect = () => {},
  onMount = () => {},
  diagnostics = null,
}) {
  const resolveLlm = () => (typeof getLlm === 'function' ? getLlm() : ctx?.llm ?? null)
  const sessions = new Map()
  let closed = false

  function stateFor(sessionId) {
    let entry = sessions.get(sessionId)
    if (entry) {
      sessions.delete(sessionId)
      sessions.set(sessionId, entry)
      return entry
    }
    entry = {
      open: false,
      streaming: false,
      source: 'live',
      topic: '',
      cards: [],
      selectedId: null,
      mounts: [],
      selectedMountId: null,
      customMount: null,
      generation: 0,
      latencyMs: null,
      model: null,
      lastText: '',
      lastWordCount: 0,
      history: [],
      recent: new Map(),
      timer: null,
      inFlight: null,
    }
    sessions.set(sessionId, entry)
    while (sessions.size > MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value
      cancelWork(sessions.get(oldestKey))
      sessions.delete(oldestKey)
    }
    return entry
  }

  function activeCardFor(entry) {
    if (!entry?.cards?.length) return null
    if (entry.selectedId) {
      const picked = entry.cards.find(c => c.id === entry.selectedId)
      if (picked) return picked
    }
    return entry.cards[0] ?? null
  }

  function allMountsFor(entry) {
    if (!entry) return []
    const card = activeCardFor(entry)
    const base = card?.mounts?.length ? card.mounts : entry.mounts
    const list = [...base]
    if (entry.customMount) list.push(entry.customMount)
    return list
  }

  function activeMountFor(entry) {
    const list = allMountsFor(entry)
    if (!list.length) return null
    const selectedCard = entry.selectedId ? entry.cards.find(c => c.id === entry.selectedId) : null
    const preferredId = entry.selectedMountId ?? selectedCard?.selectedMountId ?? selectedCard?.mount?.id ?? null
    if (preferredId) {
      const found = list.find(item => item.id === preferredId)
      if (found) return found
    }
    return list.find(item => item.recommended) ?? list[0]
  }

  function cancelWork(entry) {
    if (!entry) return
    clearTimeout(entry.timer)
    entry.timer = null
    entry.inFlight?.abort()
    entry.inFlight = null
  }

  function serializeMount(mount) {
    return {
      id: mount.id,
      label: mount.label,
      ...(mount.note ? { note: mount.note } : {}),
      ...(mount.surfaceId ? { surfaceId: mount.surfaceId, mesh: mount.mesh, faceId: mount.faceId } : {}),
      regionId: mount.regionId,
      regionName: mount.regionName,
      relation: mount.relation,
      anchorPattern: mount.anchorPattern ?? 'center',
      anchorPointsMm: mount.anchorPointsMm ?? [mount.anchorMm],
      recommended: Boolean(mount.recommended),
      isCustom: Boolean(mount.isCustom),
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
      mirrorX: Boolean(mount.mirrorX),
      mirrorAxisX: mount.mirrorAxisX,
      clearMoving: mount.clearMoving ?? [],
    }
  }

  function browserSnapshot(entry) {
    if (!entry || (!entry.open && !entry.streaming)) return null
    const mounts = allMountsFor(entry)
    const active = activeMountFor(entry)
    return {
      open: entry.open,
      streaming: entry.streaming,
      source: entry.source ?? 'live',
      topic: entry.topic,
      generation: entry.generation,
      selectedId: entry.selectedId,
      selectedMountId: active?.id ?? null,
      mounts: mounts.map(serializeMount),
      canGoBack: entry.history.length > 0,
      recentCount: entry.recent.size,
      latencyMs: entry.latencyMs,
      model: entry.model,
      cards: entry.cards.map(({ index, id, label, note, kind, family, jointsRecipe, spec, ops, mount, mounts: cardMounts }) => ({
        index,
        id,
        label,
        ...(note ? { note } : {}),
        kind,
        family,
        ...(jointsRecipe ? { jointsRecipe } : {}),
        ...(ops?.space === 'mount_mm' || ops?.space === 'model_mm' ? { space: ops.space } : {}),
        ...(mount?.id ? { mountId: mount.id } : {}),
        ...(mount?.surfaceId ? { primarySurfaceId: mount.surfaceId } : {}),
        ...(cardMounts?.length ? { mounts: cardMounts.map(serializeMount) } : {}),
        spec,
      })),
    }
  }

  function candidateRoutes() {
    const routes = [{ provider: config.provider, model: config.model }]
    if (config.fallbackProvider && config.fallbackModel
      && (config.fallbackProvider !== config.provider || config.fallbackModel !== config.model)) {
      routes.push({ provider: config.fallbackProvider, model: config.fallbackModel })
    }
    return routes
  }

  async function runStream(sessionId, payload, { forceShow = false, regionSummaries = null, preserveMounts = false } = {}) {
    const llm = resolveLlm()
    if (closed || !config.enabled || !llm) return
    const entry = stateFor(sessionId)
    cancelWork(entry)
    const controller = new AbortController()
    entry.inFlight = controller
    const timeout = setTimeout(() => controller.abort(new Error('shape_ribbon_timeout')), config.timeoutMs)
    timeout.unref?.()
    const startedAt = performance.now()
    let firstLineMs = null
    let firstCardMs = null

    const routes = candidateRoutes()
    const messages = [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(payload) }] }]

    try {
      for (let r = 0; r < routes.length; r++) {
        const route = routes[r]
        const hasMore = r + 1 < routes.length
        if (controller.signal.aborted) return
        try {
          const prepared = await llm.prepareCall(
            { provider: route.provider, model: route.model, maxTokens: config.maxOutputTokens },
            controller.signal,
            (controls, modelInfo) => {
              const effort = modelInfo?.reasoning?.efforts?.[0]?.id
              return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
            },
          )
          const request = {
            ...prepared.config,
            purpose: 'rumi-shape-ribbon',
            system: RIBBON_SYSTEM_PROMPT,
            messages,
            sessionId,
            signal: controller.signal,
          }

          let buffer = ''
          let headerSeen = false
          let shouldShow = forceShow
          let pendingTopic = payload.topicHint || 'Shape options'
          let committed = false
          let generation = entry.generation
          const previousSnapshot = entry.open && entry.cards.length > 0
            ? {
              source: entry.source ?? 'live',
              topic: entry.topic,
              cards: entry.cards,
              selectedId: entry.selectedId,
              mounts: entry.mounts,
              selectedMountId: entry.selectedMountId,
              customMount: entry.customMount,
            }
            : null
          const collected = []
          const collectedMounts = []
          const seenMountKeys = new Set()

          const commitFirstCard = () => {
            if (committed) return
            committed = true
            if (previousSnapshot) {
              entry.history.push(previousSnapshot)
              while (entry.history.length > MAX_HISTORY) entry.history.shift()
            }
            generation = ++entry.generation
            entry.open = true
            entry.streaming = true
            entry.source = 'live'
            entry.topic = pendingTopic
            entry.selectedId = null
            if (!preserveMounts) {
              entry.mounts = []
              entry.selectedMountId = null
              entry.customMount = null
            }
            entry.model = route.model
          }

          const handleLine = line => {
            const parsed = tryParseJsonLine(line)
            if (!parsed) return
            if (!headerSeen && typeof parsed.show === 'boolean') {
              headerSeen = true
              firstLineMs = Math.round(performance.now() - startedAt)
              shouldShow = forceShow || parsed.show === true
              if (!shouldShow) {
                if (entry.open && entry.selectedId === null) {
                  entry.open = false
                  entry.streaming = false
                  entry.cards = []
                  entry.mounts = []
                  entry.selectedMountId = null
                  entry.customMount = null
                  onChange(sessionId)
                }
                controller.abort(new Error('ribbon_not_shown'))
                return
              }
              pendingTopic = typeof parsed.topic === 'string' && parsed.topic.trim()
                ? parsed.topic.trim().slice(0, 60)
                : (payload.topicHint || 'Shape options')
              // Wait until at least one valid 3D card arrives before opening the ribbon so empty
              // skeleton placeholders never flash while typing non-shape or hedged drafts.
              return
            }
            if (parsed.mount === true || ((typeof parsed.surfaceId === 'string' || typeof parsed.regionId === 'string') && typeof parsed.relation === 'string' && !parsed.preset && !parsed.op)) {
              if (!shouldShow || preserveMounts || collectedMounts.length >= MAX_MOUNTS || !regionSummaries) return
              const mount = normalizeMountCandidate(parsed, collectedMounts.length + 1, regionSummaries)
              if (!mount) return
              const dedupeKey = mount.surfaceId ? `surface:${mount.surfaceId}` : `${mount.regionId}:${mount.relation}`
              if (seenMountKeys.has(dedupeKey)) return
              seenMountKeys.add(dedupeKey)
              collectedMounts.push(mount)
              if (committed && entry.generation === generation) {
                entry.mounts = [...collectedMounts]
                const recommended = entry.mounts.find(item => item.recommended) ?? entry.mounts[0]
                if (!entry.selectedMountId || !entry.mounts.some(item => item.id === entry.selectedMountId)) {
                  entry.selectedMountId = recommended?.id ?? null
                }
                onChange(sessionId)
              }
              return
            }
            if (!headerSeen && !forceShow) {
              // Model skipped header and jumped straight to a card object.
              const maybeCard = normalizeRibbonCard(parsed, 1)
              if (maybeCard) {
                headerSeen = true
                shouldShow = true
                firstLineMs = Math.round(performance.now() - startedAt)
                pendingTopic = payload.topicHint || 'Shape options'
              } else {
                return
              }
            }
            if (!shouldShow || collected.length >= config.maxCards) return
            const card = normalizeRibbonCard(parsed, collected.length + 1)
            if (!card) return
            const ops = expandPieceSpec(card.spec)
            if (!ops) return
            card.ops = ops
            if (parsed.mount && typeof parsed.mount === 'object' && regionSummaries) {
              const resolved = normalizeCardMounts(parsed.mount, card.index, regionSummaries)
              if (resolved) {
                card.mount = resolved.primary
                card.mounts = resolved.mounts
                card.selectedMountId = resolved.primary.id
              }
            }
            if (firstCardMs === null) firstCardMs = Math.round(performance.now() - startedAt)
            commitFirstCard()
            collected.push(card)
            rememberCard(entry, card)
            if (entry.generation === generation) {
              entry.cards = [...collected]
              if (!preserveMounts && collectedMounts.length > 0) {
                entry.mounts = [...collectedMounts]
                const recommended = entry.mounts.find(item => item.recommended) ?? entry.mounts[0]
                if (!entry.selectedMountId) entry.selectedMountId = recommended?.id ?? null
              } else if (!preserveMounts && !entry.selectedMountId && card.mount) {
                entry.selectedMountId = card.mount.id
              }
              entry.latencyMs = Math.round(performance.now() - startedAt)
              onChange(sessionId)
            }
          }

          for await (const chunk of prepared.stream(request)) {
            if (controller.signal.aborted) break
            if (chunk.type !== 'text-delta' || typeof chunk.text !== 'string') continue
            buffer += chunk.text
            let nl = buffer.indexOf('\n')
            while (nl !== -1) {
              handleLine(buffer.slice(0, nl))
              buffer = buffer.slice(nl + 1)
              if (controller.signal.aborted) break
              nl = buffer.indexOf('\n')
            }
          }
          if (!controller.signal.aborted && buffer.trim()) handleLine(buffer)

          const totalMs = Math.round(performance.now() - startedAt)
          if (entry.inFlight === controller) entry.inFlight = null
          if (shouldShow && committed && entry.generation === generation) {
            const anyCardHasMounts = entry.cards.some(c => c.mounts?.length > 0)
            const anyCardMissingMounts = entry.cards.some(c => !c.mounts?.length)
            if (!preserveMounts && entry.mounts.length === 0 && (!anyCardHasMounts || anyCardMissingMounts) && regionSummaries?.regions?.length) {
              const fallbackMounts = buildFallbackMounts(payload.utterance ?? payload.topicHint ?? '', regionSummaries)
              if (fallbackMounts.length) {
                entry.mounts = fallbackMounts
                if (!entry.selectedMountId && !anyCardHasMounts) entry.selectedMountId = fallbackMounts[0].id
              }
            }
            entry.streaming = false
            entry.latencyMs = totalMs
            if (entry.cards.length === 0) entry.open = false
            onChange(sessionId)
            if (entry.open && entry.cards.length > 0) onSettled(sessionId, browserSnapshot(entry))
          }
          const resolvedMountCount = allMountsFor(entry).length
          diagnostics?.record(sessionId, 'ribbon.completed', {
            provider: route.provider, model: route.model, show: shouldShow,
            cardCount: collected.length, mountCount: resolvedMountCount, firstLineMs, firstCardMs, totalMs,
          })
          return
        } catch (error) {
          if (controller.signal.aborted) {
            const reason = controller.signal.reason?.message
            if (reason === 'ribbon_not_shown' || reason === 'ribbon_kept') {
              diagnostics?.record(sessionId, reason === 'ribbon_kept' ? 'ribbon.kept' : 'ribbon.skipped', {
                provider: route.provider, model: route.model, firstLineMs,
                totalMs: Math.round(performance.now() - startedAt),
              })
            }
            return
          }
          if (!hasMore || !isFallbackError(error)) {
            diagnostics?.record(sessionId, 'ribbon.failed', {
              provider: route.provider, model: route.model, error: String(error?.message ?? error).slice(0, 240),
            })
            if (entry.inFlight === controller && entry.streaming) {
              entry.streaming = false
              if (entry.cards.length === 0) entry.open = false
              onChange(sessionId)
            }
            return
          }
        }
      }
    } finally {
      clearTimeout(timeout)
      if (entry.inFlight === controller) entry.inFlight = null
    }
  }

  function scheduleAnalysis(sessionId, text, { source = 'voice', context = {} } = {}) {
    if (closed || !config.enabled) return
    const trimmed = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
    const words = wordCount(trimmed)
    const entry = stateFor(sessionId)
    if (words < 3 || trimmed === entry.lastText) return
    // Lock live auto-regeneration while a card is explicitly selected or the main agent presented options.
    if (entry.open && (entry.selectedId !== null || entry.source === 'agent')) return

    const compactSpatial = compactRegionsForPrompt(context.regionSummaries ?? null)
    const buildPayload = () => ({
      mode: 'live',
      source,
      maxCards: config.maxCards,
      utterance: trimmed.slice(-800),
      ...(context.modelName ? { modelName: context.modelName } : {}),
      ...(context.dimensionsMm ? { dimensionsMm: context.dimensionsMm } : {}),
      ...(compactSpatial ? {
        boundsMm: compactSpatial.boundsMm,
        ...(compactSpatial.frontAxis ? { frontAxis: compactSpatial.frontAxis } : {}),
        ...(compactSpatial.surfaces?.length ? { surfaces: compactSpatial.surfaces } : {}),
        regions: compactSpatial.regions,
      } : context.regionNames?.length ? { regionNames: context.regionNames } : {}),
      ...(entry.open && entry.cards.length ? {
        visibleCards: entry.cards.map(c => ({ index: c.index, label: c.label, spec: c.spec })),
        ...(entry.selectedId ? { selectedCard: entry.cards.find(c => c.id === entry.selectedId)?.spec ?? null } : {}),
      } : {}),
    })

    const wordDelta = Math.abs(words - entry.lastWordCount)
    clearTimeout(entry.timer)
    entry.timer = null

    if (wordDelta >= config.wordStride && !entry.inFlight) {
      entry.lastText = trimmed
      entry.lastWordCount = words
      void runStream(sessionId, buildPayload(), { regionSummaries: context.regionSummaries ?? null })
      return
    }
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (closed) return
      entry.lastText = trimmed
      entry.lastWordCount = words
      void runStream(sessionId, buildPayload(), { regionSummaries: context.regionSummaries ?? null })
    }, config.debounceMs)
    entry.timer.unref?.()
  }

  return {
    /** Feed streaming Live Voice speech deltas or typed composer drafts. */
    ingestText: scheduleAnalysis,
    /** Select or toggle a card in the ribbon; selecting locks the ribbon against live replacement. */
    select(sessionId, cardId) {
      const entry = sessions.get(sessionId)
      if (!entry || !entry.open) return null
      const card = cardId === null ? null : entry.cards.find(c => c.id === cardId)
      if (cardId !== null && !card) return null
      const nextId = entry.selectedId === cardId ? null : cardId
      const switchedCard = nextId !== entry.selectedId
      entry.selectedId = nextId
      if (entry.selectedId !== null) {
        cancelWork(entry)
        entry.streaming = false
        if (switchedCard) {
          entry.customMount = null
          if (card?.mounts?.length) {
            entry.selectedMountId = card.selectedMountId ?? card.mount?.id ?? card.mounts[0].id
          }
        }
      }
      const snap = browserSnapshot(entry)
      onChange(sessionId)
      const picked = entry.cards.find(c => c.id === entry.selectedId) ?? null
      onSelect(sessionId, picked, snap, activeMountFor(entry))
      return snap
    },
    /** Lock one of the suggested placement mounts or a custom clicked surface mount. */
    selectMount(sessionId, mountId) {
      const entry = sessions.get(sessionId)
      if (!entry || !entry.open) return null
      const mounts = allMountsFor(entry)
      const picked = mounts.find(item => item.id === mountId)
      if (!picked) return null
      entry.selectedMountId = picked.id
      const selectedCard = entry.selectedId ? entry.cards.find(c => c.id === entry.selectedId) : null
      if (selectedCard) selectedCard.selectedMountId = picked.id
      const snap = browserSnapshot(entry)
      onChange(sessionId)
      onMount(sessionId, picked, snap)
      return snap
    },
    /** Drop and lock a custom placement mount orb directly on a clicked 3D model surface. */
    setCustomMount(sessionId, rawCustom, context = {}) {
      const entry = sessions.get(sessionId)
      if (!entry || !entry.open) return null
      const custom = createCustomSurfaceMount(rawCustom, context.regionSummaries ?? null)
      if (!custom) return null
      entry.customMount = custom
      entry.selectedMountId = custom.id
      const selectedCard = entry.selectedId ? entry.cards.find(c => c.id === entry.selectedId) : null
      if (selectedCard) selectedCard.selectedMountId = custom.id
      const snap = browserSnapshot(entry)
      onChange(sessionId)
      onMount(sessionId, custom, snap)
      return snap
    },
    /** Present 1–6 curated 3D options directly from the main agent into the vertical shape ribbon. */
    present(sessionId, { topic = 'Shape options', cards: rawCards = [] } = {}, context = {}) {
      if (closed) return { ok: false, error: 'Shape ribbon is closed.' }
      if (!Array.isArray(rawCards) || rawCards.length === 0 || rawCards.length > 6) {
        return { ok: false, error: 'Provide between 1 and 6 shape option cards.' }
      }
      const regionSummaries = context.regionSummaries ?? null
      const normalizedCards = []
      for (let i = 0; i < rawCards.length; i++) {
        const raw = rawCards[i]
        const card = normalizeRibbonCard(raw, i + 1)
        if (!card) {
          const name = typeof raw?.label === 'string' && raw.label.trim() ? `"${raw.label.trim()}"` : `#${i + 1}`
          return { ok: false, error: `Option ${name} has an invalid preset or custom CAD op tree.` }
        }
        const ops = expandPieceSpec(card.spec)
        if (!ops) {
          return { ok: false, error: `Option #${i + 1} ("${card.label}") could not expand into valid geometry.` }
        }
        card.ops = ops
        if (raw.mount && typeof raw.mount === 'object' && regionSummaries) {
          const resolved = normalizeCardMounts(raw.mount, card.index, regionSummaries)
          if (resolved) {
            card.mount = resolved.primary
            card.mounts = resolved.mounts
            card.selectedMountId = resolved.primary.id
          }
        }
        normalizedCards.push(card)
      }
      const entry = stateFor(sessionId)
      cancelWork(entry)
      if (entry.open && entry.cards.length > 0) {
        entry.history.push({
          source: entry.source ?? 'live',
          topic: entry.topic,
          cards: entry.cards,
          selectedId: entry.selectedId,
          mounts: entry.mounts,
          selectedMountId: entry.selectedMountId,
          customMount: entry.customMount,
        })
        while (entry.history.length > MAX_HISTORY) entry.history.shift()
      }
      entry.generation++
      entry.open = true
      entry.streaming = false
      entry.source = 'agent'
      entry.topic = typeof topic === 'string' && topic.trim() ? topic.trim().slice(0, 60) : 'Shape options'
      entry.cards = normalizedCards
      entry.selectedId = null
      entry.mounts = []
      entry.customMount = null
      entry.selectedMountId = normalizedCards[0]?.mount?.id ?? null
      entry.latencyMs = 0
      entry.model = 'agent'
      for (const card of normalizedCards) rememberCard(entry, card)
      const snapshot = browserSnapshot(entry)
      onChange(sessionId)
      onSettled(sessionId, snapshot)
      diagnostics?.record(sessionId, 'ribbon.agent_presented', {
        topic: entry.topic, cardCount: normalizedCards.length, mountCount: allMountsFor(entry).length,
      })
      return { ok: true, snapshot }
    },
    /** Restore the previous card set from the ribbon's short session history stack. */
    back(sessionId) {
      const entry = sessions.get(sessionId)
      if (!entry || entry.history.length === 0) return null
      cancelWork(entry)
      const previous = entry.history.pop()
      entry.generation++
      entry.open = true
      entry.streaming = false
      entry.source = previous.source ?? 'live'
      entry.topic = previous.topic
      entry.cards = previous.cards
      entry.mounts = previous.mounts ?? []
      entry.selectedMountId = previous.selectedMountId ?? null
      entry.customMount = previous.customMount ?? null
      entry.selectedId = null
      onChange(sessionId)
      return browserSnapshot(entry)
    },
    /** Look up one of the last 50 generated pieces for this session by name. */
    lookupRecent(sessionId, name) {
      const entry = sessions.get(sessionId)
      const key = normalizeNameKey(name)
      if (!entry || !key) return null
      return entry.recent.get(key) ?? null
    },
    /** Stream focused parametric variations around a selected ribbon card ("More like this"). */
    vary(sessionId, cardId, context = {}) {
      if (closed || !config.enabled) return false
      const entry = sessions.get(sessionId)
      const card = entry?.cards.find(c => c.id === cardId)
      if (!card) return false
      const currentMount = activeMountFor(entry)
      const hasExistingMounts = entry.mounts.length > 0 || Boolean(entry.customMount) || Boolean(card.mounts?.length)
      const compactSpatial = compactRegionsForPrompt(context.regionSummaries ?? null)
      const payload = {
        mode: 'vary',
        maxCards: config.maxCards,
        topicHint: `Like ${card.label}`,
        instruction: `Generate ${config.maxCards} distinct geometric variations around this chosen piece (varying proportions, edgeStyle, fill, curvature, orientation, or details).`,
        selectedCard: {
          label: card.label,
          kind: card.kind,
          ...(currentMount ? { mount: formatConfirmedPlacement(currentMount) } : {}),
          spec: card.spec,
        },
        ...(context.modelName ? { modelName: context.modelName } : {}),
        ...(compactSpatial ? {
          boundsMm: compactSpatial.boundsMm,
          ...(compactSpatial.frontAxis ? { frontAxis: compactSpatial.frontAxis } : {}),
          ...(compactSpatial.surfaces?.length ? { surfaces: compactSpatial.surfaces } : {}),
          regions: compactSpatial.regions,
        } : {}),
      }
      void runStream(sessionId, payload, {
        forceShow: true,
        regionSummaries: context.regionSummaries ?? null,
        preserveMounts: hasExistingMounts,
      })
      return true
    },
    /** Close and clear the active ribbon for a session (preserves the 50-piece recent cache). */
    dismiss(sessionId) {
      const entry = sessions.get(sessionId)
      if (!entry) return false
      cancelWork(entry)
      const wasOpen = entry.open || entry.streaming || entry.cards.length > 0
      entry.open = false
      entry.streaming = false
      entry.source = 'live'
      entry.topic = ''
      entry.cards = []
      entry.selectedId = null
      entry.mounts = []
      entry.selectedMountId = null
      entry.customMount = null
      entry.history = []
      entry.lastText = ''
      entry.lastWordCount = 0
      if (wasOpen) onChange(sessionId)
      return true
    },
    /** Read browser-facing ribbon state for `/api/print-studio/viewer/state`. */
    read(sessionId) {
      return browserSnapshot(sessions.get(sessionId))
    },
    /** Compact lightweight ribbon status for always-injected `meshState.shapeRibbon` context (no `ops` trees). */
    contextSummary(sessionId, queryText = '') {
      const entry = sessions.get(sessionId)
      if (!entry) return null
      const isOpen = entry.open && entry.cards.length > 0
      const visibleKeys = new Set(isOpen ? entry.cards.map(c => normalizeNameKey(c.label)) : [])
      const matchedRecentNames = matchRecentCards(entry, queryText, visibleKeys).map(c => c.label)
      if (!isOpen && matchedRecentNames.length === 0) return null
      const selected = isOpen ? (entry.cards.find(c => c.id === entry.selectedId) ?? null) : null
      const activeMount = isOpen ? activeMountFor(entry) : null
      const recentNames = [...entry.recent.values()].reverse().map(c => c.label).slice(0, 12)
      return {
        open: isOpen,
        ...(isOpen ? {
          source: entry.source ?? 'live',
          topic: entry.topic,
          selectedCard: selected ? {
            index: selected.index,
            id: selected.id,
            label: selected.label,
            ...(selected.note ? { note: selected.note } : {}),
            space: selected.ops?.space ?? 'unit',
            ...(selected.jointsRecipe ? { jointsRecipe: selected.jointsRecipe } : {}),
          } : null,
          ...(activeMount ? {
            selectedPlacement: {
              id: activeMount.id,
              label: activeMount.label,
              ...(activeMount.surfaceId ? { surfaceId: activeMount.surfaceId } : {}),
              relation: activeMount.relation,
              anchorPattern: activeMount.anchorPattern ?? 'center',
            },
          } : {}),
          cards: entry.cards.map(c => ({
            index: c.index,
            id: c.id,
            label: c.label,
            ...(c.note ? { note: c.note } : {}),
            space: c.ops?.space ?? 'unit',
            ...(c.mount ? { mountLabel: c.mount.label, ...(c.mount.surfaceId ? { surfaceId: c.mount.surfaceId } : {}) } : {}),
          })),
        } : {}),
        ...(matchedRecentNames.length ? { matchedRecentNames } : {}),
        ...(recentNames.length ? { recentNames } : {}),
      }
    },
    /** Read full agent-facing ribbon state (canonical `ops`, locked placement, and cached pieces) for tool readout. */
    agentSummary(sessionId, queryOrOpts = '') {
      const entry = sessions.get(sessionId)
      if (!entry) return null
      const opts = typeof queryOrOpts === 'string' ? { queryText: queryOrOpts } : (queryOrOpts ?? {})
      const queryText = typeof opts.queryText === 'string' ? opts.queryText : ''
      const cardIndex = Number.isInteger(opts.cardIndex) ? opts.cardIndex : null
      const recentName = typeof opts.recentName === 'string' ? opts.recentName.trim() : ''

      const isOpen = entry.open && entry.cards.length > 0
      const visibleKeys = new Set(isOpen ? entry.cards.map(c => normalizeNameKey(c.label)) : [])
      let matchedRecentCards = matchRecentCards(entry, recentName || queryText, visibleKeys)
      if (recentName && matchedRecentCards.length === 0) {
        const direct = entry.recent.get(normalizeNameKey(recentName))
        if (direct) matchedRecentCards = [direct]
      }
      if (!isOpen && matchedRecentCards.length === 0) return null
      const selected = isOpen ? (entry.cards.find(c => c.id === entry.selectedId) ?? null) : null
      const activeMount = isOpen ? activeMountFor(entry) : null
      const candidateMounts = isOpen ? allMountsFor(entry).map(formatConfirmedPlacement).filter(Boolean) : []
      const recentNames = [...entry.recent.values()].reverse().map(c => c.label)
      const formatCard = c => ({
        index: c.index,
        id: c.id,
        label: c.label,
        ...(c.note ? { note: c.note } : {}),
        kind: c.kind,
        ...(c.jointsRecipe ? { jointsRecipe: c.jointsRecipe } : {}),
        ...(c.mount ? { placement: formatConfirmedPlacement(c.mount) } : {}),
        spec: c.spec,
        ops: c.ops,
      })
      const visibleCards = isOpen
        ? (cardIndex !== null ? entry.cards.filter(c => c.index === cardIndex) : entry.cards).map(formatCard)
        : []
      return {
        ...(isOpen ? {
          open: true,
          source: entry.source ?? 'live',
          topic: entry.topic,
          selectedCard: selected ? formatCard(selected) : null,
          ...(activeMount ? { selectedPlacement: formatConfirmedPlacement(activeMount) } : {}),
          ...(candidateMounts.length ? { candidateMounts } : {}),
          visibleCards,
        } : { open: false }),
        ...(matchedRecentCards.length ? { matchedRecentCards } : {}),
        ...(recentNames.length ? { recentNames } : {}),
      }
    },
    /** Dispose all timers and abort every in-flight model call. */
    dispose() {
      closed = true
      for (const entry of sessions.values()) cancelWork(entry)
      sessions.clear()
    },
  }
}
