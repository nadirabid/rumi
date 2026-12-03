/** Deterministically extract project-level Language, Inspection, Curiosity, Planning, and Persistence signals with non-overlapping watermarks. */
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  extractMessageText,
  missing,
  MODEL_RECEIPT_PATTERN,
  NON_ZERO_BASH,
  parseJsonBounded as parseJson,
  PRIVATE_LINE,
  REVISION_PATTERN,
} from './evidence-common.js'

const MAX_TURNS_SUMMARY = 32
const MAX_MESSAGES = 24
const MAX_MESSAGE_CHARS = 360
const MAX_ASSISTANT_CHARS = 220
const MAX_RESULT_CHARS = 128 * 1024
const MAX_MODELS = 64
const MAX_REVISIONS = 128
const LAYOUT_PATTERN = /^\.rumi-print-layout-([a-f\d]{64})\.json$/u

const QUANTITATIVE_OR_SPATIAL_CUE = /\b(\d+(?:\.\d+)?\s*(?:mm|cm|in|inch|inches|deg|degrees|%|x|times)?|millimet(?:er|re)s?|centimet(?:er|re)s?|half|twice|double|wider|narrower|taller|shorter|thicker|thinner|deeper|hollow|rounded|chamfer|bevel|tapered|flush|centered|aligned|attached|snap|slot|groove|hinge|axle|gear|lip|lid|base|handle|wall|edge|corner|inside|outside|left|right|front|back|top|bottom)\b/iu

const INSPECTION_CUE = /\b(floating|disconnected|not\s+(?:attached|connected|touching|aligned|centered|flush)|doesn'?t\s+(?:connect|attach|fit|line\s+up|reach|flex|bend|move|spin|turn|snap)|won'?t\s+(?:connect|attach|fit|flex|bend|move|spin|turn|snap|print|hold)|(?:too|very)\s+(?:tight|loose|thin|thick|close|packed|narrow|crowded|weak|fragile)|tightly\s+packed|gap|gaps|collid(?:e|es|ing)|clip(?:s|ping)?|overlap(?:s|ping)?|intersect(?:s|ing)?|sticking\s+out|poking\s+through|going\s+through|rubbing|scraping|stuck|fused|crooked|uneven|off[- ]center|misaligned|discontinuous|fragile|weak|clearance|tolerance|overhangs?|supports?|printable|printability|movement\s+check|mechanics\s+check|verify|inspect|measure|check\s+(?:the|if|whether|how|its|that|this)|test\s+(?:the|if|whether|how|its|that|this)|unclear\s+(?:if|whether|how)|if\s+(?:it|they|that|this)\s+(?:snap|fit|flex|bend|move|spin|turn|connect|print|hold)|sit\s+snug|close\s+snug|flush\s+against)\b/iu

const CURIOSITY_CUE = /\b(why\s+(?:is|are|did|does|do|would|won'?t|can'?t|isn'?t|aren'?t|was|were)|how\s+(?:does|do|would|can|could|should|much|thick|thin|wide|big|far|many|well)\b|what\s+(?:if|happens|makes|causes|is\s+the\s+difference|kind\s+of|type\s+of|sorts?\s+of|would\s+happen)|would\s+(?:it|that|this|they)\s+(?:work|hold|break|flex|snap|spin|turn|print|fit|slide|clear|be\s+(?:stronger|better|easier|too))|will\s+(?:it|that|this|they)\s+(?:work|hold|break|flex|snap|spin|turn|print|fit|slide|clear)|is\s+(?:it|that|this)\s+(?:strong\s+enough|too\s+thin|better\s+to|possible\s+to)|which\s+(?:one|way|kind|type|is\s+better|works\s+better)|whether\s+(?:it|they|that|this)\b|explain|wonder(?:ing)?|curious)\b/iu

const PLANNING_CUE = /\b(first\b.{1,90}\b(?:then|next|after\s+that)\b|before\s+(?:we|building|printing|adding|making)|step\s+by\s+step|let'?s\s+start\s+(?:with|by)\b|start\s+with\b.{1,70}\b(?:then|and\s+then|next|after)|plan(?:ning)?\b|blueprint|so\s+(?:that|it|they|everything|there'?s)\s+(?:can|will|fits?|clears?|connects?|turns?|moves?|has\s+room|clearance|stays?|doesn'?t|won'?t|is\s+still)|connected\s+to\b.{1,70}\b(?:which|that|so|to\s+turn|to\s+drive|and)|separate\s+(?:parts?|pieces?)|how\s+(?:it|they|the\s+parts)\s+(?:assemble|fit\s+together|connect)|instead\s+of\b.{1,70}\bso\b|print\s+layout|plate\s+layout|exoskeleton|frame\s+around|gear(?:ed)?\s+to|in\s+front\s+of\b.{1,50}\band\s+(?:extend|connect|attach|mount))\b/iu

const MULTI_PART_COORDINATOR = /\b(connected|connects?|attached|mounts?|mounted|geared|pivoting|sliding|interlocking|aligned|turning|driving|holding|supporting|framing|bracing)\b/iu

const WRAP_UP_CUE = /\b(perfect|awesome|looks?\s+(?:great|good|right|awesome|done|ready)|ready\s+to\s+print|let'?s\s+(?:keep|print|use)\s+(?:this|that|it)|that\s+(?:fixed|works|solved)|fixed\s+it|all\s+done|we'?re\s+done|i'?m\s+done|love\s+it|keep\s+this)\b/iu

function eventTimeMs(event) {
  if (typeof event?.time === 'number' && Number.isFinite(event.time)) return event.time
  if (typeof event?.time === 'string') {
    const parsed = Date.parse(event.time)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

const extractText = extractMessageText

function sanitizeExcerpt(raw, limit) {
  const clean = raw.split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && !PRIVATE_LINE.test(line))
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim()
  return clean.slice(0, limit)
}

const parseJsonBounded = text => parseJson(text, MAX_RESULT_CHARS)

function countDistinctMatches(text, pattern) {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  const found = new Set()
  for (const match of text.matchAll(global)) found.add(match[0].toLowerCase())
  return found.size
}

function scanDiskArtifacts(projectPath) {
  const revisions = new Set()
  const layouts = []
  let printHandoff = null
  if (typeof projectPath !== 'string' || !projectPath) return { revisions: 0, layouts, printHandoff }
  let canonicalRoot
  try { canonicalRoot = realpathSync(projectPath) }
  catch (error) {
    if (missing(error)) return { revisions: 0, layouts, printHandoff }
    throw error
  }
  try {
    for (const entry of readdirSync(canonicalRoot, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const match = LAYOUT_PATTERN.exec(entry.name)
      if (match) {
        const info = lstatSync(join(canonicalRoot, entry.name))
        if (info.isFile() && info.nlink === 1) {
          layouts.push({ ref: `layout:${match[1].slice(0, 12)}`, mtimeMs: info.mtimeMs })
        }
      } else if (entry.name === '.rumi-print-handoff.json') {
        const file = join(canonicalRoot, entry.name)
        const info = lstatSync(file)
        if (info.isFile() && info.nlink === 1 && info.size <= 16_384) {
          const parsed = parseJsonBounded(readFileSync(file, 'utf8'))
          if (typeof parsed?.openedAt === 'string' && typeof parsed?.model === 'string') {
            const openedMs = Date.parse(parsed.openedAt)
            printHandoff = {
              ref: 'handoff:print', model: parsed.model.slice(0, 128),
              openedAt: parsed.openedAt, openedMs: Number.isFinite(openedMs) ? openedMs : info.mtimeMs,
            }
          }
        }
      }
    }
  } catch (error) {
    if (!missing(error)) throw error
  }
  const modelsDir = join(canonicalRoot, 'models')
  try {
    if (realpathSync(modelsDir) === modelsDir) {
      for (const model of readdirSync(modelsDir, { withFileTypes: true }).slice(0, MAX_MODELS)) {
        if (!model.isDirectory() || model.name.startsWith('.')) continue
        const revDir = join(modelsDir, model.name, 'revisions')
        try {
          if (realpathSync(revDir) !== revDir) continue
          for (const rev of readdirSync(revDir, { withFileTypes: true }).slice(0, MAX_REVISIONS)) {
            if (rev.isDirectory() && REVISION_PATTERN.test(rev.name)) {
              revisions.add(`${model.name}/${rev.name}`)
            }
          }
        } catch (error) {
          if (!missing(error)) throw error
        }
      }
    }
  } catch (error) {
    if (!missing(error)) throw error
  }
  return { revisions: revisions.size, layouts: layouts.slice(0, 8), printHandoff }
}

function hasBlockingChecks(output) {
  for (const match of output.matchAll(/(?:^|\n)RUMI_CHECKS (\{[^\r\n]{1,16384}\})(?=\r?\n|$)/gu)) {
    const checks = parseJsonBounded(match[1])
    if (!checks) continue
    if (checks.ok === false || checks.blocking === true) return true
    if (Array.isArray(checks.blocking) && checks.blocking.length > 0) return true
    if (Array.isArray(checks.errors) && checks.errors.length > 0) return true
    if (Array.isArray(checks.findings) && checks.findings.some(item => item?.severity === 'error' || item?.blocking === true)) return true
  }
  return false
}

function modelRevisionsFromOutput(output) {
  const found = []
  for (const match of output.matchAll(MODEL_RECEIPT_PATTERN)) {
    const receipt = parseJsonBounded(match[1])
    if (typeof receipt?.revisionUsd !== 'string') continue
    const rev = dirname(receipt.revisionUsd).split('/').at(-1)
    if (rev && REVISION_PATTERN.test(rev)) found.push(rev)
  }
  return found
}

function priorInfo(priorByKind, kind) {
  const entry = priorByKind?.[kind]
  const lastEarnedMs = typeof entry?.lastEarnedAt === 'string' ? Date.parse(entry.lastEarnedAt) : NaN
  return {
    count: Number.isInteger(entry?.count) && entry.count > 0 ? entry.count : 0,
    watermarkSeq: Number.isInteger(entry?.lastSessionTurnEndSeq) ? entry.lastSessionTurnEndSeq : -1,
    lastEarnedMs: Number.isFinite(lastEarnedMs) ? lastEarnedMs : null,
    recentEvidence: Array.isArray(entry?.recentEvidence) ? entry.recentEvidence : [],
  }
}

/**
 * Escalate the minimum number of fresh post-watermark human turns required before repeat awards.
 * @param {number} count Number of prior awards of this kind in the project.
 * @param {number} firstMin Minimum fresh human turns for the first award.
 * @param {number} repeatBase Minimum fresh human turns for the second award.
 * @param {number} repeatStep Additional turns added per subsequent award.
 * @param {number} repeatCap Ceiling on repeat turn spacing.
 * @returns {number} Minimum fresh human turns required.
 */
function pacedMinTurns(count, firstMin, repeatBase, repeatStep, repeatCap) {
  if (count === 0) return firstMin
  return Math.min(repeatCap, repeatBase + (count - 1) * repeatStep)
}

/**
 * Extract structured, citation-backed facts and non-overlapping eligibility gates for repeatable habit badges.
 * @param {string} projectPath Canonical registered project directory.
 * @param {object[]} events Contiguous session events from `inheritedEventCount` through `turnEndSeq`.
 * @param {readonly string[]} candidateKinds Habit badge kinds eligible for consideration.
 * @param {Record<string, object>} [priorByKind] Previously earned habit awards and per-session watermarks.
 * @returns {object} Eligibility flags, bounded evaluator input, and valid citation references.
 */
export function extractHabitBadgeEvidence(projectPath, events, candidateKinds, priorByKind = {}) {
  const voiceRefUserIds = new Set()
  for (const event of events) {
    if (event.type === 'user/message' && event.data?.source?.kind === 'rumi-voice-reference'
      && typeof event.data.source.userMessageId === 'string') {
      voiceRefUserIds.add(event.data.source.userMessageId)
    }
  }

  const turns = []
  const sessionRevisions = new Set()
  let current = null

  function finishTurn(endEvent) {
    if (!current) return
    const endTime = eventTimeMs(endEvent)
    const durationMs = current.startTime !== null && endTime !== null ? Math.max(0, endTime - current.startTime) : null
    const reason = endEvent?.data?.reason
    const endKind = typeof reason?.kind === 'string' ? reason.kind : 'unknown'
    const endedWithSetback = current.unresolvedErrorRef !== null || current.unresolvedCheckRef !== null
    turns.push({
      ref: `turn:${current.index}`,
      index: current.index,
      endSeq: endEvent?.seq ?? current.startSeq,
      endReason: endKind,
      durationMs,
      stepCount: current.stepCount,
      toolCallCount: current.toolCallCount,
      toolNames: [...current.toolNames],
      hasMechanicsCheck: current.toolNames.has('validation_mechanics'),
      humanMessages: current.humanMessages,
      assistantSummary: current.assistantSummary,
      assistantAskedQuestion: current.assistantSummary.includes('?'),
      publishedRevisions: current.publishedRevisions,
      setbackRef: endedWithSetback ? (current.unresolvedCheckRef ?? current.unresolvedErrorRef) : null,
      mechanicsPassed: current.mechanicsPassed,
      validationAccepted: current.validationAccepted,
      milestoneRef: current.milestoneRef,
    })
    current = null
  }

  for (const event of events) {
    if (event.type === 'turn/start') {
      current = {
        index: turns.length + 1,
        startSeq: event.seq,
        startTime: eventTimeMs(event),
        stepCount: 0,
        toolCallCount: 0,
        toolNames: new Set(),
        calls: new Map(),
        humanMessages: [],
        assistantSummary: '',
        publishedRevisions: [],
        unresolvedErrorRef: null,
        unresolvedCheckRef: null,
        mechanicsPassed: false,
        validationAccepted: false,
        milestoneRef: null,
      }
      continue
    }
    if (!current) continue

    if (event.type === 'step/start') {
      current.stepCount += 1
      continue
    }

    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = sanitizeExcerpt(extractText(event.data, 2000), MAX_MESSAGE_CHARS)
      if (text) {
        const wordCount = text.split(/\s+/u).filter(Boolean).length
        const languageCueCount = countDistinctMatches(text, QUANTITATIVE_OR_SPATIAL_CUE)
        const hasPlanningCue = PLANNING_CUE.test(text)
          || (wordCount >= 18 && languageCueCount >= 2 && MULTI_PART_COORDINATOR.test(text))
        current.humanMessages.push({
          ref: `msg:${event.seq}`,
          seq: event.seq,
          turnRef: `turn:${current.index}`,
          text,
          wordCount,
          hasVoiceReference: typeof event.data.id === 'string' && voiceRefUserIds.has(event.data.id),
          hasLanguageCue: languageCueCount > 0,
          hasInspectionCue: INSPECTION_CUE.test(text),
          hasCuriosityCue: CURIOSITY_CUE.test(text),
          hasPlanningCue,
          hasWrapUp: WRAP_UP_CUE.test(text),
        })
      }
      continue
    }

    if (event.type === 'assistant/message') {
      const text = sanitizeExcerpt(extractText(event.data?.message, 1000), MAX_ASSISTANT_CHARS)
      if (text) current.assistantSummary = text
      continue
    }

    if (event.type === 'tool/call') {
      current.toolCallCount += 1
      if (typeof event.data?.name === 'string') {
        current.toolNames.add(event.data.name)
        current.calls.set(event.data.callId, event.data.name)
      }
      continue
    }

    if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
      const isPtc = event.type === 'tool/ptc-dispatch'
      const message = isPtc ? event.data : event.data?.message
      const toolName = isPtc ? event.data?.name : current.calls.get(message?.toolCallId)
      if (isPtc && typeof toolName === 'string') {
        current.toolCallCount += 1
        current.toolNames.add(toolName)
      }
      const output = extractText(message, MAX_RESULT_CHARS)
      const failed = Boolean(message?.isError) || (toolName === 'bash' && NON_ZERO_BASH.test(output))
      if (failed) {
        current.unresolvedErrorRef = `check:${event.seq}`
      } else if (toolName === 'bash') {
        const revs = modelRevisionsFromOutput(output)
        for (const rev of revs) {
          sessionRevisions.add(rev)
          if (!current.publishedRevisions.includes(rev)) current.publishedRevisions.push(rev)
        }
        if (hasBlockingChecks(output)) {
          current.unresolvedCheckRef = `check:${event.seq}`
        } else if (revs.length > 0) {
          // A clean publish later in the same turn resolves earlier intra-turn syntax/check errors.
          current.unresolvedErrorRef = null
          current.unresolvedCheckRef = null
        }
      } else if (toolName === 'validation_mechanics') {
        const parsed = parseJsonBounded(output)
        if (parsed?.status === 'passed' && parsed?.report?.assemblyVerified === true) {
          current.mechanicsPassed = true
          current.unresolvedErrorRef = null
          current.unresolvedCheckRef = null
          current.milestoneRef = `check:${event.seq}`
        } else if (parsed && parsed.status !== 'passed') {
          current.unresolvedCheckRef = `check:${event.seq}`
        }
      } else if (toolName === 'validation_accept') {
        const parsed = parseJsonBounded(output)
        if (parsed?.accepted === true || parsed?.status === 'accepted' || !message?.isError) {
          current.validationAccepted = true
          current.unresolvedErrorRef = null
          current.unresolvedCheckRef = null
          current.milestoneRef = `check:${event.seq}`
        }
      }
      continue
    }

    if (event.type === 'turn/end') {
      finishTurn(event)
    }
  }

  const disk = scanDiskArtifacts(projectPath)
  const humanTurns = turns.filter(turn => turn.humanMessages.length > 0)
  const latestTurn = turns.at(-1) ?? null
  const latestCompleted = latestTurn?.endReason === 'completed'
  const latestUnresolved = Boolean(latestTurn?.setbackRef) || !latestCompleted
  const hasExistingModel = sessionRevisions.size > 0 || disk.revisions > 0 || turns.some(turn => turn.hasMechanicsCheck)

  const priorLanguage = priorInfo(priorByKind, 'language')
  const priorInspection = priorInfo(priorByKind, 'inspection')
  const priorCuriosity = priorInfo(priorByKind, 'curiosity')
  const priorPlanning = priorInfo(priorByKind, 'planning')
  const priorPersistence = priorInfo(priorByKind, 'persistence')

  // --- Language deterministic metrics (strictly post-watermark with escalating repeat cooldown) ---
  const allMessages = humanTurns.flatMap(turn => turn.humanMessages)
  const freshLanguageTurns = humanTurns.filter(turn => turn.endSeq > priorLanguage.watermarkSeq)
  const freshLanguageMessages = freshLanguageTurns.flatMap(turn => turn.humanMessages)
  const freshLanguageCueMessages = freshLanguageMessages.filter(msg => msg.hasLanguageCue || msg.hasVoiceReference)
  const latestFreshLanguageHuman = freshLanguageMessages.at(-1) ?? null
  const minLanguageTurns = pacedMinTurns(priorLanguage.count, 2, 6, 4, 14)
  const languageCadenceHit = priorLanguage.count === 0
    ? (freshLanguageTurns.length === 2
      || freshLanguageTurns.length % 3 === 0
      || Boolean(latestFreshLanguageHuman?.hasLanguageCue || latestFreshLanguageHuman?.hasVoiceReference))
    : (freshLanguageCueMessages.length >= 2
      && (freshLanguageTurns.length === minLanguageTurns
        || (freshLanguageTurns.length - minLanguageTurns) % 4 === 0
        || Boolean(latestFreshLanguageHuman?.hasLanguageCue || latestFreshLanguageHuman?.hasVoiceReference)))
  const languageEligible = latestCompleted
    && freshLanguageTurns.length >= minLanguageTurns
    && freshLanguageMessages.length >= 2
    && languageCadenceHit

  // --- Inspection deterministic metrics (flaw spotting, model pointing, or fit/movement checks on an existing model) ---
  const freshInspectionTurns = humanTurns.filter(turn => turn.endSeq > priorInspection.watermarkSeq)
  const freshInspectionMessages = freshInspectionTurns.flatMap(turn => turn.humanMessages)
  const inspectionSignalMessages = freshInspectionMessages.filter(
    msg => msg.hasInspectionCue || (msg.hasVoiceReference && hasExistingModel),
  )
  const latestHasInspectionSignal = Boolean(
    latestTurn && latestTurn.endSeq > priorInspection.watermarkSeq
    && latestTurn.humanMessages.some(msg => msg.hasInspectionCue || (msg.hasVoiceReference && hasExistingModel)),
  )
  const minInspectionTurns = pacedMinTurns(priorInspection.count, 1, 5, 4, 12)
  const inspectionEligible = latestCompleted
    && hasExistingModel
    && humanTurns.length >= 2
    && freshInspectionTurns.length >= minInspectionTurns
    && inspectionSignalMessages.length >= 1
    && latestHasInspectionSignal

  // --- Curiosity deterministic metrics (genuine why/how/what-if/tradeoff questions) ---
  const freshCuriosityTurns = humanTurns.filter(turn => turn.endSeq > priorCuriosity.watermarkSeq)
  const freshCuriosityMessages = freshCuriosityTurns.flatMap(turn => turn.humanMessages)
  const curiositySignalMessages = freshCuriosityMessages.filter(msg => msg.hasCuriosityCue)
  const recentHasCuriosity = freshCuriosityTurns.slice(-2).some(
    turn => turn.humanMessages.some(msg => msg.hasCuriosityCue),
  )
  const minCuriosityTurns = pacedMinTurns(priorCuriosity.count, 2, 5, 4, 12)
  const curiosityEligible = latestCompleted
    && humanTurns.length >= 2
    && freshCuriosityTurns.length >= minCuriosityTurns
    && curiositySignalMessages.length >= 1
    && recentHasCuriosity

  // --- Planning deterministic metrics (multi-part coordination, phased steps, or print layout planning) ---
  const freshPlanningTurns = humanTurns.filter(turn => turn.endSeq > priorPlanning.watermarkSeq)
  const freshPlanningMessages = freshPlanningTurns.flatMap(turn => turn.humanMessages)
  const planningSignalMessages = freshPlanningMessages.filter(msg => msg.hasPlanningCue)
  const freshPlanningLayouts = disk.layouts.filter(
    layout => priorPlanning.lastEarnedMs === null || layout.mtimeMs > priorPlanning.lastEarnedMs,
  )
  const recentHasPlanning = freshPlanningTurns.slice(-2).some(
    turn => turn.humanMessages.some(msg => msg.hasPlanningCue),
  ) || freshPlanningLayouts.length > 0
  const minPlanningTurns = pacedMinTurns(priorPlanning.count, 2, 6, 4, 14)
  const planningEligible = latestCompleted
    && humanTurns.length >= 2
    && freshPlanningTurns.length >= minPlanningTurns
    && (planningSignalMessages.length >= 1 || freshPlanningLayouts.length > 0)
    && recentHasPlanning

  // --- Persistence deterministic metrics (strictly post-watermark with escalating repeat spacing) ---
  const persistenceTurns = turns.filter(turn => turn.endSeq > priorPersistence.watermarkSeq)
  const freshPersistenceHumanTurns = persistenceTurns.filter(turn => turn.humanMessages.length > 0)
  const latestFreshPersistenceHuman = freshPersistenceHumanTurns.at(-1)?.humanMessages.at(-1) ?? null
  const freshSessionRevisions = new Set(persistenceTurns.flatMap(turn => turn.publishedRevisions))
  const persistenceRevisions = priorPersistence.count === 0
    ? Math.max(freshSessionRevisions.size, disk.revisions)
    : freshSessionRevisions.size
  const crossTurnSetbacks = []
  for (let index = 0; index < persistenceTurns.length - 1; index += 1) {
    if (!persistenceTurns[index].setbackRef) continue
    const laterHumanTurns = persistenceTurns.slice(index + 1).filter(turn => turn.humanMessages.length > 0)
    if (laterHumanTurns.length > 0) {
      crossTurnSetbacks.push({
        turnRef: persistenceTurns[index].ref,
        ref: persistenceTurns[index].setbackRef,
        subsequentHumanTurns: laterHumanTurns.length,
        subsequentRevisions: new Set(persistenceTurns.slice(index + 1).flatMap(turn => turn.publishedRevisions)).size,
      })
    }
  }
  const stoppingPoints = []
  for (const turn of persistenceTurns) {
    if (turn.validationAccepted && turn.milestoneRef) stoppingPoints.push({ kind: 'validation-accepted', ref: turn.milestoneRef, turnRef: turn.ref })
    else if (turn.mechanicsPassed && turn.milestoneRef) stoppingPoints.push({ kind: 'mechanics-passed', ref: turn.milestoneRef, turnRef: turn.ref })
  }
  for (const layout of disk.layouts) {
    if (priorPersistence.lastEarnedMs === null || layout.mtimeMs > priorPersistence.lastEarnedMs) {
      stoppingPoints.push({ kind: 'print-layout-saved', ref: layout.ref })
    }
  }
  if (disk.printHandoff && (priorPersistence.lastEarnedMs === null || disk.printHandoff.openedMs > priorPersistence.lastEarnedMs)) {
    stoppingPoints.push({ kind: 'print-handoff', ref: disk.printHandoff.ref })
  }
  const hasPostSetbackIteration = crossTurnSetbacks.some(setback => setback.subsequentHumanTurns >= (priorPersistence.count === 0 ? 2 : 1))
  const minPersistenceTurns = pacedMinTurns(priorPersistence.count, 3, 4, 3, 10)
  const persistenceEligible = !latestUnresolved
    && persistenceTurns.length > 0
    && freshPersistenceHumanTurns.length >= minPersistenceTurns
    && persistenceRevisions >= 2
    && (hasPostSetbackIteration || stoppingPoints.length > 0 || persistenceRevisions >= 3 || Boolean(latestFreshPersistenceHuman?.hasWrapUp))

  const eligibleKinds = candidateKinds.filter(kind => (
    (kind === 'language' && languageEligible)
    || (kind === 'inspection' && inspectionEligible)
    || (kind === 'curiosity' && curiosityEligible)
    || (kind === 'planning' && planningEligible)
    || (kind === 'persistence' && persistenceEligible)
  ))

  // Build bounded messages & turns payload and exact valid ref catalog.
  const sampledMessages = allMessages.length <= MAX_MESSAGES
    ? allMessages
    : [...allMessages.slice(0, 8), ...allMessages.slice(-(MAX_MESSAGES - 8))]
  const sampledTurns = turns.slice(-MAX_TURNS_SUMMARY)
  const prevAssistantByTurn = new Map()
  for (let index = 1; index < turns.length; index += 1) {
    if (turns[index - 1].assistantSummary) {
      prevAssistantByTurn.set(turns[index].ref, turns[index - 1].assistantSummary)
    }
  }

  const validRefs = new Set()
  const validMessageRefs = new Set()
  const freshLanguageMessageRefs = new Set(freshLanguageMessages.map(msg => msg.ref))
  const freshInspectionMessageRefs = new Set(freshInspectionMessages.map(msg => msg.ref))
  const freshCuriosityMessageRefs = new Set(freshCuriosityMessages.map(msg => msg.ref))
  const freshPlanningRefs = new Set([
    ...freshPlanningMessages.map(msg => msg.ref),
    ...freshPlanningLayouts.map(layout => layout.ref),
  ])
  const freshPersistenceRefs = new Set()

  for (const turn of sampledTurns) {
    validRefs.add(turn.ref)
    if (turn.setbackRef) validRefs.add(turn.setbackRef)
    if (turn.milestoneRef) validRefs.add(turn.milestoneRef)
    for (const rev of turn.publishedRevisions) validRefs.add(`rev:${rev.slice(0, 12)}`)
  }
  for (const turn of persistenceTurns) {
    freshPersistenceRefs.add(turn.ref)
    if (turn.setbackRef) freshPersistenceRefs.add(turn.setbackRef)
    if (turn.milestoneRef) freshPersistenceRefs.add(turn.milestoneRef)
    for (const rev of turn.publishedRevisions) freshPersistenceRefs.add(`rev:${rev.slice(0, 12)}`)
    for (const msg of turn.humanMessages) freshPersistenceRefs.add(msg.ref)
  }
  for (const msg of sampledMessages) {
    validRefs.add(msg.ref)
    validMessageRefs.add(msg.ref)
  }
  for (const setback of crossTurnSetbacks) {
    validRefs.add(setback.ref)
    validRefs.add(setback.turnRef)
    freshPersistenceRefs.add(setback.ref)
    freshPersistenceRefs.add(setback.turnRef)
  }
  for (const point of stoppingPoints) {
    validRefs.add(point.ref)
    freshPersistenceRefs.add(point.ref)
  }
  for (const layout of freshPlanningLayouts) {
    validRefs.add(layout.ref)
  }

  const priorAwardsSummary = {}
  for (const [kind, info] of [
    ['language', priorLanguage],
    ['inspection', priorInspection],
    ['curiosity', priorCuriosity],
    ['planning', priorPlanning],
    ['persistence', priorPersistence],
  ]) {
    if (info.count > 0) {
      priorAwardsSummary[kind] = { count: info.count, recentEvidence: info.recentEvidence }
    }
  }

  const facts = {
    candidateKinds: eligibleKinds,
    ...(Object.keys(priorAwardsSummary).length > 0 ? { priorAwards: priorAwardsSummary } : {}),
    projectSummary: {
      totalTurns: turns.length,
      humanTurnCount: humanTurns.length,
      distinctRevisions: Math.max(sessionRevisions.size, disk.revisions),
      latestTurnClean: !latestUnresolved,
    },
    messages: sampledMessages.map(msg => ({
      ref: msg.ref,
      turn: msg.turnRef,
      text: msg.text,
      ...(msg.seq > priorLanguage.watermarkSeq ? { freshForLanguage: true } : {}),
      ...(msg.seq > priorInspection.watermarkSeq ? { freshForInspection: true } : {}),
      ...(msg.seq > priorCuriosity.watermarkSeq ? { freshForCuriosity: true } : {}),
      ...(msg.seq > priorPlanning.watermarkSeq ? { freshForPlanning: true } : {}),
      ...(msg.hasVoiceReference ? { pointedAtModel: true } : {}),
      ...(prevAssistantByTurn.has(msg.turnRef) ? { previousAssistantReply: prevAssistantByTurn.get(msg.turnRef) } : {}),
    })),
    turns: sampledTurns.map(turn => ({
      ref: turn.ref,
      endReason: turn.endReason,
      ...(turn.durationMs !== null ? { durationSeconds: Math.round(turn.durationMs / 1000) } : {}),
      steps: turn.stepCount,
      toolCalls: turn.toolCallCount,
      ...(turn.hasMechanicsCheck ? { mechanicsChecked: true } : {}),
      ...(turn.publishedRevisions.length ? { revisions: turn.publishedRevisions.map(rev => `rev:${rev.slice(0, 12)}`) } : {}),
      ...(turn.setbackRef ? { setbackRef: turn.setbackRef } : {}),
      ...(turn.milestoneRef ? { milestoneRef: turn.milestoneRef } : {}),
      ...(turn.humanMessages.length ? { userRefs: turn.humanMessages.map(msg => msg.ref) } : {}),
      ...(turn.assistantSummary ? { assistantSummary: turn.assistantSummary } : {}),
    })),
    language: {
      eligible: languageEligible,
      freshTurns: freshLanguageTurns.length,
      minTurnsRequired: minLanguageTurns,
      freshCueCount: freshLanguageCueMessages.length,
    },
    inspection: {
      eligible: inspectionEligible,
      freshTurns: freshInspectionTurns.length,
      minTurnsRequired: minInspectionTurns,
      signalMessageRefs: inspectionSignalMessages.map(msg => msg.ref),
    },
    curiosity: {
      eligible: curiosityEligible,
      freshTurns: freshCuriosityTurns.length,
      minTurnsRequired: minCuriosityTurns,
      signalMessageRefs: curiositySignalMessages.map(msg => msg.ref),
    },
    planning: {
      eligible: planningEligible,
      freshTurns: freshPlanningTurns.length,
      minTurnsRequired: minPlanningTurns,
      signalMessageRefs: planningSignalMessages.map(msg => msg.ref),
      ...(freshPlanningLayouts.length > 0 ? { savedLayoutRefs: freshPlanningLayouts.map(layout => layout.ref) } : {}),
    },
    persistence: {
      eligible: persistenceEligible,
      distinctRevisions: persistenceRevisions,
      crossTurnSetbacks,
      stoppingPoints,
    },
  }

  return {
    eligibleKinds,
    facts,
    validRefs,
    validMessageRefs,
    freshLanguageMessageRefs,
    freshInspectionMessageRefs,
    freshCuriosityMessageRefs,
    freshPlanningRefs,
    freshPersistenceRefs,
    language: facts.language,
    inspection: facts.inspection,
    curiosity: facts.curiosity,
    planning: facts.planning,
    persistence: facts.persistence,
    humanTurnCount: humanTurns.length,
    freshLanguageTurnCount: freshLanguageTurns.length,
    latestUnresolved,
  }
}
