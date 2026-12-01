/** macOS Squirrel.Mac pre-staging, loopback proxy recovery, and native lifecycle logging. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { DesktopUpdateLog } from './update-log.ts'

/** Default timeout for Squirrel.Mac to copy, unpack, and verify the downloaded zip archive. */
export const DEFAULT_MACOS_SQUIRREL_STAGE_TIMEOUT_MS = 120_000

/** Outcome returned by {@link prepareMacOSSquirrelUpdate}. */
export interface MacOSSquirrelStageResult {
  readonly status: 'skipped' | 'already-staged' | 'staged' | 'staged-after-retry'
  readonly attempts: number
  readonly durationMs: number
}

/** Options controlling {@link prepareMacOSSquirrelUpdate}. */
export interface PrepareMacOSSquirrelOptions {
  /** Maximum time to wait for one `nativeUpdater.checkForUpdates()` staging pass. */
  readonly timeoutMs?: number
}

interface NativeMacUpdaterLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
  setFeedURL(options: { url: string; headers?: Record<string, string> }): void
  checkForUpdates(): void
}

interface LocalHttpServerLike {
  readonly listening: boolean
  address(): string | AddressInfo | null
  close(callback?: (error?: Error) => void): unknown
  closeAllConnections?: () => void
}

class MacOSSquirrelStageError extends Error {
  constructor(readonly kind: 'timeout' | 'update-not-available' | 'native-error', message: string) {
    super(message)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isNativeMacUpdater(value: unknown): value is NativeMacUpdaterLike {
  return isRecord(value)
    && typeof value.on === 'function'
    && typeof value.removeListener === 'function'
    && typeof value.setFeedURL === 'function'
    && typeof value.checkForUpdates === 'function'
}

function isLocalHttpServer(value: unknown): value is LocalHttpServerLike {
  return isRecord(value)
    && typeof value.listening === 'boolean'
    && typeof value.address === 'function'
    && typeof value.close === 'function'
}

function formatServerAddress(server: LocalHttpServerLike): string | null {
  try {
    const address = server.address()
    if (address === null) return null
    if (typeof address === 'string') return address
    return `http://${address.address}:${String(address.port)}`
  } catch (_addressError) {
    // A closed or uninitialized server has no inspectable socket address.
    return null
  }
}

function closeServerQuietly(server: unknown, log?: DesktopUpdateLog): void {
  if (!isLocalHttpServer(server)) return
  try { server.closeAllConnections?.() }
  catch (_closeConnectionsError) { /* Connection teardown is best-effort when replacing a stale proxy. */ }
  try {
    server.close((error) => {
      if (error !== undefined) {
        log?.debug('squirrel-proxy', 'previous loopback proxy was already closed', { error: error.message })
      }
    })
  } catch (_closeError) {
    // Calling close on an already-closed server is harmless during cleanup.
  }
}

async function statNonEmptyFile(filePath: string): Promise<number | undefined> {
  try {
    const info = await stat(filePath)
    return info.isFile() && info.size > 0 ? info.size : undefined
  } catch (_statError) {
    // Missing or unreadable candidate paths fall through to any secondary candidate.
    return undefined
  }
}

async function resolveDownloadedZip(
  updaterRecord: Record<string, unknown>,
): Promise<{ readonly path: string; readonly size: number } | undefined> {
  const helper = updaterRecord.downloadedUpdateHelper
  if (!isRecord(helper)) return undefined
  const candidates: string[] = []
  if (typeof helper.file === 'string' && helper.file.length > 0) candidates.push(helper.file)
  if (typeof helper.cacheDirForPendingUpdate === 'string' && isRecord(helper.downloadedFileInfo)
    && typeof helper.downloadedFileInfo.fileName === 'string' && helper.downloadedFileInfo.fileName.length > 0) {
    const pendingPath = join(helper.cacheDirForPendingUpdate, helper.downloadedFileInfo.fileName)
    if (!candidates.includes(pendingPath)) candidates.push(pendingPath)
  }
  for (const candidate of candidates) {
    const size = await statNonEmptyFile(candidate)
    if (size !== undefined) return { path: candidate, size }
  }
  return undefined
}

function constantTimeEquals(received: string | undefined, expected: Buffer): boolean {
  if (received === undefined) return false
  const actual = Buffer.from(received, 'utf8')
  if (actual.byteLength !== expected.byteLength) return false
  return timingSafeEqual(actual, expected)
}

async function startLocalSquirrelProxy(
  zipPath: string,
  zipSize: number,
  nativeUpdater: NativeMacUpdaterLike,
  log?: DesktopUpdateLog,
): Promise<Server> {
  const password = randomBytes(64).toString('base64').replaceAll('/', '_').replaceAll('+', '-')
  const authHeader = `Basic ${Buffer.from(`autoupdater:${password}`, 'ascii').toString('base64')}`
  const expectedAuth = Buffer.from(authHeader, 'utf8')
  const fileUrl = `/${randomBytes(64).toString('hex')}.zip`

  const server = createServer()
  server.on('error', (error) => {
    log?.warn('squirrel-proxy', 'loopback proxy error', { error: error.message })
  })

  const getServerUrl = (): string => {
    const address = server.address()
    if (address === null) throw new Error('macOS Squirrel loopback proxy has no bound address')
    if (typeof address === 'string') return address
    return `http://127.0.0.1:${String(address.port)}`
  }

  server.on('request', (request, response) => {
    const requestUrl = request.url ?? ''
    if (requestUrl === '/') {
      if (!constantTimeEquals(request.headers.authorization, expectedAuth)) {
        response.statusCode = 401
        response.statusMessage = 'Invalid Authentication Credentials'
        response.end()
        log?.warn('squirrel-proxy', 'rejected unauthorized feed request')
        return
      }
      const payload = Buffer.from(JSON.stringify({ url: `${getServerUrl()}${fileUrl}` }), 'utf8')
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': payload.byteLength })
      response.end(payload)
      log?.info('squirrel-proxy', 'served feed metadata to Squirrel.Mac')
      return
    }
    if (requestUrl !== fileUrl && !requestUrl.startsWith(`${fileUrl}?`)) {
      log?.warn('squirrel-proxy', 'rejected unexpected proxy path', { method: request.method ?? 'GET' })
      response.writeHead(404)
      response.end()
      return
    }
    log?.info('squirrel-proxy', 'streaming verified zip archive to Squirrel.Mac', { sizeBytes: zipSize })
    const readStream = createReadStream(zipPath)
    readStream.on('error', (error) => {
      log?.error('squirrel-proxy', 'failed to stream downloaded zip to Squirrel.Mac', { error: error.message })
      if (!response.writableEnded) response.destroy(error)
    })
    response.on('close', () => {
      if (!response.writableEnded) readStream.destroy()
    })
    response.on('finish', () => {
      log?.info('squirrel-proxy', 'finished streaming zip archive to Squirrel.Mac', { sizeBytes: zipSize })
    })
    response.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': zipSize,
    })
    readStream.pipe(response)
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })

  const serverUrl = getServerUrl()
  try {
    nativeUpdater.setFeedURL({
      url: serverUrl,
      headers: {
        'Cache-Control': 'no-cache',
        Authorization: authHeader,
      },
    })
  } catch (error) {
    closeServerQuietly(server, log)
    throw error
  }
  log?.info('squirrel-proxy', 'started fresh Squirrel.Mac loopback proxy', { url: serverUrl, sizeBytes: zipSize })
  return server
}

function awaitSquirrelDownload(nativeUpdater: NativeMacUpdaterLike, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      nativeUpdater.removeListener('update-downloaded', onDownloaded)
      nativeUpdater.removeListener('update-not-available', onNotAvailable)
      nativeUpdater.removeListener('error', onError)
    }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      if (error === undefined) resolve()
      else reject(error)
    }
    const onDownloaded = (): void => { finish() }
    const onNotAvailable = (): void => {
      finish(new MacOSSquirrelStageError(
        'update-not-available',
        'macOS Squirrel reported no update available from the local staging proxy',
      ))
    }
    const onError = (error: unknown): void => {
      const message = error instanceof Error ? error.message : String(error)
      finish(new MacOSSquirrelStageError('native-error', message))
    }
    const timer = setTimeout(() => {
      finish(new MacOSSquirrelStageError(
        'timeout',
        `macOS Squirrel update staging timed out after ${String(timeoutMs)}ms`,
      ))
    }, timeoutMs)
    timer.unref()

    nativeUpdater.on('update-downloaded', onDownloaded)
    nativeUpdater.on('update-not-available', onNotAvailable)
    nativeUpdater.on('error', onError)

    try {
      nativeUpdater.checkForUpdates()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      finish(new MacOSSquirrelStageError('native-error', message))
    }
  })
}

/**
 * Attach diagnostic listeners to Electron's native macOS `autoUpdater` inside `MacUpdater`.
 * @param updater - Process updater instance (`AppUpdater` or test double).
 * @param log - Persistent updater log sink.
 * @returns Disposer that detaches every added native listener.
 */
export function attachMacOSNativeUpdaterLogging(updater: unknown, log: DesktopUpdateLog): () => void {
  if (!isRecord(updater) || !isNativeMacUpdater(updater.nativeUpdater)) return () => {}
  const nativeUpdater = updater.nativeUpdater
  const onChecking = (): void => { log.info('squirrel', 'nativeUpdater checking-for-update') }
  const onAvailable = (): void => { log.info('squirrel', 'nativeUpdater update-available') }
  const onNotAvailable = (): void => { log.warn('squirrel', 'nativeUpdater update-not-available') }
  const onDownloaded = (_event: unknown, _releaseNotes: unknown, releaseName: unknown): void => {
    log.info('squirrel', 'nativeUpdater update-downloaded', {
      releaseName: typeof releaseName === 'string' ? releaseName : null,
    })
  }
  const onBeforeQuit = (): void => { log.info('squirrel', 'nativeUpdater before-quit-for-update') }
  const onError = (error: unknown): void => {
    log.error('squirrel', 'nativeUpdater error', {
      error: error instanceof Error ? error.message : String(error),
    })
  }

  nativeUpdater.on('checking-for-update', onChecking)
  nativeUpdater.on('update-available', onAvailable)
  nativeUpdater.on('update-not-available', onNotAvailable)
  nativeUpdater.on('update-downloaded', onDownloaded)
  nativeUpdater.on('before-quit-for-update', onBeforeQuit)
  nativeUpdater.on('error', onError)

  return () => {
    nativeUpdater.removeListener('checking-for-update', onChecking)
    nativeUpdater.removeListener('update-available', onAvailable)
    nativeUpdater.removeListener('update-not-available', onNotAvailable)
    nativeUpdater.removeListener('update-downloaded', onDownloaded)
    nativeUpdater.removeListener('before-quit-for-update', onBeforeQuit)
    nativeUpdater.removeListener('error', onError)
  }
}

/**
 * Stage the downloaded archive into macOS Squirrel.Mac before shutting down the Host.
 * If `MacUpdater`'s local proxy is missing, closed, or fails on the first check, rebuilds a fresh
 * loopback proxy from the verified cached archive and retries once before surfacing an error.
 * @param updater - Process updater instance (`MacUpdater` on macOS; other implementations are no-ops).
 * @param log - Optional persistent updater log sink.
 * @param options - Optional staging timeout override.
 * @returns Staging outcome and attempt count.
 */
export async function prepareMacOSSquirrelUpdate(
  updater: unknown,
  log?: DesktopUpdateLog,
  options?: PrepareMacOSSquirrelOptions,
): Promise<MacOSSquirrelStageResult> {
  if (!isRecord(updater) || !isNativeMacUpdater(updater.nativeUpdater)) {
    return { status: 'skipped', attempts: 0, durationMs: 0 }
  }
  const nativeUpdater = updater.nativeUpdater
  if (updater.squirrelDownloadedUpdate === true) {
    log?.info('squirrel', 'macOS update is already staged in Squirrel.Mac')
    return { status: 'already-staged', attempts: 0, durationMs: 0 }
  }

  const startedAt = Date.now()
  const timeoutMs = options?.timeoutMs ?? DEFAULT_MACOS_SQUIRREL_STAGE_TIMEOUT_MS
  const existingServer = updater.server
  const serverListening = isLocalHttpServer(existingServer) && existingServer.listening
  const downloadedZip = await resolveDownloadedZip(updater)

  log?.info('squirrel', 'pre-staging macOS update in Squirrel.Mac', {
    serverListening,
    serverAddress: isLocalHttpServer(existingServer) ? formatServerAddress(existingServer) : null,
    hasArchive: downloadedZip !== undefined,
    archiveBytes: downloadedZip?.size ?? null,
  })

  if (!serverListening) {
    if (downloadedZip === undefined) {
      const error = new Error('macOS Squirrel staging failed: local proxy is closed and downloaded archive is missing')
      log?.error('squirrel', error.message)
      throw error
    }
    closeServerQuietly(existingServer, log)
    updater.server = await startLocalSquirrelProxy(downloadedZip.path, downloadedZip.size, nativeUpdater, log)
  }

  try {
    await awaitSquirrelDownload(nativeUpdater, timeoutMs)
    updater.squirrelDownloadedUpdate = true
    closeServerQuietly(updater.server, log)
    updater.server = undefined
    const durationMs = Date.now() - startedAt
    log?.info('squirrel', 'macOS Squirrel pre-staging succeeded', { attempt: 1, durationMs })
    return { status: 'staged', attempts: 1, durationMs }
  } catch (firstError) {
    const firstMessage = firstError instanceof Error ? firstError.message : String(firstError)
    log?.warn('squirrel', 'macOS Squirrel pre-staging attempt 1 failed', {
      error: firstMessage,
      durationMs: Date.now() - startedAt,
    })
    if (firstError instanceof MacOSSquirrelStageError && firstError.kind === 'timeout') throw firstError

    const archive = downloadedZip ?? await resolveDownloadedZip(updater)
    if (archive === undefined) {
      log?.error('squirrel', 'cannot rebuild loopback proxy after attempt 1 failure: archive missing')
      throw firstError
    }

    log?.info('squirrel', 'rebuilding loopback proxy and retrying macOS Squirrel pre-staging', {
      archiveBytes: archive.size,
    })
    closeServerQuietly(updater.server, log)
    updater.server = await startLocalSquirrelProxy(archive.path, archive.size, nativeUpdater, log)

    try {
      await awaitSquirrelDownload(nativeUpdater, timeoutMs)
      updater.squirrelDownloadedUpdate = true
      closeServerQuietly(updater.server, log)
      updater.server = undefined
      const durationMs = Date.now() - startedAt
      log?.info('squirrel', 'macOS Squirrel pre-staging succeeded on retry', { attempt: 2, durationMs })
      return { status: 'staged-after-retry', attempts: 2, durationMs }
    } catch (retryError) {
      log?.error('squirrel', 'macOS Squirrel pre-staging failed after retry', {
        error: retryError instanceof Error ? retryError.message : String(retryError),
        durationMs: Date.now() - startedAt,
      })
      throw retryError
    }
  }
}
