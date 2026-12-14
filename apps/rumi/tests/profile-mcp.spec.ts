/** Resource ownership and interaction policy in Rumi's composed profile. */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { composeEntries, loadProfileDirectory } from '@deepseek-ai/dsh-app-boot'
import { createPluginProfile } from '../src/project-manager.ts'

it('retains shared resources and question dependencies for existing sessions', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-profile-mcp-'))
  try {
    const profileDir = join(home, 'profiles', 'desktop')
    createPluginProfile(profileDir)
    const scopeDir = join(profileDir, 'node_modules', '@rumi')
    mkdirSync(scopeDir, { recursive: true })
    symlinkSync(fileURLToPath(new URL('../plugins/brand', import.meta.url)), join(scopeDir, 'brand'))
    symlinkSync(fileURLToPath(new URL('../plugins/client-events', import.meta.url)), join(scopeDir, 'client-events'))
    const installAnchor = fileURLToPath(new URL('../../cli/package.json', import.meta.url))
    const profile = loadProfileDirectory('dsh desktop', profileDir, installAnchor)
    const warnings: string[] = []
    const rows = composeEntries([
      ...profile.layers.map(layer => layer.patches),
      profile.patches,
    ], message => warnings.push(message))

    expect(rows.filter(row => row.name === '@deepseek-ai/dsh-mcp-resources')).toEqual([
      { id: 'mcp-resources', name: '@deepseek-ai/dsh-mcp-resources' },
    ])
    expect(rows.filter(row => row.name === '@deepseek-ai/dsh-mcp-client')).toEqual([])
    expect(rows.find(row => row.id === 'webserver')).toMatchObject({ name: '@deepseek-ai/dsh-host-webserver' })
    expect(rows.find(row => row.id === 'webserver')?.disabled).not.toBe(true)
    expect(rows.find(row => row.id === 'user-questions')).toMatchObject({ name: '@deepseek-ai/dsh-user-questions' })
    expect(rows.find(row => row.id === 'user-questions')?.disabled).not.toBe(true)
    expect(rows.find(row => row.id === 'ui-user-questions')).toMatchObject({ name: '@deepseek-ai/dsh-client-ui-user-questions' })
    expect(rows.find(row => row.id === 'ui-user-questions')?.disabled).toBe(true)
    for (const id of ['standard', 'ptc', 'minimal', 'cordis']) {
      expect(rows.find(row => row.id === `preset-${id}`)?.disabled).toBe(true)
    }
    for (const id of ['office-kit', 'skill-office', 'harness-dev-context', 'action-cards', 'client-ui-action-cards', 'creation-recommendations',
      'client-ui-creation-recommendations', 'plugin-recommendations', 'client-ui-plugin-recommendations', 'remote-connection']) {
      expect(rows.find(row => row.id === id)?.disabled).toBe(true)
    }
    expect(rows.find(row => row.id === 'rumi-presets')).toMatchObject({
      name: '@rumi/brand/preset', config: { compactionThresholdRatio: 0.3 },
    })
    expect(rows.find(row => row.id === 'rumi-chatgpt')).toMatchObject({
      name: '@rumi/brand/chatgpt', config: { preferredModel: 'gpt-6.3-astra', preferredServiceTier: 'priority' },
    })
    expect(rows.find(row => row.id === 'client-hmr')?.disabled).toBe(true)
    expect(rows.find(row => row.id === 'rumi-client-events')).toMatchObject({ name: '@rumi/client-events' })
    expect(warnings).toEqual([])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('registers the configured compaction threshold on every active Rumi preset', async () => {
  const { apply, Config } = await import('../plugins/brand/preset.js')
  const registered: string[] = []
  const ctx = { agentPresets: { register(preset: { id: string; plugins: { id: string; config: { name: string; config: object }[] }[] }) {
    const group = preset.plugins.find(row => row.id === 'compaction')!
    expect(group.config.find(row => row.name === '@deepseek-ai/dsh-compaction-basic')?.config)
      .toEqual({ thresholdRatio: 0.3, retainRatio: 0.06 })
    registered.push(preset.id)
  } } }
  for await (const _ of apply(ctx, Config.parse({ compactionThresholdRatio: 0.3 }))) { /* Registration runs while the plugin mounts. */ }
  expect(registered).toEqual(['standard', 'ptc', 'minimal', 'cordis'])
})

it('retains saved preset identities and confines their prompts and available tools to the project', async () => {
  const { createRequire } = await import('node:module')
  const { loadOptionalPatches } = await import('@deepseek-ai/dsh-app-boot')
  const require = createRequire(fileURLToPath(new URL('../../cli/package.json', import.meta.url)))
  const { configurePreset } = await import('../plugins/brand/preset.js')
  for (const id of ['standard', 'ptc', 'minimal', 'cordis']) {
    const patches = loadOptionalPatches('rumi', require.resolve(`@deepseek-ai/dsh-web-app/presets/${id}.patch.yml`))
    const rows = composeEntries([patches!])
    const original = rows[0]!.config
    const result = configurePreset(original, 0.3)
    expect(result.id).toBe(id)
    const presetRows = result.plugins.map((row: { id: string }) => row.id)
    expect(presetRows).toContain('tool-fs')
    for (const id of ['agent-instructions', 'tool-ask-user', 'tool-cordis', 'tool-document', 'tool-plugin-manager', 'tool-plugin-market', 'tool-registry-ptc']) {
      expect(presetRows).not.toContain(id)
    }
    const persona = result.plugins.find((row: { id: string }) => row.id === 'persona').config
    expect(persona.complete).not.toBe(true)
    expect(persona.includeRuntimeContext).not.toBe(false)
    expect(persona.prefix).not.toContain('customize DeepSeek Harness')
    if (id === 'minimal') expect(original.plugins.find((row: { id: string }) => row.id === 'persona').config.complete).toBe(true)
  }
})
