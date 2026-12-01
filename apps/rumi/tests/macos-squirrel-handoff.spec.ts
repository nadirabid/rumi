import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachMacOSNativeUpdaterLogging, prepareMacOSSquirrelUpdate } from '../src/macos-squirrel-handoff.ts'
import { DesktopUpdateLog } from '../src/update-log.ts'

const directories: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'rumi-squirrel-'))
  directories.push(directory)
  return directory
}

async function listeningServer(): Promise<Server> {
  const server = createServer((_request, response) => { response.end('ok') })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  return server
}

function fakeNativeUpdater(onCheck: (emitter: EventEmitter, feed: { url: string; headers?: Record<string, string> } | undefined, attempt: number) => void) {
  const emitter = new EventEmitter()
  let feed: { url: string; headers?: Record<string, string> } | undefined
  let attempts = 0
  const setFeedURL = vi.fn((options: { url: string; headers?: Record<string, string> }) => { feed = options })
  const checkForUpdates = vi.fn(() => {
    attempts++
    queueMicrotask(() => { onCheck(emitter, feed, attempts) })
  })
  return Object.assign(emitter, { setFeedURL, checkForUpdates, currentFeed: () => feed })
}

describe('macos-squirrel-handoff', () => {
  it('returns skipped for non-MacUpdater instances and already-staged when Squirrel already downloaded', async () => {
    expect(await prepareMacOSSquirrelUpdate({})).toMatchObject({ status: 'skipped', attempts: 0 })

    const nativeUpdater = fakeNativeUpdater(() => {})
    const result = await prepareMacOSSquirrelUpdate({
      nativeUpdater,
      squirrelDownloadedUpdate: true,
    })
    expect(result).toMatchObject({ status: 'already-staged', attempts: 0 })
    expect(nativeUpdater.checkForUpdates).not.toHaveBeenCalled()
  })

  it('pre-stages through an active existing proxy, sets squirrelDownloadedUpdate, and closes the proxy', async () => {
    const server = await listeningServer()
    const nativeUpdater = fakeNativeUpdater((emitter) => {
      emitter.emit('update-downloaded', {}, '', '0.2.3-alpha.1.20261130.4')
    })
    const updater: Record<string, unknown> = {
      nativeUpdater,
      squirrelDownloadedUpdate: false,
      server,
    }
    const result = await prepareMacOSSquirrelUpdate(updater)
    expect(result).toMatchObject({ status: 'staged', attempts: 1 })
    expect(updater.squirrelDownloadedUpdate).toBe(true)
    expect(updater.server).toBeUndefined()
    expect(server.listening).toBe(false)
    expect(nativeUpdater.setFeedURL).not.toHaveBeenCalled()
  })

  it('rebuilds an authenticated loopback proxy when the existing proxy is closed and serves the verified zip bytes', async () => {
    const directory = tempDir()
    const zipPath = join(directory, 'Rumi-update.zip')
    const zipBytes = Buffer.from('PK\x03\x04fake-rumi-archive-payload')
    writeFileSync(zipPath, zipBytes)

    const closedServer = createServer()
    const nativeUpdater = fakeNativeUpdater((emitter, feed) => {
      void (async () => {
        if (feed === undefined) throw new Error('missing feed')
        const unauthorized = await fetch(feed.url)
        expect(unauthorized.status).toBe(401)
        const metadata = await fetch(feed.url, { headers: feed.headers })
        expect(metadata.status).toBe(200)
        const body = await metadata.json() as { url: string }
        const zipResponse = await fetch(body.url)
        expect(zipResponse.status).toBe(200)
        expect(zipResponse.headers.get('content-length')).toBe(String(zipBytes.byteLength))
        expect(Buffer.from(await zipResponse.arrayBuffer())).toEqual(zipBytes)
        emitter.emit('update-downloaded')
      })().catch((error: unknown) => {
        emitter.emit('error', error instanceof Error ? error : new Error(String(error)))
      })
    })
    const updater: Record<string, unknown> = {
      nativeUpdater,
      squirrelDownloadedUpdate: false,
      server: closedServer,
      downloadedUpdateHelper: { file: zipPath },
    }
    const log = new DesktopUpdateLog(directory)
    const result = await prepareMacOSSquirrelUpdate(updater, log)
    expect(result).toMatchObject({ status: 'staged', attempts: 1 })
    expect(nativeUpdater.setFeedURL).toHaveBeenCalledOnce()
    expect(updater.squirrelDownloadedUpdate).toBe(true)
    const text = readFileSync(join(directory, 'update.log'), 'utf8')
    expect(text).toContain('started fresh Squirrel.Mac loopback proxy')
    expect(text).toContain('streaming verified zip archive to Squirrel.Mac')
    expect(text).toContain('macOS Squirrel pre-staging succeeded')
  })

  it('recovers from an attempt 1 Squirrel error by rebuilding the loopback proxy and retrying once', async () => {
    const directory = tempDir()
    const zipPath = join(directory, 'Rumi-retry.zip')
    writeFileSync(zipPath, Buffer.from('PK\x03\x04retry-archive'))
    const staleServer = await listeningServer()

    const nativeUpdater = fakeNativeUpdater((emitter, feed, attempt) => {
      if (attempt === 1) {
        emitter.emit('error', new Error('Could not connect to the server.'))
        return
      }
      expect(feed?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
      emitter.emit('update-downloaded')
    })
    const updater: Record<string, unknown> = {
      nativeUpdater,
      squirrelDownloadedUpdate: false,
      server: staleServer,
      downloadedUpdateHelper: { file: zipPath },
    }
    const result = await prepareMacOSSquirrelUpdate(updater)
    expect(result).toMatchObject({ status: 'staged-after-retry', attempts: 2 })
    expect(staleServer.listening).toBe(false)
    expect(nativeUpdater.setFeedURL).toHaveBeenCalledOnce()
    expect(updater.squirrelDownloadedUpdate).toBe(true)
  })

  it('does not retry after a staging timeout', async () => {
    const directory = tempDir()
    const zipPath = join(directory, 'Rumi-timeout.zip')
    writeFileSync(zipPath, Buffer.from('PK\x03\x04timeout-archive'))
    const server = await listeningServer()
    const nativeUpdater = fakeNativeUpdater(() => {})
    const updater: Record<string, unknown> = {
      nativeUpdater,
      squirrelDownloadedUpdate: false,
      server,
      downloadedUpdateHelper: { file: zipPath },
    }
    await expect(prepareMacOSSquirrelUpdate(updater, undefined, { timeoutMs: 25 }))
      .rejects.toThrow(/timed out/u)
    expect(nativeUpdater.checkForUpdates).toHaveBeenCalledOnce()
  })

  it('attaches and cleanly detaches native updater lifecycle logging', () => {
    const directory = tempDir()
    const log = new DesktopUpdateLog(directory)
    const nativeUpdater = fakeNativeUpdater(() => {})
    const detach = attachMacOSNativeUpdaterLogging({ nativeUpdater }, log)
    nativeUpdater.emit('checking-for-update')
    nativeUpdater.emit('update-available')
    nativeUpdater.emit('update-downloaded', {}, '', '0.2.3-alpha.1.20261130.5')
    nativeUpdater.emit('before-quit-for-update')
    nativeUpdater.emit('error', new Error('signature mismatch'))
    detach()
    for (const event of ['checking-for-update', 'update-available', 'update-not-available', 'update-downloaded', 'before-quit-for-update', 'error']) {
      expect(nativeUpdater.listenerCount(event)).toBe(0)
    }
    const text = readFileSync(join(directory, 'update.log'), 'utf8')
    expect(text).toContain('nativeUpdater checking-for-update')
    expect(text).toContain('nativeUpdater before-quit-for-update')
    expect(text).toContain('signature mismatch')
  })
})
