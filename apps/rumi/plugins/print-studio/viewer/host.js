/**
 * The mesh preview capability: wires session state, HTTP routes, agent tools,
 * system-prompt context injection, validation, print layout, and Live Voice capture.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { usdRequiresSeparatePrint } from './usd.js'
import { registerPrintLayout } from './print-layout/host.js'
import { createViewerDiagnostics } from './diagnostics.js'
import { createHighlightReceipts } from './receipts.js'
import { createLoadReceipts } from './load-receipts.js'
import { createViewerEvents } from './events.js'
import { createCursorRequests, saveCursorMesh } from './cursor.js'
import { createModelFocus } from './model-focus.js'
import { createActivityTracker } from './activity-classifier.js'
import { createValidation } from './validation.js'
import { registerValidationTools } from './validation-tools.js'
import { registerSurfaceAnalysis } from './surface-analysis-tool.js'
import { summarizeValidationState } from './validation-summary.js'
import { createViewerSessions, designIdentity, modelContextJson, sceneReport } from './host-state.js'
import { registerViewerRoutes } from './host-routes.js'
import { registerViewerTools } from './host-tools.js'
import { createShapeRibbon } from './ribbon/analyzer.js'

/**
 * Register the preview routes, prompt context, voice hook, and scene tools.
 * @param {object} ctx - Cordis host context with connection, tools, fs, and workingDirectory.
 * @param {Function} defineTool - DSH's schema-validating tool factory from the host entrypoint.
 * @param {string} diagnosticsDirectory - Private local journal directory.
 * @param {number} loadTimeoutMs - Maximum renderer acknowledgment wait, in milliseconds.
 * @param {object} [validationConfig] Resolved validator settings; omitted by isolated viewer fixtures.
 * @returns {void}
 */
export function applyViewer(ctx, defineTool, diagnosticsDirectory, loadTimeoutMs, validationConfig) {
  registerSurfaceAnalysis(ctx, defineTool)
  const diagnostics = createViewerDiagnostics(diagnosticsDirectory)
  const receipts = createHighlightReceipts()
  const loads = createLoadReceipts(loadTimeoutMs)
  const events = createViewerEvents()
  const cursors = createCursorRequests(sessionId => events.notify(sessionId))
  const loadJobs = new Set(), captureJobs = new Set()

  let store
  const focus = createModelFocus(ctx, { read: id => store.sessions.get(id), notify: id => events.notify(id) })
  const activity = createActivityTracker(ctx, { notify: id => events.notify(id) })
  const validation = validationConfig ? createValidation(ctx, validationConfig, {
    notify: id => events.notify(id),
    view: id => {
      const record = store.sessions.get(id), scene = record?.history.current(), design = record?.source?.state()
      return {
        selectedModel: record?.selectedModel,
        transform: design?.transform,
        sourceHash: design?.contentHash,
        analog: design?.analog,
        volume: scene?.volume ?? null,
        meshes: (scene?.objects ?? []).filter(object => object.visible).map(object => ({
          path: `stl:${object.id}`,
          bytes: new Uint8Array(record.datablocks.get(object.datablockId).bytes),
          transform: object.transform,
        })),
      }
    },
  }) : null
  if (validation) registerValidationTools(ctx, defineTool, validation, validationConfig)

  store = createViewerSessions({ ctx, loads, receipts, events, cursors, focus, validation })

  let liveVoiceBridge = null
  let llmService = null
  let sessionController = null
  ctx.inject(['llm'], scoped => {
    llmService = scoped.llm
    scoped.effect(() => () => { if (llmService === scoped.llm) llmService = null }, 'print viewer: shape ribbon llm')
  })
  ctx.inject(['sessionController'], scoped => {
    sessionController = scoped.sessionController
    scoped.effect(() => () => { if (sessionController === scoped.sessionController) sessionController = null }, 'print viewer: shape ribbon session controller')
  })
  const ribbonContext = sessionId => {
    const record = store.sessions.get(sessionId)
    const design = record?.source?.state()
    const dims = design?.report?.dimensions
    const regions = design?.regionMap?.regions?.map(region => region.name) ?? []
    const spatial = record?.regionSummaries
      && record.regionSummaries.url === design?.url
      && record.regionSummaries.regionMapKey === (design?.regionMap?.key ?? null)
      ? record.regionSummaries.summary
      : null
    return {
      modelName: record?.models?.find(model => model.path === record.selectedModel)?.name ?? null,
      dimensionsMm: dims ? { x: Math.round(dims.x), y: Math.round(dims.y), z: Math.round(dims.z) } : null,
      regionNames: regions,
      ...(spatial ? { regionSummaries: spatial } : {}),
    }
  }
  const ribbon = validationConfig?.shapeRibbon?.enabled
    ? createShapeRibbon({
      getLlm: () => llmService,
      config: validationConfig.shapeRibbon,
      diagnostics,
      onChange: sessionId => events.notify(sessionId),
      onSettled: (sessionId, snapshot) => {
        if (!snapshot?.cards?.length) return
        const list = snapshot.cards.map(card => `(${card.index}) ${card.label}`).join(', ')
        const mountNote = snapshot.mounts?.length
          ? ` On-model placement mounts are ready (${snapshot.mounts.map(m => m.label).join(', ')}).`
          : ''
        liveVoiceBridge?.sendThinking(
          sessionId,
          `A vertical 3D shape ribbon is now visible on the right side of the viewer for "${snapshot.topic}" with numbered options: ${list}.${mountNote} Wait briefly if the child is choosing; if they pick a number or tap a card, delegate their choice.`,
        )
      },
      onSelect: (sessionId, picked, _snap, activeMount) => {
        if (!picked) return
        const where = activeMount ? ` at mount "${activeMount.label}"` : ''
        liveVoiceBridge?.sendThinking(
          sessionId,
          `The child selected shape ribbon option #${picked.index}: ${picked.label}${where}. Delegate this choice when they finish describing where or how to apply it.`,
        )
      },
      onMount: (sessionId, mount) => {
        if (!mount) return
        liveVoiceBridge?.sendThinking(
          sessionId,
          `The child chose on-model placement mount "${mount.label}" (${mount.relation}${mount.regionName ? ` on ${mount.regionName}` : ''}).`,
        )
      },
    })
    : null

  async function useRibbonCard(sessionId, cardId, signal) {
    if (!ribbon) return { ok: false, error: 'ribbon_unavailable' }
    const summary = ribbon.agentSummary(sessionId)
    const card = summary?.visibleCards?.find(item => item.index === summary.selectedCard?.index && cardId === ribbon.read(sessionId)?.selectedId)
      ?? (() => {
        const read = ribbon.read(sessionId)
        const idx = read?.cards?.find(item => item.id === cardId)?.index
        return idx ? summary?.visibleCards?.find(item => item.index === idx) : null
      })()
    if (!card) return { ok: false, error: 'card_not_found' }
    if (!sessionController?.resolveAgent) return { ok: false, error: 'session_unavailable' }
    const resolved = await sessionController.resolveAgent(SessionId(sessionId))
    if ('error' in resolved) return { ok: false, error: 'session_unavailable' }
    let cursorBlock = null
    const record = store.sessions.get(sessionId)
    const hasModel = Boolean(record?.source || record?.history?.current()?.objects?.length)
    if (hasModel) {
      const cursorSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(450)])
        : AbortSignal.timeout(450)
      try {
        const snap = JSON.parse(await captureReference(sessionId, cursorSignal))
        if (snap.status === 'captured') {
          const { image, ...rest } = snap
          cursorBlock = { snapshot: rest, image }
        }
      } catch (_cursorOptional) {
        // Cursor capture is optional when the viewer tab is closed or no pin is active.
      }
    }
    const confirmedPlacement = summary?.selectedPlacement ?? null
    const detail = {
      reference: 'shape-ribbon-selection',
      topic: summary.topic,
      selectedCard: card,
      ...(confirmedPlacement ? { confirmedPlacement } : {}),
      ...(summary.candidateMounts?.length ? { candidateMounts: summary.candidateMounts } : {}),
      ...(cursorBlock ? { cursorSnapshot: cursorBlock.snapshot } : {}),
      instruction: confirmedPlacement
        ? card.ops?.space === 'mount_mm'
          ? 'The child selected this 3D shape ribbon card with a confirmed mount_mm placement. Build it at exact 1:1 millimetre proportions and coordinates directly with S.build(selectedCard["ops"], mount=confirmedPlacement) from cad_status().shapes (do NOT rescale or manually re-derive proportions), fuse/attach it cleanly onto mountSurface, and verify at least clearanceMm (min 0.3 mm) from every moving part in clearMoving.'
          : 'The child selected this 3D shape ribbon card with a confirmed structural on-mesh mount. Build this exact piece using S.build(selectedCard["ops"], size_mm=confirmedPlacement["targetSpanMm"]) from cad_status().shapes (or its jointsRecipe in rumi_joints.py for movable parts), anchor its mounting ends directly to confirmedPlacement["anchorPointsMm"] on mountSurface (honoring anchorPattern, normal, reachDepthMm, footprintMm, centerMm, and mirrorX), and maintain at least clearanceMm (min 0.3 mm) from every moving part listed in clearMoving.'
        : 'The child selected this 3D shape ribbon card. Build this exact piece using S.build(selectedCard["ops"], size_mm=...) from cad_status().shapes (or its jointsRecipe in rumi_joints.py for movable parts), oriented and scaled cleanly to the model or pinned region.',
    }
    const whereClause = confirmedPlacement ? ` at "${confirmedPlacement.label}"` : ''
    const message = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: `Use shape #${card.index} (${card.label})${whereClause} from the shape ribbon.` }],
    })
    const reference = createUserMessage({
      source: { kind: 'rumi-shape-ribbon', form: 'notice', summary: `Shape #${card.index}: ${card.label}${whereClause}`, userMessageId: message.id },
      content: [
        { type: 'text', text: JSON.stringify(detail) },
        ...(cursorBlock?.image ? [{ type: 'image', attachment: cursorBlock.image }] : []),
      ],
    })
    resolved.agent.inject(reference)
    resolved.agent.steer(message)
    ribbon.dismiss(sessionId)
    return { ok: true }
  }

  const latestUserText = session => {
    if (!session || typeof session.seq !== 'number' || typeof session.eventAt !== 'function') return ''
    const floor = Math.max(0, session.seq - 12)
    for (let seq = session.seq - 1; seq >= floor; seq--) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') continue
      const text = (event.data.content ?? [])
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join(' ')
        .trim()
      if (text) return text
    }
    return ''
  }

  ctx.inject(['systemPrompt'], scoped => {
    scoped.effect(() => scoped.systemPrompt.section({
      name: 'rumi:naming-model-regions',
      order: scoped.systemPrompt.getSectionOrder('TOOL_WORKFLOW'),
      text: 'For every model listed in missingRegionMaps, follow name-model-regions and recreate its named regions during this turn. Finish requested model edits first. Bind physical features to measured triangles and audit the saved map for each final revision you keep.',
    }), 'print viewer: name model features')

    scoped.effect(() => scoped.systemPrompt.context({
      name: 'rumi:mesh-state',
      order: scoped.systemPrompt.getContextOrder('WEB_SURFACE'),
      interpolate: false,
      required: true,
      text: ({ agent }) => {
        if (!agent) return ''
        const record = store.sessions.get(agent.session.id)
        const shapeRibbon = ribbon?.contextSummary(agent.session.id, latestUserText(agent.session)) ?? null
        return modelContextJson({
          meshState: record
            ? {
                ...sceneReport(record),
                ...(validation ? { displayedDesign: designIdentity(record.source?.state()) } : {}),
                ...(shapeRibbon ? { shapeRibbon } : {}),
                validation: summarizeValidationState(validation?.read(agent.session.id)),
                workingModels: focus.paths(agent.session.id),
              }
            : {
                status: 'unavailable',
                reason: 'viewer_not_initialized',
                ...(shapeRibbon ? { shapeRibbon } : {}),
                validation: summarizeValidationState(validation?.read(agent.session.id)),
              },
        })
      },
    }), 'print viewer: live mesh context')

    scoped.effect(() => scoped.systemPrompt.context({
      name: 'rumi:active-shape',
      order: scoped.systemPrompt.getContextOrder('WEB_SURFACE'),
      interpolate: false,
      required: true,
      text: context => {
        const source = store.sessions.get(context.agent?.session.id)?.source
        const shape = source?.state().analog
        const review = source?.controlReview.state()
        if (review) return `Pending mesh control review: ${JSON.stringify(review)}. Do not claim controls are ready before presenting reviewed controls. Validation renders are evidence, not an automatic quality pass. Inspect every comparison for the expected effect, unwanted movement, pinching, intersections, and part fit.`
        if (!shape) return source ? 'No temporary mesh controls are staged or presented.' : ''
        return `Unresolved model edit: ${JSON.stringify({ id: shape.id, label: shape.label, operation: shape.operation, controls: shape.controls, values: shape.values, frozen: shape.frozen, finish: shape.finish, original: shape.original, edit: shape.edit })}. Keep controls open while the person explores. Satisfaction or moving to another task resolves the current edit first: freeze the latest visible values, then ${shape.operation === 'parameters' && shape.finish !== 'cad' && shape.finish !== 'blender' ? 'call viewer_controls save with the frozen id' : 'translate the frozen recipe into exact build123d CAD edits, publish and load the revision'}. If already frozen, finish saving. Explicit cancel uses close. Read mesh-edit-controls; do not require a special phrase.`
      },
    }), 'print-studio active edit context')
  })

  ctx.effect(() => async () => {
    store.close()
    ribbon?.dispose()
    await validation?.dispose()
    await Promise.allSettled([...store.evictions])
    loads.dispose()
    receipts.dispose()
    events.dispose()
    cursors.dispose()
    await Promise.allSettled([...loadJobs])
    await Promise.allSettled([...captureJobs])
    await Promise.all([...store.sessions.values()].map(record => record.pending))
    store.sessions.clear()
    diagnostics.close()
  }, 'print-studio: preview scenes')

  if (validationConfig?.printLayout) {
    registerPrintLayout(ctx, (sessionId, operation) => {
      const record = store.recordFor(sessionId)
      return store.serialize(record, async () => {
        await store.discover(sessionId, record)
        const design = record.source?.state()
        if (!design || design.error?.kind === 'source') throw new Error('Load a model before arranging it')
        const validationState = validation?.read(sessionId)
        const validationItem = validationState?.models?.find(item => item.path === record.selectedModel)
        const validationStatus = validationState?.error || validationItem?.error || validationItem?.status === 'unavailable' ? 'unavailable'
          : !validationItem || validationItem.sourceHash !== design.contentHash || validationItem.status === 'changed' ? 'unverified'
          : validationItem.status === 'needs_repair' ? 'needs_repair'
          : validationItem.acceptedFingerprint === validationItem.fingerprint ? 'accepted'
          : validationItem.status === 'review' ? 'review'
          : validationItem.status === 'passed' ? 'passed'
          : 'unverified'
        return operation({
          design,
          requiresSeparatePrint: usdRequiresSeparatePrint(record.source.snapshotBytes()),
          cwd: await store.directoryFor(sessionId, record),
          model: record.selectedModel,
          volume: record.history.current().volume,
          validationStatus,
        })
      })
    }, validationConfig.printLayout)
  }

  async function captureReference(sessionId, signal) {
    if (store.isClosed()) return JSON.stringify({ status: 'viewer_unavailable', reason: 'viewer_closed' })
    const capture = (async () => {
      const record = store.sessions.get(sessionId)
      if (!record) return JSON.stringify({ status: 'viewer_unavailable', reason: 'viewer_not_open' })
      const identity = await store.serialize(record, async () => {
        await record.source?.poll()
        return store.displayIdentity(record)
      })
      if (store.displaySource(record)?.state().error) return JSON.stringify({ status: 'stale_view' })
      const result = await cursors.request(sessionId, identity, signal)
      signal.throwIfAborted()
      if (result.status !== 'captured') return JSON.stringify(result)
      const { image: imageData, meshBytes, ...snapshot } = result
      let image
      try {
        image = await ctx.attachments.saveImage({
          data: Buffer.from(imageData.slice('data:image/png;base64,'.length), 'base64'),
          mediaType: 'image/png',
          name: 'Cursor region.png',
        })
      } catch (_error) {
        signal.throwIfAborted()
        return JSON.stringify({ status: 'capture_failed', message: 'The cursor image could not be stored. Retry the snapshot before interpreting the region.' })
      }
      signal.throwIfAborted()
      if (meshBytes) {
        try { snapshot.mesh = await saveCursorMesh(record.cwd, meshBytes, signal) }
        catch (_error) {
          signal.throwIfAborted()
          snapshot.meshUnavailable = 'storage_failed'
        }
      }
      return JSON.stringify({ ...snapshot, image })
    })()
    captureJobs.add(capture)
    try { return await capture }
    finally { captureJobs.delete(capture) }
  }

  ctx.inject(['liveVoice'], scoped => {
    liveVoiceBridge = scoped.liveVoice
    scoped.effect(() => () => { if (liveVoiceBridge === scoped.liveVoice) liveVoiceBridge = null }, 'print viewer: live voice bridge')
    scoped.effect(() => scoped.liveVoice.register({
      id: 'print-studio-pointing',
      instructions: () => 'Delegate all requests about what to highlight or change in the model, including ambiguous requests. Pass spoken feature names through as said. A vertical 3D shape ribbon of numbered options (1–5) may appear on the right side of the 3D preview while the child describes a shape; if they choose a number or tap a card, delegate their choice cleanly. The modeling assistant can use a captured cursor reference for pointing, ask for clarification, and confirm the requested highlight using viewer_highlight. Wait for the rendered result before describing a visible highlight. When mesh shaping controls are active, delegate satisfaction, completion, cancellation, and changes of topic so the modeling assistant can resolve the current edit and clear its controls and highlight before proceeding. Do not merely acknowledge that it is done.',
      onTranscriptDelta: ({ sessionId, text }) => {
        ribbon?.ingestText(sessionId, text, { source: 'voice', context: ribbonContext(sessionId) })
      },
      captureRequest: async ({ sessionId, requestedAt, signal }) => {
        if (!store.sessions.has(sessionId)) return []
        const record = store.sessions.get(sessionId)
        const displayed = store.displaySource(record)?.state()
        const selectionAtSpeech = { path: record.selectedModel ?? null, revision: displayed?.revision ?? null }
        const { image, ...snapshot } = JSON.parse(await captureReference(sessionId, signal))
        return [{
          type: 'text',
          text: JSON.stringify({
            reference: 'cursor-at-start-of-spoken-request',
            requestedAt,
            selectionAtSpeech,
            snapshot,
            instruction: 'Use the captured cursor reference (including any named region or mesh) for pointing in this request. Also resolve named regions from the person’s words. Highlight the intended area and ask for clarification when needed.',
          }),
        }, ...(image ? [{ type: 'image', attachment: image }] : [])]
      },
      captureDispatch: async ({ sessionId, text }) => {
        const summary = ribbon?.agentSummary(sessionId, text)
        if (!summary) return []
        return [{
          type: 'text',
          text: JSON.stringify({
            reference: 'shape-ribbon-at-dispatch',
            ...summary,
            instruction: 'The child saw these numbered 3D shape ribbon cards (and recentNames cached from this session) along with any confirmed on-model placement mount in selectedPlacement (and alternatives in candidateMounts). If they picked selectedCard, referred to a numbered option (e.g. "number 3"), or named an earlier piece present in matchedRecentCards, build from its exact ops via S.build(card["ops"]) for model_mm, S.build(card["ops"], mount=selectedPlacement) for mount_mm, or S.build(card["ops"], size_mm=...) for unit-space presets from cad_status().shapes (or its jointsRecipe in rumi_joints.py for movable parts), honoring clearMoving clearances.',
          }),
        }]
      },
    }), 'print viewer: spoken pointing references')
  })

  registerViewerRoutes({ ctx, store, diagnostics, receipts, loads, events, cursors, focus, activity, validation, ribbon, ribbonContext, useRibbonCard })
  registerViewerTools({
    ctx, defineTool, store, diagnostics, receipts, loads, events, focus,
    loadTimeoutMs, validationConfig, loadJobs, captureJobs, captureReference,
    ribbon, ribbonContext,
  })
}
