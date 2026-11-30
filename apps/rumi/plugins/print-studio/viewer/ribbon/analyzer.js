/**
 * Parallel live-transcript and draft analyzer that streams dynamic 3D CAD shape ribbon
 * options using the fastest configured model route (defaulting to gpt-6.2-sol ultrafast).
 */
import { CATALOG_PROMPT_SUMMARY, expandPieceSpec, normalizeRibbonCard } from './catalog.js'

const MAX_SESSIONS = 8
const MAX_RECENT_CARDS = 50
const MAX_HISTORY = 5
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
  'Read the current spoken/typed fragment and optional model context, and decide whether showing 4–5 concrete 3D piece cards right now will help the child visually pick or disambiguate the part they are describing.',
  '',
  'Output STRICT NDJSON only — one JSON object per line, no markdown fences, no commentary.',
  'Line 1 MUST be either:',
  '  {"show":false}',
  'or:',
  '  {"show":true,"topic":"2-4 word topic"}',
  'Use {"show":false} ONLY for greetings, pure color/painting requests, undo/delete, print checks, or fragments with no shape/part intent.',
  '',
  'When show is true, emit 4–5 lines (never more than maxCards), each describing one 3D piece:',
  'Catalog pick (preferred when a piece fits — fastest & cleanest):',
  '  {"label":"Short Name","note":"brief cue","preset":"<catalog_id>","params":{...}}',
  'Custom CAD shape (when the child describes a form outside the catalog):',
  '  {"label":"Short Name","note":"brief cue","op":"revolve|sweep|loft|extrude|compose",...}',
  '',
  'Visual disambiguation rule: when speech is geometrically ambiguous, make the 4–5 cards deliberately span the key interpretations:',
  '- flat along a wall (mountPlane:"flat") vs sticking out perpendicular (mountPlane:"outward")',
  '- solid vs hollow/open loop (fill:"solid"|"hollow")',
  '- round vs chamfered/"Minecraft-ish" vs blocky (edgeStyle:"round"|"chamfered"|"blocky")',
  '- orientation & opening direction (invert:true|false, hingeEdge:"top"|"side"|"bottom", flush vs external hinge)',
  '',
  'If visibleCards or selectedCard are present and the user refines them ("like #2, wider", "more blocky", or a vary request), generate 4–5 focused variations around that piece.',
  '',
  'Custom op fields (unit preview space roughly [-1, 1], Z up):',
  '- revolve: profile:[[r,z],...], arcDeg?(20..360)',
  '- sweep: path:[[x,y,z],...], rStart, rEnd?, section?("circle"|"oval"|"rect"|"oct"|"hex"), smooth?, hollow?, mountWall?("flat"|"outward")',
  '- loft: sections:[{z,shape:"circle"|"oval"|"rect"|"rounded_rect"|"chamfer_rect"|"airfoil"|"poly",rx,ry,x?,y?,rotDeg?},...]',
  '- extrude: points:[[x,y],...], depth, bevel?, axis?("z"|"y"|"x"), mountWall?("flat"|"outward")',
  '- compose: children:[...], pos?, rot?, repeat?:{count,axis}, mirror?("x"|"y"|"z"), role?("cutout")',
  '',
  'Catalog IDs (universal modifiers: edgeStyle:"round"|"chamfered"|"blocky", fill:"solid"|"hollow", mountPlane:"flat"|"outward"):',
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
  entry.recent.delete(key)
  entry.recent.set(key, {
    label: card.label,
    ...(card.note ? { note: card.note } : {}),
    kind: card.kind,
    family: card.family,
    ...(card.jointsRecipe ? { jointsRecipe: card.jointsRecipe } : {}),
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
      topic: '',
      cards: [],
      selectedId: null,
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

  function cancelWork(entry) {
    if (!entry) return
    clearTimeout(entry.timer)
    entry.timer = null
    entry.inFlight?.abort()
    entry.inFlight = null
  }

  function browserSnapshot(entry) {
    if (!entry || (!entry.open && !entry.streaming)) return null
    return {
      open: entry.open,
      streaming: entry.streaming,
      topic: entry.topic,
      generation: entry.generation,
      selectedId: entry.selectedId,
      canGoBack: entry.history.length > 0,
      recentCount: entry.recent.size,
      latencyMs: entry.latencyMs,
      model: entry.model,
      cards: entry.cards.map(({ index, id, label, note, kind, family, jointsRecipe, spec }) => ({
        index, id, label, ...(note ? { note } : {}), kind, family, ...(jointsRecipe ? { jointsRecipe } : {}), spec,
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

  async function runStream(sessionId, payload, { forceShow = false } = {}) {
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
            ? { topic: entry.topic, cards: entry.cards, selectedId: entry.selectedId }
            : null
          const collected = []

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
            entry.topic = pendingTopic
            entry.selectedId = null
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
                controller.abort(new Error('ribbon_not_shown'))
                return
              }
              pendingTopic = typeof parsed.topic === 'string' && parsed.topic.trim()
                ? parsed.topic.trim().slice(0, 60)
                : (payload.topicHint || 'Shape options')
              // Only open skeleton placeholders immediately when no cards are currently on screen;
              // keep existing cards visible until at least one valid replacement card arrives.
              if (!previousSnapshot) {
                generation = ++entry.generation
                committed = true
                entry.open = true
                entry.streaming = true
                entry.topic = pendingTopic
                entry.cards = []
                entry.selectedId = null
                entry.model = route.model
                entry.latencyMs = firstLineMs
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
            if (firstCardMs === null) firstCardMs = Math.round(performance.now() - startedAt)
            commitFirstCard()
            collected.push(card)
            rememberCard(entry, card)
            if (entry.generation === generation) {
              entry.cards = [...collected]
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
            entry.streaming = false
            entry.latencyMs = totalMs
            if (entry.cards.length === 0) entry.open = false
            onChange(sessionId)
            if (entry.open && entry.cards.length > 0) onSettled(sessionId, browserSnapshot(entry))
          }
          diagnostics?.record(sessionId, 'ribbon.completed', {
            provider: route.provider, model: route.model, show: shouldShow,
            cardCount: collected.length, firstLineMs, firstCardMs, totalMs,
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
    // Lock live auto-regeneration while a card is explicitly selected.
    if (entry.open && entry.selectedId !== null) return

    const buildPayload = () => ({
      mode: 'live',
      source,
      maxCards: config.maxCards,
      utterance: trimmed.slice(-800),
      ...(context.modelName ? { modelName: context.modelName } : {}),
      ...(context.dimensionsMm ? { dimensionsMm: context.dimensionsMm } : {}),
      ...(context.regionNames?.length ? { regionNames: context.regionNames.slice(0, 16) } : {}),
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
      void runStream(sessionId, buildPayload())
      return
    }
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (closed) return
      entry.lastText = trimmed
      entry.lastWordCount = words
      void runStream(sessionId, buildPayload())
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
      entry.selectedId = entry.selectedId === cardId ? null : cardId
      if (entry.selectedId !== null) {
        cancelWork(entry)
        entry.streaming = false
      }
      const snap = browserSnapshot(entry)
      onChange(sessionId)
      const picked = entry.cards.find(c => c.id === entry.selectedId) ?? null
      onSelect(sessionId, picked, snap)
      return snap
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
      entry.topic = previous.topic
      entry.cards = previous.cards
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
      const payload = {
        mode: 'vary',
        maxCards: config.maxCards,
        topicHint: `Like ${card.label}`,
        instruction: `Generate ${config.maxCards} distinct geometric variations around this chosen piece (varying proportions, edgeStyle, fill, curvature, orientation, or details).`,
        selectedCard: { label: card.label, kind: card.kind, spec: card.spec },
        ...(context.modelName ? { modelName: context.modelName } : {}),
      }
      void runStream(sessionId, payload, { forceShow: true })
      return true
    },
    /** Close and clear the active ribbon for a session. */
    dismiss(sessionId) {
      const entry = sessions.get(sessionId)
      if (!entry) return false
      cancelWork(entry)
      const wasOpen = entry.open || entry.streaming || entry.cards.length > 0
      entry.open = false
      entry.streaming = false
      entry.topic = ''
      entry.cards = []
      entry.selectedId = null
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
    /** Read full agent-facing ribbon state (including canonical `ops` for visible and name-matched cached pieces). */
    agentSummary(sessionId, queryText = '') {
      const entry = sessions.get(sessionId)
      if (!entry) return null
      const isOpen = entry.open && entry.cards.length > 0
      const visibleKeys = new Set(isOpen ? entry.cards.map(c => normalizeNameKey(c.label)) : [])
      const matchedRecentCards = matchRecentCards(entry, queryText, visibleKeys)
      if (!isOpen && matchedRecentCards.length === 0) return null
      const selected = isOpen ? (entry.cards.find(c => c.id === entry.selectedId) ?? null) : null
      const recentNames = [...entry.recent.values()].reverse().map(c => c.label)
      return {
        ...(isOpen ? {
          topic: entry.topic,
          selectedCard: selected ? {
            index: selected.index, label: selected.label, note: selected.note ?? null,
            kind: selected.kind, ...(selected.jointsRecipe ? { jointsRecipe: selected.jointsRecipe } : {}),
            spec: selected.spec, ops: selected.ops,
          } : null,
          visibleCards: entry.cards.map(c => ({
            index: c.index, label: c.label, ...(c.note ? { note: c.note } : {}),
            kind: c.kind, ...(c.jointsRecipe ? { jointsRecipe: c.jointsRecipe } : {}),
            spec: c.spec, ops: c.ops,
          })),
        } : {}),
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
