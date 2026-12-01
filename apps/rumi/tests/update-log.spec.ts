import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopUpdateLog, sanitizeUpdateLogText } from '../src/update-log.ts'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'rumi-update-log-'))
  directories.push(directory)
  return directory
}

describe('DesktopUpdateLog', () => {
  it('writes timestamped, redacted lines with user-only permissions and routes electron-updater logs', () => {
    const directory = tempDir()
    const log = new DesktopUpdateLog(directory, { appVersion: '0.2.3-alpha.1' })
    expect(log.path).toBe(join(directory, 'update.log'))

    log.info('restart', 'Authorization: Basic dXNlcjpzZWNyZXQ= https://user:pass@example.com/feed?token=abc123&ok=1', {
      cookie: 'dsh-desktop-session=topsecret',
      note: 'Bearer super-secret-token-value',
    })
    log.updaterLogger.warn('checking feed with Bearer secret-library-token')
    log.updaterLogger.debug('proxy ready')

    const content = readFileSync(join(directory, 'update.log'), 'utf8')
    expect(content).toContain('[v=0.2.3-alpha.1]')
    expect(content).toContain('[INFO] [restart]')
    expect(content).toContain('[WARN] [electron-updater]')
    expect(content).toContain('[DEBUG] [electron-updater] proxy ready')
    expect(content).not.toContain('dXNlcjpzZWNyZXQ=')
    expect(content).not.toContain('user:pass')
    expect(content).not.toContain('abc123')
    expect(content).not.toContain('topsecret')
    expect(content).not.toContain('super-secret-token-value')
    expect(content).not.toContain('secret-library-token')
    expect(content).toContain('[REDACTED]')
    if (process.platform !== 'win32') {
      expect(statSync(join(directory, 'update.log')).mode & 0o777).toBe(0o600)
    }
  })

  it('rotates update.log to update.log.1 once the size ceiling is exceeded', () => {
    const directory = tempDir()
    const log = new DesktopUpdateLog(directory, { maxBytes: 4 * 1024 })
    const payload = 'x'.repeat(600)
    for (let index = 0; index < 12; index++) {
      log.info('restart', `line-${String(index)} ${payload}`)
    }
    const active = readFileSync(join(directory, 'update.log'), 'utf8')
    const rotated = readFileSync(join(directory, 'update.log.1'), 'utf8')
    expect(rotated).toContain('line-0')
    expect(active).toContain('line-11')
    expect(statSync(join(directory, 'update.log')).size).toBeLessThanOrEqual(4 * 1024)
  })

  it('disables disk writes cleanly for non-absolute test directories', () => {
    const log = new DesktopUpdateLog('desktop-test-logs')
    expect(log.path).toBeUndefined()
    expect(() => log.error('restart', 'should not throw')).not.toThrow()
  })

  it('collapses newlines and truncates oversized diagnostic strings', () => {
    const sanitized = sanitizeUpdateLogText(`line1\nline2\r\n${'a'.repeat(10_000)}`)
    expect(sanitized).not.toContain('\n')
    expect(sanitized).toContain('\\nline2\\n')
    expect(sanitized).toMatch(/…\[truncated\]$/u)
  })
})
