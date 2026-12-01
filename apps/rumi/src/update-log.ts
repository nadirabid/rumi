/** Persistent, size-bounded, redacted diagnostic log for desktop updates. */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** Severity levels written to the persistent updater log. */
export type DesktopUpdateLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** Logger shape accepted by electron-updater's `AppUpdater.logger` property. */
export interface DesktopUpdaterLibraryLogger {
  /** @param message - Informational message emitted by electron-updater. */
  info(message?: unknown): void
  /** @param message - Warning emitted by electron-updater. */
  warn(message?: unknown): void
  /** @param message - Error emitted by electron-updater. */
  error(message?: unknown): void
  /** @param message - Debug trace emitted by electron-updater. */
  debug(message: string): void
}

/** Configuration options for {@link DesktopUpdateLog}. */
export interface DesktopUpdateLogOptions {
  /** Maximum active log size in bytes before rotating to `update.log.1`. Defaults to 1 MiB. */
  readonly maxBytes?: number
  /** Current running application version recorded in each line header when known. */
  readonly appVersion?: string
}

const DEFAULT_MAX_BYTES = 1024 * 1024
const MAX_MESSAGE_CHARS = 8 * 1024
const MAX_STRING_FIELD_CHARS = 1024
const LOG_FILE_NAME = 'update.log'
const ROTATED_LOG_FILE_NAME = 'update.log.1'

/**
 * Strip authentication headers, credentials, and URL secrets from text written to disk.
 * @param raw - Unsanitized message or diagnostic fragment.
 * @returns Single-line, length-capped, redacted text safe for local support logs.
 */
export function sanitizeUpdateLogText(raw: string): string {
  const singleLine = raw
    .replaceAll(/\r\n?/gu, '\n')
    .replaceAll('\n', '\\n')
    .replaceAll(/(authorization\s*:\s*)(?:basic|bearer)\s+[^\s,;'"}\]]+/giu, '$1[REDACTED]')
    .replaceAll(/((?:set-)?cookie\s*:\s*)[^;\r\n,}"']+/giu, '$1[REDACTED]')
    .replaceAll(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._~-]{8,}/gu, '$1 [REDACTED]')
    .replaceAll(/(https?:\/\/)[^/\s@]+@/giu, '$1[REDACTED]@')
    .replaceAll(/([?&](?:token|access_token|auth|sig|signature|key|api_key|password|secret)=)[^&\s"'}\]]+/giu, '$1[REDACTED]')
  return singleLine.length > MAX_MESSAGE_CHARS
    ? `${singleLine.slice(0, MAX_MESSAGE_CHARS)}…[truncated]`
    : singleLine
}

function formatUnknownValue(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return sanitizeUpdateLogText(value)
  if (value instanceof Error) {
    const code = 'code' in value && (typeof value.code === 'string' || typeof value.code === 'number')
      ? ` [code=${String(value.code)}]`
      : ''
    return sanitizeUpdateLogText(`${value.name}: ${value.message}${code}`)
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  try {
    return sanitizeUpdateLogText(JSON.stringify(value))
  } catch (_unserializable) {
    // Non-JSON objects (for example circular structures from native layers) fall back to String().
    return sanitizeUpdateLogText(String(value))
  }
}

function sanitizeFieldValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    const cleaned = sanitizeUpdateLogText(value)
    return cleaned.length > MAX_STRING_FIELD_CHARS ? `${cleaned.slice(0, MAX_STRING_FIELD_CHARS)}…` : cleaned
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Error) return formatUnknownValue(value)
  if (depth >= 3) return formatUnknownValue(value)
  if (Array.isArray(value)) return value.slice(0, 32).map(item => sanitizeFieldValue(item, depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (/^(?:authorization|cookie|set-cookie|token|password|secret|apikey|api_key)$/iu.test(key)) {
        out[key] = '[REDACTED]'
      } else {
        out[key] = sanitizeFieldValue(entry, depth + 1)
      }
    }
    return out
  }
  return formatUnknownValue(value)
}

/**
 * Best-effort, rotating updater log written under the OS logs directory.
 * Non-absolute directories (such as test harness placeholders) disable disk writes cleanly.
 */
export class DesktopUpdateLog {
  /** Active log path when writing to disk is enabled, otherwise undefined. */
  readonly path: string | undefined
  /** Adapter suitable for `electron-updater`'s `autoUpdater.logger`. */
  readonly updaterLogger: DesktopUpdaterLibraryLogger

  private readonly rotatedPath: string | undefined
  private readonly maxBytes: number
  private readonly appVersion: string | undefined
  private initialized = false
  private currentBytes = 0

  /**
   * @param directory - Platform logs directory (`app.getPath('logs')`); relative paths disable disk I/O.
   * @param options - Optional rotation threshold and running application version tag.
   */
  constructor(directory: string, options?: DesktopUpdateLogOptions) {
    this.maxBytes = Math.max(4 * 1024, options?.maxBytes ?? DEFAULT_MAX_BYTES)
    this.appVersion = options?.appVersion
    if (isAbsolute(directory)) {
      this.path = join(directory, LOG_FILE_NAME)
      this.rotatedPath = join(directory, ROTATED_LOG_FILE_NAME)
    }
    this.updaterLogger = {
      info: (message) => { this.info('electron-updater', formatUnknownValue(message)) },
      warn: (message) => { this.warn('electron-updater', formatUnknownValue(message)) },
      error: (message) => { this.error('electron-updater', formatUnknownValue(message)) },
      debug: (message) => { this.debug('electron-updater', formatUnknownValue(message)) },
    }
  }

  /**
   * Record a debug-level updater trace.
   * @param source - Subsystem tag.
   * @param message - Summary text.
   * @param fields - Optional structured metadata.
   */
  debug(source: string, message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write('debug', source, message, fields)
  }

  /**
   * Record an informational updater milestone.
   * @param source - Subsystem tag.
   * @param message - Summary text.
   * @param fields - Optional structured metadata.
   */
  info(source: string, message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write('info', source, message, fields)
  }

  /**
   * Record a recoverable updater warning.
   * @param source - Subsystem tag.
   * @param message - Summary text.
   * @param fields - Optional structured metadata.
   */
  warn(source: string, message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write('warn', source, message, fields)
  }

  /**
   * Record an updater error.
   * @param source - Subsystem tag.
   * @param message - Summary text.
   * @param fields - Optional structured metadata.
   */
  error(source: string, message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write('error', source, message, fields)
  }

  private write(
    level: DesktopUpdateLogLevel,
    source: string,
    message: string,
    fields?: Readonly<Record<string, unknown>>,
  ): void {
    if (this.path === undefined || this.rotatedPath === undefined) return
    const versionTag = this.appVersion === undefined ? '' : ` [v=${sanitizeUpdateLogText(this.appVersion)}]`
    const cleanSource = sanitizeUpdateLogText(source)
    const cleanMessage = sanitizeUpdateLogText(message)
    let suffix = ''
    if (fields !== undefined && Object.keys(fields).length > 0) {
      try {
        suffix = ` ${JSON.stringify(sanitizeFieldValue(fields))}`
      } catch (_fieldSerializeError) {
        // Diagnostic field formatting must never block recording the base event line.
        suffix = ''
      }
    }
    const line = `${new Date().toISOString()} [pid=${String(process.pid)}]${versionTag} [${level.toUpperCase()}] [${cleanSource}] ${cleanMessage}${suffix}\n`
    const byteLength = Buffer.byteLength(line, 'utf8')
    this.ensureReady(this.path)
    if (this.currentBytes > 0 && this.currentBytes + byteLength > this.maxBytes) {
      this.rotate(this.path, this.rotatedPath)
    }
    if (this.tryAppend(this.path, line)) {
      this.currentBytes += byteLength
    }
  }

  private tryAppend(logPath: string, line: string): boolean {
    try {
      appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 })
      return true
    } catch (_appendError) {
      // Updater diagnostics are best-effort and must never interrupt installation.
      return false
    }
  }

  private ensureReady(logPath: string): void {
    if (this.initialized) return
    this.initialized = true
    const directory = join(logPath, '..')
    try { mkdirSync(directory, { recursive: true }) }
    catch (_mkdirError) { /* Directory creation failure is surfaced only as a no-op write below. */ }
    try { this.currentBytes = statSync(logPath).size }
    catch (_statError) {
      // A missing initial log file starts at zero bytes.
      this.currentBytes = 0
    }
  }

  private rotate(logPath: string, rotatedPath: string): void {
    try { renameSync(logPath, rotatedPath) }
    catch (_rotateError) { /* If rotation fails, continue appending without crashing. */ }
    this.currentBytes = 0
  }
}
