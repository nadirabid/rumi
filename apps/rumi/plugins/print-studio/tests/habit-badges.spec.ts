/** Verify deterministic habit badge signals, repeat pacing, evaluator validation, DB migration, and host queueing. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import z from '@deepseek-ai/schemastery'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, expect, it, vi } from 'vitest'
import { extractHabitBadgeEvidence } from '../badges/review-habit-evidence.js'
import { reviewHabitBadges } from '../badges/review-habits.js'
import { createBadgeReviewConfig } from '../badges/review.js'
import { capturePrintBadgeRevisions } from '../badges/review-evidence.js'
import { createBadgeHost } from '../badges/host.js'
import { openBadgeStore } from '../badges/store.js'
import type { PrintBadgeEarned } from '../badges/event-types.d.ts'

type Event = { type: string; seq: number; time?: number; data: Record<string, unknown> }
const roots: string[] = []
const disposers: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempDir(prefix = 'rumi-habit-badges-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

function buildLog() {
  const events: Event[] = []
  let now = 1_700_000_000_000
  let turn = 0
  const push = (type: string, data: Record<string, unknown>, advanceMs = 500) => {
    now += advanceMs
    const event: Event = { type, seq: events.length, time: now, data }
    events.push(event)
    return event
  }
  return {
    events,
    advance(ms: number) { now += ms },
    startTurn() { turn += 1; return push('turn/start', { turn }, 1000) },
    user(text: string, id = randomUUID(), advanceMs = 200) {
      return push('user/message', { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, advanceMs)
    },
    voiceRef(userMessageId: string) {
      return push('user/message', {
        id: randomUUID(), role: 'user',
        source: { kind: 'rumi-voice-reference', form: 'notice', summary: 'Pointing reference', userMessageId },
        content: [{ type: 'text', text: 'Pointing at lid' }],
      }, 100)
    },
    runtimeContext(text: string) {
      return push('user/message', { id: randomUUID(), role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text }] }, 100)
    },
    stepStart(step = 1) { return push('step/start', { turn, step }, 100) },
    stepEnd(step = 1) { return push('step/end', { turn, step }, 100) },
    toolCall(callId: string, name: string, args: object = {}, step = 1) {
      return push('tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) }, 200)
    },
    toolResult(callId: string, text: string, { isError = false, step = 1, advanceMs = 1000 } = {}) {
      return push('tool/result', {
        turn, step, message: { role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text }] },
      }, advanceMs)
    },
    assistant(text: string, { interrupted = false, step = 1 } = {}) {
      return push('assistant/message', {
        turn, step, ...(interrupted ? { interrupted: true } : {}),
        message: { role: 'assistant', content: [{ type: 'text', text }] }, stream: [],
      }, 300)
    },
    endTurn(reason: Record<string, unknown> = { kind: 'completed' }) {
      return push('turn/end', { turn, reason }, 200)
    },
  }
}

function modelReceipt(revision: string) {
  return `RUMI_MODEL ${JSON.stringify({
    preview: 'models/box/model.usda',
    revisionUsd: `models/box/revisions/${revision}/model.usda`,
  })}\n`
}

it('detects Inspection, Curiosity, and Planning signals while ignoring routine requests and agent-only checks', () => {
  const project = tempDir()
  const log = buildLog()

  // Turn 1: initial build.
  log.startTurn()
  log.user('Make a toy cart body.')
  log.stepStart(1)
  log.toolCall('c1', 'bash', { command: 'build' })
  log.toolResult('c1', modelReceipt('1'.repeat(32)))
  log.assistant('Built the cart body.')
  log.endTurn()

  // Turn 2: polite command + automatic agent mechanics check -> must NOT trigger Inspection, Curiosity, or Planning.
  log.startTurn()
  log.user('Can you make the body blue?')
  log.stepStart(1)
  log.toolCall('c2', 'bash', { command: 'build' })
  log.toolResult('c2', modelReceipt('2'.repeat(32)))
  log.toolCall('c3', 'validation_mechanics')
  log.toolResult('c3', JSON.stringify({ status: 'passed', report: { assemblyVerified: true } }))
  log.assistant('Changed the body to blue and checked movement.')
  log.endTurn()

  const routine = extractHabitBadgeEvidence(project, log.events, ['inspection', 'curiosity', 'planning'])
  expect(routine.eligibleKinds).toEqual([])
  expect(routine.inspection.eligible).toBe(false)
  expect(routine.curiosity.eligible).toBe(false)
  expect(routine.planning.eligible).toBe(false)

  // Turn 3: flaw-spotting with voice model pointing -> triggers Inspection.
  log.startTurn()
  const voiceId = randomUUID()
  log.voiceRef(voiceId)
  const inspectMsg = log.user('The front grille is floating and not attached to the frame, can you connect it?', voiceId)
  log.stepStart(1)
  log.toolCall('c4', 'bash', { command: 'build' })
  log.toolResult('c4', modelReceipt('3'.repeat(32)))
  log.assistant('Connected the grille solidly to the frame.')
  log.endTurn()

  const inspected = extractHabitBadgeEvidence(project, log.events, ['inspection', 'curiosity', 'planning'])
  expect(inspected.inspection).toMatchObject({
    eligible: true,
    signalMessageRefs: [`msg:${inspectMsg.seq}`],
  })
  expect(inspected.facts.messages.find(m => m.ref === `msg:${inspectMsg.seq}`)?.pointedAtModel).toBe(true)
  expect(inspected.curiosity.eligible).toBe(false)

  // Turn 4: genuine how/why question -> triggers Curiosity.
  log.startTurn()
  const curiosityMsg = log.user('How could we make the front wheels turn from the steering wheel? What kind of mechanism works best?')
  log.assistant('A rack-and-pinion gear connects the steering column to both wheel pivots.')
  log.endTurn()

  const curious = extractHabitBadgeEvidence(project, log.events, ['curiosity'])
  expect(curious.curiosity).toMatchObject({
    eligible: true,
    signalMessageRefs: [`msg:${curiosityMsg.seq}`],
  })

  // Turn 5: multi-part coordination ahead of time -> triggers Planning.
  log.startTurn()
  const planMsg = log.user('First let us mount the steering rack in front of the wheels, then connect the column geared to the rack so everything has room to turn.')
  log.stepStart(1)
  log.toolCall('c5', 'bash', { command: 'build' })
  log.toolResult('c5', modelReceipt('4'.repeat(32)))
  log.assistant('Built the rack-and-pinion steering layout in front of the wheels.')
  log.endTurn()

  const planned = extractHabitBadgeEvidence(project, log.events, ['planning'])
  expect(planned.planning).toMatchObject({
    eligible: true,
    signalMessageRefs: [`msg:${planMsg.seq}`],
  })
})

it('distinguishes cross-turn setbacks and stopping points from agent-only retries or unresolved errors', () => {
  const project = tempDir()
  const log = buildLog()

  // Turn 1: agent hits an error but fixes it inside the SAME turn -> NOT a cross-turn setback.
  log.startTurn()
  log.user('Build a hinged clip')
  log.stepStart(1)
  log.toolCall('a1', 'bash')
  log.toolResult('a1', '[exit code: 1] syntax error', { isError: true })
  log.toolCall('a2', 'bash')
  log.toolResult('a2', modelReceipt('a'.repeat(32)))
  log.assistant('Built the clip.')
  log.endTurn()

  const afterOne = extractHabitBadgeEvidence(project, log.events, ['persistence'])
  expect(afterOne.persistence.crossTurnSetbacks).toEqual([])
  expect(afterOne.eligibleKinds).toEqual([])

  // Turn 2: ends with a blocking geometry check -> cross-turn setback once user responds.
  log.startTurn()
  log.user('Make the clip arm thinner')
  log.stepStart(1)
  log.toolCall('a3', 'bash')
  log.toolResult('a3', `${modelReceipt('b'.repeat(32))}RUMI_CHECKS ${JSON.stringify({ ok: false, blocking: ['thin wall'] })}\n`)
  log.assistant('The wall is too thin to print cleanly.')
  log.endTurn()

  // Still unresolved on latest turn -> persistence ineligible.
  expect(extractHabitBadgeEvidence(project, log.events, ['persistence']).eligibleKinds).toEqual([])

  // Turn 3: user responds to fix it, validation_accept passes.
  log.startTurn()
  log.user('Thicken the clip arm back to 2.5 mm and check it again.')
  log.stepStart(1)
  log.toolCall('a4', 'bash')
  log.toolResult('a4', modelReceipt('c'.repeat(32)))
  log.toolCall('a5', 'validation_accept')
  log.toolResult('a5', JSON.stringify({ accepted: true }))
  log.assistant('The revised clip passed validation.')
  log.endTurn()

  // Also simulate a saved print handoff receipt on disk.
  writeFileSync(join(project, '.rumi-print-handoff.json'), JSON.stringify({
    model: 'models/box/model.usda', sourceHash: 'f'.repeat(64), openedAt: '2026-11-27T00:00:00.000Z',
  }))

  const settled = extractHabitBadgeEvidence(project, log.events, ['persistence'])
  expect(settled.persistence.eligible).toBe(true)
  expect(settled.persistence.crossTurnSetbacks).toHaveLength(1)
  expect(settled.persistence.stoppingPoints.map(point => point.kind)).toEqual(['validation-accepted', 'print-handoff'])
})

it('enforces calmed-down repeat pacing and non-overlapping watermarks for Language, Inspection, Curiosity, and Planning', () => {
  const project = tempDir()
  const log = buildLog()

  // Turns 1-2: initial specific build unlocks Language #1 after 2 turns.
  log.startTurn()
  log.user('Make a 60 mm tray with 3 mm walls.')
  log.stepStart(1)
  log.toolCall('l1', 'bash')
  log.toolResult('l1', modelReceipt('1'.repeat(32)))
  log.assistant('Built the tray.')
  log.endTurn()

  log.startTurn()
  log.user('Round the outer corners with a 4 mm bevel and center a 12 mm notch on the front lip.')
  log.stepStart(1)
  log.toolCall('l2', 'bash')
  log.toolResult('l2', modelReceipt('2'.repeat(32)))
  log.assistant('Added the bevel and notch.')
  log.endTurn()

  const firstLangSeq = log.events.at(-1)!.seq
  expect(extractHabitBadgeEvidence(project, log.events, ['language']).language).toMatchObject({
    eligible: true, freshTurns: 2, minTurnsRequired: 2,
  })

  const priorAfterFirst = {
    language: { count: 1, lastEarnedAt: '2026-11-27T00:00:00.000Z', lastSessionTurnEndSeq: firstLangSeq, recentEvidence: ['Specified tray sizes and front notch.'] },
    inspection: { count: 1, lastEarnedAt: '2026-11-27T00:00:00.000Z', lastSessionTurnEndSeq: firstLangSeq, recentEvidence: ['Caught thin wall.'] },
  }

  // Next 5 fresh turns (turns 3..7): Language #2 requires 6 fresh turns, so turns 3..7 stay ineligible!
  for (let i = 1; i <= 5; i += 1) {
    log.startTurn()
    log.user(i === 5
      ? 'The divider wall has a gap and is not attached to the base.'
      : `Add a ${i + 2} mm divider aligned ${i * 5} mm from the left wall.`)
    log.stepStart(1)
    log.toolCall(`r${i}`, 'bash')
    log.toolResult(`r${i}`, modelReceipt(String(i + 2).repeat(32)))
    log.assistant(`Updated step ${i}.`)
    log.endTurn()

    const check = extractHabitBadgeEvidence(project, log.events, ['language', 'inspection'], priorAfterFirst)
    expect(check.language.eligible).toBe(false)
    if (i < 5) expect(check.inspection.eligible).toBe(false)
    else expect(check.inspection.eligible).toBe(true) // 5th fresh turn unlocks Inspection #2!
  }

  // 6th fresh turn after Language #1 watermark: Language #2 now unlocks!
  log.startTurn()
  log.user('Keep the dividers 3 mm thick and add a 2 mm chamfer around the inside floor.')
  log.assistant('Added the chamfer.')
  log.endTurn()

  const secondLang = extractHabitBadgeEvidence(project, log.events, ['language'], priorAfterFirst)
  expect(secondLang.language).toMatchObject({
    eligible: true, freshTurns: 6, minTurnsRequired: 6,
  })

  // After Language #2, Language #3 requires 10 fresh turns (escalating cooldown).
  const priorAfterSecond = {
    language: { count: 2, lastEarnedAt: '2026-11-28T00:00:00.000Z', lastSessionTurnEndSeq: firstLangSeq, recentEvidence: ['Two awards.'] },
  }
  expect(extractHabitBadgeEvidence(project, log.events, ['language'], priorAfterSecond).language).toMatchObject({
    eligible: false, freshTurns: 6, minTurnsRequired: 10,
  })
})

it('validates evaluator citations, sanitizes leaked ref IDs, and skips model calls when ineligible', async () => {
  const project = tempDir()
  const log = buildLog()
  log.startTurn()
  log.user('Hi Rumi')
  log.assistant('Hello!')
  log.endTurn()

  const prepareCall = vi.fn()
  const config = createBadgeReviewConfig(z)({})
  const records: object[] = []

  // Single short turn -> zero LLM calls.
  await expect(reviewHabitBadges({ llm: { prepareCall } }, {
    session: { id: 's1' }, project: { path: project }, turnEndSeq: log.events.at(-1)!.seq,
    events: log.events, unearnedKinds: ['language', 'inspection', 'curiosity', 'planning', 'persistence'],
    signal: new AbortController().signal, recordRequest: async record => { records.push(record) },
  }, config)).resolves.toEqual([])
  expect(prepareCall).not.toHaveBeenCalled()
  expect(records).toEqual([])

  // Add second clear human turn (and a private line that must be redacted from evaluator input).
  log.startTurn()
  log.runtimeContext('internal system data')
  const second = log.user('Make the lid 45 mm wide with a 3 mm snap lip.\nmy api_key is secret123')
  log.assistant('Updated the lid to 45 mm with a snap lip.')
  log.endTurn()

  const firstMsg = log.events.find(e => e.type === 'user/message' && (e.data.source as { kind?: string })?.kind === 'user')!
  const mockPrepare = vi.fn(async (cfg: object) => ({
    config: cfg,
    async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      const payload = JSON.parse((options.messages[0]?.content[0] as { text: string }).text)
      expect(JSON.stringify(payload)).not.toContain('secret123')
      expect(payload.candidateKinds).toEqual(['language'])
      yield {
        type: 'text-delta', index: 0, text: JSON.stringify({
          findings: [
            // Ineligible kind + invalid ref -> dropped.
            { kind: 'inspection', path: 'practice', signals: ['I1'], refs: ['turn:99', 'turn:1'], evidence: 'Spotted flaw.' },
            // Valid language finding, but leaks internal msg: ref -> sanitized to plain child-safe text.
            { kind: 'language', path: 'growth', signals: ['L2', 'L5'], refs: [`msg:${firstMsg.seq}`, `msg:${second.seq}`],
              evidence: 'In msg:4 the user gave exact lid dimensions.' },
          ],
        }),
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }))

  const awards = await reviewHabitBadges({ llm: { prepareCall: mockPrepare } }, {
    session: { id: 's1' }, project: { path: project }, turnEndSeq: log.events.at(-1)!.seq,
    events: log.events, unearnedKinds: ['language', 'inspection', 'curiosity', 'planning', 'persistence'],
    signal: new AbortController().signal, recordRequest: async record => { records.push(record) },
  }, config)

  expect(awards).toEqual([{
    kind: 'language',
    category: 'habit',
    path: 'growth',
    signals: ['L2', 'L5'],
    evidence: 'Used clear, specific details about parts and sizes to guide the design.',
    evidenceRefs: [`msg:${firstMsg.seq}`, `msg:${second.seq}`],
  }])
  expect(records).toHaveLength(1)
})

it('migrates v1 badge databases to v3 without losing mechanical awards and queues scopes independently', () => {
  const dir = tempDir()
  const dbPath = join(dir, 'badges.sqlite')
  const v1 = new DatabaseSync(dbPath)
  try {
    v1.exec(`CREATE TABLE reviews (
      sessionId TEXT NOT NULL, turnEndSeq INTEGER NOT NULL, projectId TEXT NOT NULL,
      targets TEXT NOT NULL, status TEXT NOT NULL, worker TEXT, pid INTEGER,
      PRIMARY KEY (sessionId, turnEndSeq)
    );
    CREATE TABLE awards (
      projectId TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, earnedAt TEXT NOT NULL,
      sessionId TEXT NOT NULL, turnEndSeq INTEGER NOT NULL, detail TEXT NOT NULL,
      PRIMARY KEY (projectId, kind)
    );
    CREATE TABLE requests (
      id INTEGER PRIMARY KEY, sessionId TEXT NOT NULL, turnEndSeq INTEGER NOT NULL, payload TEXT NOT NULL
    );
    PRAGMA application_id=1380074567;
    PRAGMA user_version=1`)
    v1.prepare('INSERT INTO awards VALUES(?,?,?,?,?,?,?)').run(
      'proj-1', 'barrel-hinge', 'award-1', '2026-11-20T00:00:00.000Z', 'sess-1', 5,
      JSON.stringify({ kind: 'barrel-hinge', evidence: 'Alternating knuckles share a pin.', working: false }),
    )
    v1.prepare('INSERT INTO reviews VALUES(?,?,?,?,?,?,?)').run('sess-1', 7, 'proj-1', '[]', 'pending', null, null)
  } finally { v1.close() }

  const store = openBadgeStore(dbPath)
  disposers.push(() => store.close())

  // Existing v1 mechanical award preserved with category='mechanical'.
  expect(store.awards()).toMatchObject([{ id: 'award-1', kind: 'barrel-hinge', category: 'mechanical' }])
  expect(store.earnedKinds('proj-1')).toEqual(['barrel-hinge'])

  // Enqueueing a habit review for the SAME (sessionId, turnEndSeq) does not collide with the migrated mechanical review.
  store.enqueue('proj-1', 'sess-1', 7, { kinds: ['language'] }, 'habit')
  const first = store.take('proj-1')
  expect(first).toMatchObject({ sessionId: 'sess-1', turnEndSeq: 7, scope: 'mechanical' })
  store.commit(first, [])
  const second = store.take('proj-1')
  expect(second).toMatchObject({ sessionId: 'sess-1', turnEndSeq: 7, scope: 'habit' })
  expect(store.commit(second, [{
    kind: 'language', category: 'habit', path: 'practice', signals: ['L1'],
    evidence: 'Described the lid and hinge clearly.', evidenceRefs: ['msg:1', 'msg:3'],
  }])).toMatchObject([{ kind: 'language' }])
  expect(store.earnedKinds('proj-1').sort()).toEqual(['barrel-hinge', 'language'])

  // A later turn in the same project can earn a second Language award (repeatable!).
  store.enqueue('proj-1', 'sess-1', 15, { kinds: ['language'] }, 'habit')
  const third = store.take('proj-1')
  expect(store.commit(third, [{
    kind: 'language', category: 'habit', path: 'growth', signals: ['L2', 'L5'],
    evidence: 'Added exact hinge clearances and wall thicknesses.', evidenceRefs: ['msg:10', 'msg:14'],
  }])).toMatchObject([{ kind: 'language', path: 'growth' }])
  expect(store.awards().filter(a => a.kind === 'language')).toHaveLength(2)
  expect(store.priorHabitAwards('proj-1', 'sess-1').language).toMatchObject({
    count: 2, lastSessionTurnEndSeq: 15,
  })
})

it('migrates v2 badge databases to v3, stores repeatable new habit awards, and hides retired kinds in host collection', async () => {
  const home = tempDir('rumi-habit-v2-')
  const workspace = join(home, 'workspace')
  const projectId = randomUUID()
  const project = join(workspace, projectId)
  mkdirSync(project, { recursive: true })
  const sessionId = randomUUID()
  writeFileSync(join(project, 'project.json'), JSON.stringify({ id: projectId, name: 'Box Kart', type: 'print', sessionIds: [sessionId] }))

  const dbPath = join(home, 'print-studio', 'badges.sqlite')
  mkdirSync(join(home, 'print-studio'), { recursive: true })
  const v2 = new DatabaseSync(dbPath)
  try {
    v2.exec(`CREATE TABLE reviews (
      sessionId TEXT NOT NULL, turnEndSeq INTEGER NOT NULL, scope TEXT NOT NULL DEFAULT 'mechanical',
      projectId TEXT NOT NULL, targets TEXT NOT NULL, status TEXT NOT NULL, worker TEXT, pid INTEGER,
      PRIMARY KEY (sessionId, turnEndSeq, scope)
    );
    CREATE TABLE awards (
      projectId TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, earnedAt TEXT NOT NULL,
      sessionId TEXT NOT NULL, turnEndSeq INTEGER NOT NULL, detail TEXT NOT NULL,
      PRIMARY KEY (projectId, kind)
    );
    CREATE TABLE requests (
      id INTEGER PRIMARY KEY, sessionId TEXT NOT NULL, turnEndSeq INTEGER NOT NULL, payload TEXT NOT NULL
    );
    PRAGMA application_id=1380074567;
    PRAGMA user_version=2`)
    // Legacy retired badge kind stored in an older DB.
    v2.prepare('INSERT INTO awards VALUES(?,?,?,?,?,?,?)').run(
      projectId, 'patience', 'old-retired-1', '2026-11-27T01:00:00.000Z', sessionId, 4,
      JSON.stringify({ kind: 'patience', category: 'habit', path: 'practice', signals: ['P1'], evidence: 'Legacy award.' }),
    )
  } finally { v2.close() }

  const store = openBadgeStore(dbPath)
  store.enqueue(projectId, sessionId, 12, { kinds: ['inspection'] }, 'habit')
  const job = store.take(projectId)
  const inserted = store.commit(job, [{
    kind: 'inspection', category: 'habit', path: 'growth', signals: ['I1', 'I5'],
    evidence: 'Spotted the floating bumper and attached it flush to the chassis.', evidenceRefs: ['msg:8', 'turn:5'],
  }])
  expect(inserted).toMatchObject([{ kind: 'inspection', path: 'growth' }])
  expect(store.priorHabitAwards(projectId, sessionId).inspection).toMatchObject({ count: 1, lastSessionTurnEndSeq: 12 })
  store.close()

  // Host collection omits retired badge kinds without touching SQLite rows.
  let dispose: (() => Promise<void>) | undefined
  const host = createBadgeHost({
    rumiProjectScope: { workspaceRoot: workspace },
    logger: { warn: vi.fn() },
    sessionQuery: { observeSession: vi.fn() },
    on() {},
    async parallel() {},
    effect(fn: () => () => Promise<void>) { dispose = fn() },
  }, { databasePath: dbPath, config: {}, capture: capturePrintBadgeRevisions, review: async () => [], reviewHabits: async () => [] })
  disposers.push(async () => { await dispose?.() })

  expect(host.collection(null).awards.map(a => a.kind)).toEqual(['inspection'])
})

it('queues and announces habit awards alongside mechanical reviews in createBadgeHost', async () => {
  const home = tempDir('rumi-habit-host-')
  const workspace = join(home, 'workspace')
  const projectId = randomUUID()
  const project = join(workspace, projectId)
  mkdirSync(join(project, 'models', 'box'), { recursive: true })
  const sessionId = randomUUID()
  const session = { id: sessionId, header: { id: sessionId, cwd: project } }
  writeFileSync(join(project, 'project.json'), JSON.stringify({ id: projectId, name: 'Treasure Box', type: 'print', sessionIds: [sessionId] }))

  const history: Event[] = []
  let listener: (s: typeof session, e: Event) => void
  const announcements: PrintBadgeEarned[] = []
  let dispose: (() => Promise<void>) | undefined
  const ctx = {
    rumiProjectScope: { workspaceRoot: workspace },
    logger: { warn: vi.fn() },
    sessionQuery: {
      observeSession: async () => ({ header: session.header, inheritedEventCount: 0, events: history.slice(), [Symbol.dispose]() {} }),
    },
    on(_type: string, handle: typeof listener) { listener = handle },
    async parallel(_type: 'rumi/print-badge-earned', event: PrintBadgeEarned) { announcements.push(event) },
    effect(fn: () => () => Promise<void>) { dispose = fn() },
  }

  const reviewHabits = vi.fn(async () => [{
    kind: 'planning', category: 'habit', path: 'practice', signals: ['P1', 'P2'],
    evidence: 'Planned how the lid, hinge, and front latch fit together before building.', evidenceRefs: ['msg:1', 'turn:1'],
  }])
  const host = createBadgeHost(ctx, {
    databasePath: join(home, 'print-studio', 'badges.sqlite'),
    config: {},
    capture: capturePrintBadgeRevisions,
    review: async () => [],
    reviewHabits,
  })
  disposers.push(async () => { await dispose?.() })

  const emit = (type: string, data: Record<string, unknown>) => {
    const event = { type, seq: history.length, data }
    history.push(event)
    listener(session, event)
  }

  emit('turn/start', { turn: 1 })
  emit('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Make a 60 mm treasure box.' }] })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await host.whenIdle()

  expect(reviewHabits).toHaveBeenCalledOnce()
  expect(host.collection(projectId).awards).toMatchObject([{
    kind: 'planning', category: 'habit', projectName: 'Treasure Box',
  }])
  expect(announcements).toMatchObject([{
    projectId, projectName: 'Treasure Box', awards: [{ kind: 'planning', label: 'Planning', category: 'habit' }],
  }])
})

it('falls back to DeepSeek via Baseten or the active session route when DeepSeek API credentials are missing', async () => {
  const project = tempDir()
  const log = buildLog()
  log.events.push({
    type: 'request/header', seq: log.events.length, time: 1_700_000_000_000,
    data: { header: { config: { provider: 'rumi-chatgpt', model: 'gpt-6.2-sol' } } },
  })
  log.startTurn()
  const m1 = log.user('Make a 50 mm wide box with a 3 mm lip on top.')
  log.assistant('Built the box.')
  log.endTurn()
  log.startTurn()
  const m2 = log.user('Keep the base 50 mm wide and add a 12 mm finger notch centered on the front lid.')
  log.assistant('Added the finger notch.')
  log.endTurn()

  const attempted: string[] = []
  const makeError = (code: string) => Object.assign(new Error(code), { code })

  // Case 1: deepseek-official missing credential in stream -> falls back to baseten, handles markdown-fenced JSON.
  const basetenFallback = vi.fn(async (controls: { provider: string; model: string }, _signal: AbortSignal, adjust?: (c: object, m: object) => object) => {
    attempted.push(`${controls.provider}:${controls.model}`)
    const resolved = adjust ? adjust(controls, { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } }) : controls
    return {
      config: resolved,
      async *stream(): AsyncIterable<StreamChunk> {
        if (controls.provider === 'deepseek-official') throw makeError('MISSING_CREDENTIAL')
        yield {
          type: 'text-delta', index: 0, text: `\`\`\`json\n${JSON.stringify({
            findings: [{ kind: 'language', path: 'practice', signals: ['L1', 'L2'], refs: [`msg:${m1.seq}`, `msg:${m2.seq}`],
              evidence: 'Specified exact 50 mm width, 3 mm lip, and a centered 12 mm front finger notch.' }],
          })}\n\`\`\``,
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  })

  const config = createBadgeReviewConfig(z)({})
  const awards = await reviewHabitBadges({ llm: { prepareCall: basetenFallback } }, {
    session: { id: 's-baseten' }, project: { path: project }, turnEndSeq: log.events.at(-1)!.seq,
    events: log.events, unearnedKinds: ['language'], signal: new AbortController().signal,
    recordRequest: async () => {},
  }, config)

  expect(attempted).toEqual([
    'deepseek-official:deepseek-flash',
    'baseten:deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast',
  ])
  expect(awards).toMatchObject([{ kind: 'language', path: 'practice' }])

  // Case 2: deepseek-official missing + baseten unknown model -> falls back to session request/header route.
  const attempted2: string[] = []
  const sessionFallback = vi.fn(async (controls: { provider: string; model: string }, _signal: AbortSignal, adjust?: (c: object, m: object) => object) => {
    attempted2.push(`${controls.provider}:${controls.model}`)
    if (controls.provider === 'baseten') throw makeError('UNKNOWN_MODEL')
    const resolved = adjust ? adjust(controls, { reasoning: { efforts: [{ id: 'low' }] } }) : controls
    return {
      config: resolved,
      async *stream(): AsyncIterable<StreamChunk> {
        if (controls.provider === 'deepseek-official') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL', message: 'no key' } } }
          return
        }
        yield {
          type: 'text-delta', index: 0, text: JSON.stringify({
            findings: [{ kind: 'language', path: 'practice', signals: ['L1', 'L2'], refs: [`msg:${m1.seq}`, `msg:${m2.seq}`],
              evidence: 'Gave exact box width, lip thickness, and centered notch size.' }],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  })

  const awards2 = await reviewHabitBadges({ llm: { prepareCall: sessionFallback } }, {
    session: { id: 's-chatgpt' }, project: { path: project }, turnEndSeq: log.events.at(-1)!.seq,
    events: log.events, unearnedKinds: ['language'], signal: new AbortController().signal,
    recordRequest: async () => {},
  }, config)

  expect(attempted2).toEqual([
    'deepseek-official:deepseek-flash',
    'baseten:deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast',
    'rumi-chatgpt:gpt-6.2-sol',
  ])
  expect(awards2).toMatchObject([{ kind: 'language', path: 'practice' }])
})
