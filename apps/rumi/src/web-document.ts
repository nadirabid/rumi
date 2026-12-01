/** Local Web document and authenticated HTTP forwarding for the application window. */
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon',
}
const BOOT = '<script>globalThis.__DSH_BOOT_READY__ = Promise.withResolvers()</script>'

/**
 * Read an application-owned static asset; the index waits for asynchronous Host injections.
 * @param request - Local application request.
 * @param root - Packaged Web dist directory.
 * @returns Static response, or a missing/invalid path response.
 */
export async function serveWebDocument(request: Request, root: string): Promise<Response> {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
  const url = new URL(request.url)
  let pathname: string
  try { pathname = decodeURIComponent(url.pathname) } catch { return new Response(null, { status: 400 }) }
  const target = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname))
  const directory = resolve(root)
  if (!target.startsWith(directory + sep)) return new Response(null, { status: 403 })
  let body: Buffer
  try { body = await readFile(target) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Response(null, { status: 404 })
    throw error
  }
  const content = pathname === '/' || pathname === '/index.html'
    ? body.toString().replace('<head>', '<head>' + BOOT) : new Uint8Array(body)
  return new Response(request.method === 'HEAD' ? null : content, {
    headers: { 'content-type': MIME[extname(target)] ?? 'application/octet-stream' },
  })
}

/**
 * Response headers not relayed to the renderer. `set-cookie` would hand the
 * Host's authentication cookie to the page's cookie jar, which the shell owns
 * instead; the rest describe the Node `fetch` connection (its encoding, length,
 * and hop-by-hop transport), which Chromium never sees.
 */
const WITHHELD_RESPONSE_HEADERS = [
  'set-cookie',
  'content-encoding', 'content-length',
  'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'proxy-authenticate', 'proxy-authorization',
]

/** Host routes whose responses carry immutable cache headers keyed by a per-process revision. */
const PLUGIN_BUNDLE_PATH = /^\/plugins\//u

/**
 * Forward local application requests to its authenticated Host, preserving streaming and cancellation.
 * Plugin bundle responses lose their `cache-control` for `no-store`: the Host marks them immutable
 * under a revision that changes every launch, so Chromium's disk cache would only accumulate bundles
 * no later launch can reuse.
 * @param request - Request from the application origin.
 * @param host - Owned Host URL.
 * @param cookie - Desktop-private credential carried in the Cookie header for the owned Host.
 * @param signal - Cancellation signal for the Host fetch; defaults to `request.signal`.
 * @returns Host response without connection-level headers.
 */
export async function forwardWebRequest(
  request: Request,
  host: string,
  cookie: string,
  signal: AbortSignal = request.signal,
): Promise<Response> {
  const source = new URL(request.url)
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== 'dsh-app://app') return new Response(null, { status: 403 })
  const target = new URL(host)
  target.pathname = source.pathname
  target.search = source.search
  const headers = new Headers(request.headers)
  for (const name of ['host', 'origin', 'cookie', 'sec-fetch-site']) headers.delete(name)
  headers.set('cookie', cookie)
  const init = { method: request.method, headers, body: request.body, signal, duplex: 'half', redirect: 'manual' as const }
  const response = await fetch(target, init)
  const outgoing = new Headers(response.headers)
  for (const name of WITHHELD_RESPONSE_HEADERS) outgoing.delete(name)
  if (PLUGIN_BUNDLE_PATH.test(source.pathname)) outgoing.set('cache-control', 'no-store')
  return new Response(response.body, { status: response.status, headers: outgoing })
}

/** Read-only POST endpoints whose handlers long-poll and must yield before update admission. */
const GATED_POST_READ_PATHS = new Set(['/api/live-voice/poll'])

/** Safe summary of one Host request currently tracked by {@link DesktopUpdateReadGate}. */
export interface DesktopUpdateInFlightRequest {
  readonly method: string
  readonly pathname: string
  readonly ageMs: number
  readonly gated: boolean
}

interface TrackedInFlight {
  readonly method: string
  readonly pathname: string
  readonly startedAt: number
  readonly gated: boolean
}

interface ActiveGatedRead {
  abort(reason: unknown): void
}

function updatePauseAbortError(): Error {
  return new DOMException('Aborted for desktop update', 'AbortError')
}

function observeBodyLifetime(
  body: ReadableStream<Uint8Array>,
  onDone: () => void,
): ReadableStream<Uint8Array> {
  const upstream = body.getReader()
  let settled = false
  const finish = (): void => {
    if (settled) return
    settled = true
    onDone()
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await upstream.read()
        if (settled) return
        if (chunk.done) {
          finish()
          try { controller.close() }
          catch (_alreadyClosed) { /* Downstream may have cancelled concurrently. */ }
          return
        }
        controller.enqueue(chunk.value)
      } catch (error) {
        if (settled) return
        finish()
        try { controller.error(error) }
        catch (_alreadyErrored) { /* Downstream may have cancelled concurrently. */ }
      }
    },
    cancel(reason) {
      finish()
      return upstream.cancel(reason).catch((_cancelError: unknown) => {
        // Upstream reader may already be closed or errored on disconnect.
      })
    },
  })
}

/** Cancels renderer reads before update admission drains the Host, while preserving admitted writes. */
export class DesktopUpdateReadGate {
  private paused = false
  private readonly activeReads = new Set<ActiveGatedRead>()
  private readonly inFlight = new Set<TrackedInFlight>()

  /** Stop long polls and streamed reads; subsequent reads receive a retryable response. */
  pause(): void {
    this.paused = true
    const reason = updatePauseAbortError()
    for (const active of [...this.activeReads]) active.abort(reason)
  }

  /** Admit fresh reads after a cancelled or failed installation. */
  resume(): void { this.paused = false }

  /**
   * Snapshot currently active forwarded requests (without query parameters or credentials) for diagnostics.
   * @returns Active requests ordered oldest-first.
   */
  snapshotInFlight(): DesktopUpdateInFlightRequest[] {
    const now = Date.now()
    return [...this.inFlight]
      .map(entry => ({
        method: entry.method,
        pathname: entry.pathname,
        ageMs: Math.max(0, now - entry.startedAt),
        gated: entry.gated,
      }))
      .sort((a, b) => b.ageMs - a.ageMs)
  }

  /**
   * Forward a renderer request with update cancellation applied only to reads.
   * @param request - Renderer request; writes retain their original cancellation and must drain in the Host.
   * @param host - Authenticated Host origin.
   * @param cookie - Shell-owned Host cookie.
   * @returns Streamed response, or 503 when installation interrupts a read. Other failures propagate.
   */
  async forward(request: Request, host: string, cookie: string): Promise<Response> {
    const pathname = new URL(request.url).pathname
    const gated = request.method === 'GET' || request.method === 'HEAD'
      || (request.method === 'POST' && GATED_POST_READ_PATHS.has(pathname))
    if (!gated) {
      const flight: TrackedInFlight = { method: request.method, pathname, startedAt: Date.now(), gated: false }
      this.inFlight.add(flight)
      let response: Response
      try {
        response = await forwardWebRequest(request, host, cookie)
      } catch (error) {
        this.inFlight.delete(flight)
        throw error
      }
      if (response.body === null) {
        this.inFlight.delete(flight)
        return response
      }
      return new Response(
        observeBodyLifetime(response.body, () => { this.inFlight.delete(flight) }),
        { status: response.status, headers: response.headers },
      )
    }

    if (this.paused) return new Response(null, { status: 503 })

    // Retain a per-request AbortController strongly while the request or its response stream lives
    // so GC cannot detach update cancellation from long-lived SSE or long-poll streams.
    const controller = new AbortController()
    const flight: TrackedInFlight = { method: request.method, pathname, startedAt: Date.now(), gated: true }
    let cancelStream: ((reason: unknown) => void) | undefined
    let cleaned = false
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      this.activeReads.delete(active)
      this.inFlight.delete(flight)
      request.signal.removeEventListener('abort', onRequestAbort)
    }
    const active: ActiveGatedRead = {
      abort: (reason: unknown) => {
        if (!controller.signal.aborted) controller.abort(reason)
        cleanup()
        cancelStream?.(reason)
      },
    }
    const onRequestAbort = (): void => { active.abort(request.signal.reason) }
    if (request.signal.aborted) controller.abort(request.signal.reason)
    else request.signal.addEventListener('abort', onRequestAbort, { once: true })

    this.activeReads.add(active)
    this.inFlight.add(flight)

    let response: Response
    try {
      response = await forwardWebRequest(request, host, cookie, controller.signal)
    } catch (error) {
      cleanup()
      if (this.paused) return new Response(null, { status: 503 })
      throw error
    }

    if (this.paused) {
      cleanup()
      void response.body?.cancel(updatePauseAbortError()).catch((_cancelError: unknown) => {
        // Response body may already be closed when cancellation races with headers.
      })
      return new Response(null, { status: 503 })
    }

    if (response.body === null) {
      cleanup()
      return response
    }

    const upstream = response.body.getReader()
    let downstreamController: ReadableStreamDefaultController<Uint8Array> | undefined
    let settled = false
    const abortStream = (reason: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      void upstream.cancel(reason).catch((_cancelError: unknown) => {
        // Upstream reader may already be closed or errored on disconnect.
      })
      if (downstreamController !== undefined) {
        try { downstreamController.error(reason) }
        catch (_streamClosed) { /* Downstream controller may already be closed or errored. */ }
      }
    }
    cancelStream = abortStream

    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        downstreamController = streamController
      },
      async pull(streamController) {
        try {
          const chunk = await upstream.read()
          if (settled) return
          if (chunk.done) {
            settled = true
            cleanup()
            try { streamController.close() }
            catch (_alreadyClosed) { /* Downstream may have closed concurrently. */ }
            return
          }
          streamController.enqueue(chunk.value)
        } catch (error) {
          if (settled) return
          settled = true
          cleanup()
          try { streamController.error(error) }
          catch (_alreadyErrored) { /* Downstream may have errored concurrently. */ }
        }
      },
      cancel(reason) {
        if (!controller.signal.aborted) controller.abort(reason)
        abortStream(reason)
      },
    })

    return new Response(body, { status: response.status, headers: response.headers })
  }
}
