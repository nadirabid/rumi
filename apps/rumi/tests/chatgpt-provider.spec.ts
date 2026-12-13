import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { afterEach, expect, it, vi } from 'vitest'
import * as ChatGPT from '../plugins/brand/chatgpt.js'

afterEach(() => { vi.restoreAllMocks() })

function mountChatGpt(record: unknown, config: Record<string, unknown> = {}) {
  const records = new Map(record ? [['rumi-chatgpt/account', record]] : [])
  const registerAdapter = vi.fn<(providers: string[], adapter: LlmAdapter) => void>()
  const cleanups: Array<() => unknown> = []
  const ctx = {
    connection: { fetch: { register: () => () => {} } },
    credentials: {
      readRecord: async (key: string) => records.get(key),
      modifyRecord: async (key: string, mutate: (current: unknown) => Promise<unknown>) => {
        const current = records.get(key)
        const next = await mutate(current)
        if (next !== undefined) records.set(key, next)
        return next ?? current
      },
      deleteRecord: async (key: string) => { records.delete(key) },
    },
    llm: { registerAdapter },
    storageDomain: { open: async () => ({ table: () => ({ get: () => undefined, put: async () => {} }), close: () => {} }) },
    effect: (setup: () => unknown) => { const dispose = setup(); if (typeof dispose === 'function') cleanups.push(dispose) },
  }
  return ChatGPT.apply(ctx, ChatGPT.Config.parse(config)).then(() => ({
    adapter: registerAdapter.mock.calls[0]![1],
    providers: registerAdapter.mock.calls[0]![0],
    accountRecord: () => records.get('rumi-chatgpt/account') as { payload: Record<string, unknown> } | undefined,
    dispose: async () => { for (const fn of cleanups) await fn() },
  }))
}

it('uses the resolved request byte budget for images on the saved ChatGPT route', async () => {
  const { providers, adapter, dispose } = await mountChatGpt(
    { payload: { models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }] } },
    { maxRequestImageBytes: 8000, maxRequestImages: 2, requestImageMaxBytes: 4000 },
  )
  try {
    expect(providers).toEqual(['rumi-chatgpt'])
    expect(adapter.imageRequestTarget('rumi-chatgpt', 'gpt-6.2-sol', {
      attachmentId: AttachmentId('sha256:' + '0'.repeat(64)), mediaType: 'image/png', bytes: 6000, width: 64, height: 64,
    })).toMatchObject({ maxImageBytes: 3000, imageTargetBytes: 3000 })
  } finally { await dispose() }
})

it('offers Astra 6.3 alongside 6.2 and the latest Sol while older chats still resolve', async () => {
  const { adapter, dispose } = await mountChatGpt({
    kind: 'grant',
    payload: {
      token: { type: 'oauth', access: 'fixture', expires: Date.now() + 60_000 },
      models: [
        { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', tiers: ['auto', 'priority', 'ultrafast'] },
        { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', tiers: ['auto', 'priority'] },
        { id: 'gpt-6-astra', name: 'GPT-6-Astra', tiers: ['auto', 'priority'] },
        { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', tiers: ['auto', 'priority'] },
        { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', tiers: ['auto', 'priority'] },
        { id: 'gpt-6-luna', name: 'GPT-6-Luna', tiers: ['auto', 'priority'] },
        { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', tiers: ['auto'] },
      ],
    },
  })
  try {
    const listed = await adapter.listModels!('rumi-chatgpt')
    expect(listed.map(m => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.2-astra'])
    expect((await adapter.resolveModel('rumi-chatgpt', 'gpt-6.3-astra')).name).toBe('GPT-6.3-Astra')
    expect((await adapter.resolveModel('rumi-chatgpt', 'gpt-6.2-astra')).name).toBe('GPT-6.2-Astra')
    expect((await adapter.resolveModel('rumi-chatgpt', 'gpt-6.1-sol')).name).toBe('GPT-6.1-Sol')
    expect((await adapter.resolveModel('rumi-chatgpt', 'gpt-6-astra')).name).toBe('GPT-6-Astra')
  } finally { await dispose() }
})

it('refreshes stale ChatGPT catalogs to discover newer Astra/Sol models and falls back offline', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const request = new Request(url, options)
    expect(request.url).toBe('https://api.openai.com/v1/models')
    expect(request.headers.get('authorization')).toBe('Bearer fresh-token')
    return Response.json({
      models: [
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }] },
        { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', service_tiers: [{ id: 'priority' }] },
        { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', visibility: 'list', service_tiers: [{ id: 'priority' }] },
        { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', service_tiers: [] },
        { slug: 'gpt-6.3-astra', display_name: 'Hidden', visibility: 'hide', service_tiers: [] },
      ],
    })
  })
  const mounted = await mountChatGpt({
    kind: 'grant',
    payload: {
      token: { type: 'oauth', access: 'fresh-token', expires: Date.now() + 60_000 },
      models: [
        { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', tiers: ['auto', 'ultrafast'] },
        { id: 'gpt-6-astra', name: 'GPT-6-Astra', tiers: ['auto'] },
      ],
    },
  }, { catalogRefreshIntervalMs: 60_000 })
  try {
    const listed = await mounted.adapter.listModels!('rumi-chatgpt')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(listed.map(m => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra'])
    expect(mounted.accountRecord()?.payload.catalogVersion).toBe(2)
    // Subsequent call within refresh interval reuses the saved catalog.
    expect((await mounted.adapter.listModels!('rumi-chatgpt')).map(m => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  } finally { await mounted.dispose() }

  // Expired token must not trigger catalog fetch or token rotation on listModels.
  const expired = await mountChatGpt({
    kind: 'grant',
    payload: {
      token: { type: 'oauth', access: 'expired-token', refresh: 'ref', clientId: 'cid', expires: 0 },
      models: [
        { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', tiers: ['auto'] },
        { id: 'gpt-6-astra', name: 'GPT-6-Astra', tiers: ['auto'] },
        { id: 'gpt-6-luna', name: 'GPT-6-Luna', tiers: ['auto'] },
      ],
    },
  }, { catalogRefreshIntervalMs: 60_000 })
  try {
    expect((await expired.adapter.listModels!('rumi-chatgpt')).map(m => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6-astra'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  } finally { await expired.dispose() }

  // Offline / 503 failure keeps the cached catalog filtered to latest Sol and Astra.
  fetchMock.mockImplementation(async () => new Response(null, { status: 503 }))
  const offline = await mountChatGpt({
    kind: 'grant',
    payload: {
      token: { type: 'oauth', access: 'offline-token', expires: Date.now() + 60_000 },
      models: [
        { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', tiers: ['auto'] },
        { id: 'gpt-6-astra', name: 'GPT-6-Astra', tiers: ['auto'] },
        { id: 'gpt-6-luna', name: 'GPT-6-Luna', tiers: ['auto'] },
      ],
    },
  }, { catalogRefreshIntervalMs: 60_000 })
  try {
    expect((await offline.adapter.listModels!('rumi-chatgpt')).map(m => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6-astra'])
  } finally { await offline.dispose() }
})
