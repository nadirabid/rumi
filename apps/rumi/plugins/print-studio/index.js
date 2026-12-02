/**
 * Print Studio — host half.
 *
 * Detects Bambu Studio and the configured Bambu printer, exposes the result
 * to the Print Studio card and to `print_studio_status`, and ships the
 * `print-studio-setup` skill that walks an adult through whatever is missing.
 * Preview tools publish session-owned meshes to the existing right sidebar.
 *
 * @module @rumi/print-studio
 */

import { readFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { homedir } from 'node:os'
import z from '@deepseek-ai/schemastery'
import * as skillFilesystem from '@deepseek-ai/dsh-skill-filesystem'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createDeveloperMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  MODELS, detectSlicer, discoverPrinters, mqttAuthorized, printStudioNextSteps, reachable, readPrinterConfig, text, writePrinterConfig,
} from './printer/probe.js'
import { loginMessageToken, accessCodeFor, devices as cloudDevices } from './printer/cloud.js'
import { createAppSetup } from './printer/app-setup.js'
import { readPrinterStatus } from './printer/monitor.js'
import { applyCad } from './cad/host.js'
import { registerLegacyCadMigration } from './cad/legacy-migration.js'
import { applySkillReminders, createProjectSkillReviewStore, skillReviewDomain } from './skill-reminders.js'
import { createBadgeReviewConfig, capturePrintBadgeRevisions, reviewPrintBadges } from './badges/review.js'
import { reviewHabitBadges } from './badges/review-habits.js'
import { createBadgeHost } from './badges/host.js'
import { json, readJson } from './http.js'
import { registerRegionAudits } from './viewer/region-audit.js'
import { applyViewer } from './viewer/host.js'
import { applyContextRetention } from './viewer/context-retention.js'
import * as analogWorkflow from './viewer/analog/workflow.js'
import * as mechanicalWorkflow from './bullet/workflow.js'

/** The plugin row id, also the card identity. */
export const name = 'print-studio'

/** Print Studio diagnostics, validation policy, and app-owned storage paths. */
export const Config = z.object({
  badgeReview: createBadgeReviewConfig(z),
  badgeDatabase: z.string().min(1).default(join(process.env.DSH_RUMI_HOME || join(homedir(), '.rumi'), 'print-studio', 'badges.sqlite')),
  appDownloadTimeoutSeconds: z.number().step(1).min(30).max(3600).default(900),
  appDownloadRetries: z.number().step(1).min(0).max(5).default(2),
  cadExecutable: z.string().default(''),
  cadHome: z.string().default(process.env.DSH_RUMI_HOME || join(homedir(), '.rumi')),
  // Retained for existing saved profiles; unused by the build123d CAD workflow.
  blenderExecutable: z.string().default(''),
  bulletExecutable: z.string().default(''),
  blenderHome: z.string().default(process.env.DSH_RUMI_HOME || join(homedir(), '.rumi')),
  validationStateDirectory: z.string().min(1).default(join(process.env.DSH_RUMI_HOME || join(homedir(), '.rumi'), 'validation')),
  // Retained for existing profiles; validation tools never schedule repair turns.
  validationRepairAttempts: z.number().step(1).min(0).max(10).default(5),
  validationTimeoutMs: z.number().step(1).min(1000).max(300000).default(60000),
  mechanicsTimeoutMs: z.number().step(1).min(1000).max(600000).default(600000),
  mechanics: z.object({
    maxTotalSteps: z.number().step(1).min(1000).max(10000000).default(2000000),
    retentionWorkers: z.number().step(1).min(1).max(16).default(8),
    gravityMps2: z.tuple([z.number().min(-20).max(20), z.number().min(-20).max(20), z.number().min(-20).max(20)]).default([0, 0, -9.81]),
    friction: z.number().min(0).max(1).default(0.2),
    movementSampleDegrees: z.number().min(1).max(90).default(30),
    movementSampleMm: z.number().min(0.1).max(10).default(2),
    assemblySampleMm: z.number().min(0.01).max(2).default(0.2),
    assemblySampleDegrees: z.number().min(0.5).max(45).default(5),
    timeStepSeconds: z.number().min(0.0001).max(0.001).default(0.00025),
    iterations: z.number().step(1).min(10).max(100).default(40),
    restDurationSeconds: z.number().min(0.01).max(0.1).default(0.02),
    retentionDurationSeconds: z.number().min(0.02).max(0.2).default(0.05),
    probeDurationSeconds: z.number().min(0.1).max(2).default(0.25),
    densityKgM3: z.number().min(100).max(20000).default(1250),
    forceN: z.number().min(0.001).max(10).default(1),
    torqueNm: z.number().min(0.000001).max(1).default(0.05),
    linearToleranceMm: z.number().min(0.01).max(2).default(0.5),
    angularToleranceDegrees: z.number().min(0.1).max(10).default(5),
    initialPenetrationMm: z.number().min(0.001).max(1).default(0.15),
    maxPenetrationMm: z.number().min(0.001).max(1).default(0.45),
    retentionTravelMm: z.number().min(0.1).max(10).default(2),
    retentionTiltDegrees: z.number().min(1).max(45).default(15),
  }).default({}),
  validation: z.object({
    minimumThicknessMm: z.number().min(0.01).max(10).default(1),
    degenerateThreshold: z.number().min(0.000000001).max(0.1).default(0.000001),
    overhangDegrees: z.number().min(1).max(89).default(45),
    sharpDegrees: z.number().min(1).max(180).default(160),
    distortionDegrees: z.number().min(1).max(89).default(45),
    minimumClearanceMm: z.number().min(0).max(2).default(0.2),
  }).default({}),
  printProfile: z.object({
    printer: z.string().min(1).default('bambu-h2d'),
    material: z.string().min(1).default('PLA'),
    nozzleMm: z.number().min(0.2).max(1.2).default(0.4),
    targetSnapForceN: z.number().min(5).max(80).default(20),
    maxSnapForceN: z.number().min(10).max(120).default(35),
  }).default({}),
  printLayout: z.object({
    gap: z.number().min(0).max(50).default(5),
    volume: z.object({ x: z.number().min(1).max(2000).default(300), y: z.number().min(1).max(2000).default(320), z: z.number().min(1).max(2000).default(320) }).default({}),
  }).default({}),
  skillReminders: z.object({
    enabled: z.boolean().default(true),
    credential: z.string().min(1).default('BASETEN_API_KEY'),
    everySteps: z.number().step(1).min(1).max(2).default(1),
    timeoutMs: z.number().step(1).min(100).max(10000).default(2000),
    maxTextChars: z.number().step(1).min(256).max(16000).default(4000),
    maxModels: z.number().step(1).min(1).max(64).default(16),
    threshold: z.number().min(0.5).max(1).default(0.8),
  }).default({}),
  shapeRibbon: z.object({
    enabled: z.boolean().default(true),
    provider: z.string().min(1).default('rumi-chatgpt'),
    model: z.string().min(1).default('gpt-6.2-sol'),
    fallbackProvider: z.string().min(1).default('baseten'),
    fallbackModel: z.string().min(1).default('deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast'),
    debounceMs: z.number().step(1).min(50).max(2000).default(450),
    wordStride: z.number().step(1).min(2).max(20).default(10),
    timeoutMs: z.number().step(1).min(1000).max(20000).default(12000),
    maxCards: z.number().step(1).min(2).max(6).default(5),
    maxOutputTokens: z.number().step(1).min(128).max(4096).default(2200),
  }).default({}),
  viewerLoadTimeoutMs: z.number().step(1).min(1).max(25000).default(8000),
  viewerDiagnosticsDirectory: z.string().default(join(homedir(), '.rumi', 'viewer-logs')),
})

/** Services this host half reaches. */
export const inject = ['connection', 'tools', 'credentials', 'fs', 'workingDirectory', 'sessionQuery', 'attachments', 'agents', 'sessionProjections', 'storageDomain', 'rumiProjectScope']

const ROUTE = '/api/print-studio'
const SKILL_NAME = 'print-studio-setup'
const ACCESS_CODE = credentialRef('BAMBU_LAN_ACCESS_CODE')
const CLOUD_TOKEN = credentialRef('BAMBU_CLOUD_ACCESS_TOKEN')

/** Read the Bambu Cloud token without exposing it. */
async function readCloudToken(ctx) {
  try {
    return (await ctx.credentials.resolve(CLOUD_TOKEN))?.value ?? null
  } catch {
    return null
  }
}

/** Fetch the bound printer's access code and keep the account token. */
async function adoptCloud(ctx, token) {
  const devices = await cloudDevices(token)
  const printer = readPrinterConfig()
  const match = accessCodeFor(devices, printer.serial ?? '')
  if (match === null) throw new Error('Bambu Cloud: no bound printer with an access code')
  await ctx.credentials.set(ACCESS_CODE, match.code)
  await ctx.credentials.set(CLOUD_TOKEN, token)
  return match
}

/** Resolve the stored LAN access code without exposing it to the caller. */
async function readAccessCode(ctx) {
  try {
    return (await ctx.credentials.resolve(ACCESS_CODE))?.value ?? null
  } catch {
    return null
  }
}

/**
 * Read the complete setup status.
 * @param {object} ctx - host context with credentials.
 * @returns {Promise<object>}
 */
export async function collectStatus(ctx, options = {}) {
  const slicer = detectSlicer()
  let printer = readPrinterConfig()
  const discovered = await discoverPrinters()
  const match = printer.serial === null ? undefined : discovered.find(entry => entry.serial === printer.serial)
  if (printer.host === null && discovered.length === 1) {
    const found = discovered[0]
    printer = { model: found.model ?? 'H2D', host: found.ip, serial: found.serial }
    writePrinterConfig(printer)
  } else if (match !== undefined && match.ip !== printer.host) {
    printer = { ...printer, host: match.ip }
    writePrinterConfig(printer)
  }
  const accessCode = await readAccessCode(ctx)
  const cloudToken = await readCloudToken(ctx)
  const reach = printer.host === null
    ? { mqtt: false, ftps: false }
    : {
      mqtt: accessCode === null ? false : await mqttAuthorized(printer.host, accessCode),
      ftps: await reachable(printer.host, 990),
    }
  const current = discovered.find(entry => entry.serial === printer.serial)
  const profilesReady = printer.model !== 'H2D' || slicer.profiles.h2d
  const ready = slicer.found && profilesReady && printer.host !== null
    && printer.serial !== null && accessCode !== null && reach.mqtt
  const status = {
    ready,
    slicer,
    printer: {
      ...printer,
      name: current?.name ?? null,
      mode: current?.mode ?? null,
      hasAccessCode: accessCode !== null,
      reachable: reach,
    },
    discovered,
    cloud: { signedIn: cloudToken !== null },
    skills: [SKILL_NAME],
    nextSteps: [],
  }
  status.nextSteps = printStudioNextSteps(status)
  return status
}

/**
 * Resolve this package's `skills/` directory on disk, mapping packaged `app.asar`
 * paths to their unpacked sibling so skill references remain readable outside ASAR.
 * @param {string} [base] - Package root directory.
 * @returns {string} On-disk skills directory path.
 */
export function resolveSkillsDirectory(base = import.meta.dirname) {
  return join(base, 'skills').replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
}

/**
 * Publish this package's `skills/` directory as a skill provider.
 *
 * The stock provider keeps `includeDefaultRoots` off so this instance serves
 * only the files below, and a distinct `providerName` keeps it from colliding
 * with the profile's own provider. Mounting it as a child plugin ties the
 * provider's lifetime to this one.
 */
function mountSkills(ctx) {
  ctx.plugin(skillFilesystem, {
    providerName: 'rumi-print-studio',
    includeDefaultRoots: false,
    customSkillDirs: [resolveSkillsDirectory()],
  })
}

/**
 * What a 3D-printing project adds to the instructions every project carries.
 *
 * The template next to this file becomes part of the project's `AGENTS.md` at
 * creation, beside the frame Rumi's own plugin writes, so a Session starts
 * knowing which project it is in and what the print plugin provides.
 */
const PRINT_TYPE = {
  id: 'print',
  label: '3D printing',
  isDefault: true,
  templates: [join(import.meta.dirname, 'AGENTS_TEMPLATE.md')],
}

/**
 * Register the status tool, the card routes, and the setup skill.
 * @param {object} ctx - host plugin context.
 * @param {object} config - Resolved plugin configuration.
 * @returns {Promise<void>} Resolves after registering request context and Print Studio capabilities.
 */
export async function apply(ctx, config) {
  await applyContextRetention(ctx, createDeveloperMessage)
  ctx.plugin(analogWorkflow)
  ctx.plugin(mechanicalWorkflow)
  const checkNamedRegions = registerRegionAudits(ctx)
  const checkLegacyCad = registerLegacyCadMigration(ctx, PRINT_TYPE.templates[0])
  applyViewer(ctx, defineTool, config.viewerDiagnosticsDirectory, config.viewerLoadTimeoutMs, config)
  applyCad(ctx, defineTool, config)
  const legacySkillReviews = await ctx.storageDomain.open(skillReviewDomain).catch(() => {
    ctx.logger.warn('Print Studio could not open the earlier Bison review records for import.')
    return undefined
  })
  const skillReviews = createProjectSkillReviewStore(root => ctx.rumiProjectScope.diagnosticsDirectory(root), legacySkillReviews)
  applySkillReminders(ctx, config.skillReminders,
    async () => (await ctx.credentials.resolve(credentialRef(config.skillReminders.credential)))?.value,
    createUserMessage, skillReviews)
  // A project-type plugin contributes; it does not own the creation flow.
  ctx.inject(['rumiProjectTypes'], (scoped) => {
    scoped.effect(() => scoped.rumiProjectTypes.register({
      ...PRINT_TYPE,
      onOpen: (project) => {
        checkNamedRegions(project)
        checkLegacyCad(project)
      },
    }), 'print-studio: project type')
  })
  const register = (path, methods, fetch) => {
    ctx.effect(() => ctx.connection.fetch.register({
      path: `${ROUTE}${path}`,
      methods,
      requestBody: 'buffered',
      fetch,
    }), `print-studio: ${ROUTE}${path}`)
  }

  ctx.inject(['rumiProjectScope', 'llm'], scoped => {
    const badges = createBadgeHost(scoped, {
      databasePath: config.badgeDatabase, config: config.badgeReview,
      capture: capturePrintBadgeRevisions, review: reviewPrintBadges, reviewHabits: reviewHabitBadges,
    })
    scoped.effect(() => scoped.connection.fetch.register({
      path: ROUTE + '/badges/events', methods: ['GET'], requestBody: 'buffered',
      fetch: async (request) => badges.subscribe(request),
    }), 'print-studio: badge events')
    for (const [suffix, method, action] of [['/badges', 'GET', 'collection'], ['/badges/retry', 'POST', 'retry']]) {
      scoped.effect(() => scoped.connection.fetch.register({
        path: ROUTE + suffix, methods: [method], requestBody: 'buffered',
        async fetch(request) {
          const projectId = new URL(request.url).searchParams.get('projectId')
          if (projectId !== null && !badges.knownProject(projectId)) return json({ error: 'project_not_found' }, 404)
          return json(badges[action](projectId))
        },
      }), `print-studio: ${suffix}`)
    }
  })

  const setup = createAppSetup({ downloadTimeoutSeconds: config.appDownloadTimeoutSeconds, downloadRetries: config.appDownloadRetries })
  ctx.effect(() => () => setup.dispose(), 'print-studio: Bambu Studio setup')
  register('/assets/mujoco.wasm', ['GET'], async () => {
    try {
      const bytes = await readFile(join(import.meta.dirname, 'lib', 'assets', 'mujoco.wasm'))
      return new Response(bytes, {
        headers: {
          'content-type': 'application/wasm',
          'cache-control': 'public, max-age=31536000, immutable',
        },
      })
    } catch (_missing) {
      return new Response('MuJoCo WASM asset not found', { status: 404 })
    }
  })
  register('/studio/status', ['GET'], async () => json(setup.status()))
  register('/studio/install', ['POST'], async () => {
    setup.start()
    return json(setup.status(), 202)
  })

  register('/status', ['GET'], async (request) => {
    const refresh = new URL(request.url).searchParams.get('refresh') === '1'
    return json(await collectStatus(ctx, { refresh }))
  })

  register('/print/status', ['GET'], async () => {
    const printer = readPrinterConfig()
    const accessCode = await readAccessCode(ctx)
    if (printer.host === null || printer.serial === null) return json({ error: 'print-studio: no printer has been discovered' }, 400)
    if (accessCode === null) return json({ error: 'print-studio: the printer access code is not stored' }, 400)
    try {
      return json(await readPrinterStatus({ host: printer.host, serial: printer.serial, accessCode }))
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 502)
    }
  })

  register('/config', ['POST'], async (request) => {
    const body = await readJson(request)
    const current = readPrinterConfig()
    const model = text(body.model) ?? current.model
    const host = text(body.host) ?? current.host
    const serial = text(body.serial) ?? current.serial
    const accessCode = text(body.accessCode)
    if (!MODELS.includes(model)) return json({ error: `print-studio: unknown printer model ${model}` }, 400)
    if (host === null || serial === null) return json({ error: 'print-studio: no printer has been discovered yet' }, 400)
    if (!/^[A-Za-z0-9.-]+$/.test(host)) return json({ error: 'print-studio: printer address must be an IP address or hostname' }, 400)
    if (!/^[A-Za-z0-9]+$/.test(serial)) return json({ error: 'print-studio: printer serial must be letters and digits' }, 400)
    try {
      if (accessCode !== null) await ctx.credentials.set(ACCESS_CODE, accessCode)
    } catch (error) {
      return json({ error: `print-studio: could not store the access code: ${error instanceof Error ? error.message : String(error)}` }, 500)
    }
    writePrinterConfig({ model, host, serial })
    return json(await collectStatus(ctx))
  })

  register('/cloud/refresh', ['POST'], async () => {
    const token = await readCloudToken(ctx)
    if (token === null) return json({ error: 'print-studio: not signed in' }, 400)
    try {
      await adoptCloud(ctx, token)
      return json(await collectStatus(ctx))
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 502)
    }
  })

  register('/cloud/complete', ['POST'], async (request) => {
    const body = await readJson(request)
    try {
      const token = await loginMessageToken(body.message)
      await adoptCloud(ctx, token)
      return json(await collectStatus(ctx))
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 502)
    }
  })

  register('/cloud/signout', ['POST'], async () => {
    await ctx.credentials.unset(CLOUD_TOKEN)
    return json(await collectStatus(ctx))
  })

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'print_studio_status',
    description: 'Report Print Studio setup: the installed Bambu Studio and H2D profiles, the configured Bambu printer, LAN reachability, and the next setup step. Call this before guiding anyone through 3D printing setup.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    timeoutMs: 20_000,
    execute: async () => JSON.stringify(await collectStatus(ctx), undefined, 2),
  })), 'print-studio: status tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'print_studio_progress',
    description: 'Read the live print state, progress, layers, remaining time, temperatures, AMS trays, and errors from the configured Bambu printer.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    timeoutMs: 15_000,
    execute: async () => {
      const printer = readPrinterConfig()
      const accessCode = await readAccessCode(ctx)
      if (printer.host === null || printer.serial === null || accessCode === null) throw new Error('Print Studio has no configured printer')
      return JSON.stringify(await readPrinterStatus({ host: printer.host, serial: printer.serial, accessCode }), undefined, 2)
    },
  })), 'print-studio: progress tool')

  mountSkills(ctx)
}
