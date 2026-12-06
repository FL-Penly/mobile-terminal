import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useUserConfig } from '../useUserConfig'
import { loadUserConfig, saveUserConfig } from '../../components/SettingsModal'

const config = { commands: [], presets: [{ label: 'prompt', text: 'hello' }], presetGroups: [{ id: 'a', label: '我的模板', presets: [{ label: 'prompt', text: 'hello' }] }], activePresetGroupId: 'a' }
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'error').mockImplementation(() => undefined) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('does not replace failed loads with defaults and automatically retries without a refresh', async () => {
  const fetcher = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(json(config))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useUserConfig)
  await act(async () => {})
  expect(result.current.ready).toBe(false)
  expect(result.current.status).toContain('加载失败')
  act(() => result.current.update(config))
  expect(fetcher).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(result.current.ready).toBe(true)
  expect(result.current.config.presetGroups[0].label).toBe('我的模板')
  await act(async () => { await vi.advanceTimersByTimeAsync(60000) })
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('retains edits after a failed save, and only retries writes explicitly', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(json(config)).mockResolvedValueOnce(new Response('', { status: 500 })).mockResolvedValueOnce(json({ success: true }))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useUserConfig)
  await act(async () => {})
  const edit = { ...config, commands: [{ label: 'new', cmd: 'pwd', autoEnter: false }] }
  await act(async () => { result.current.update(edit) })
  expect(result.current.config).toEqual(edit)
  expect(result.current.status).toContain('保存失败')
  await act(async () => { await vi.advanceTimersByTimeAsync(60000) })
  expect(fetcher).toHaveBeenCalledTimes(2)
  await act(async () => { result.current.retry() })
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(result.current.status).toBe('')
})

it('serializes saves and sends the newest pending edit after the first save completes', async () => {
  let complete: (response: Response) => void = () => undefined
  const pending = new Promise<Response>(resolve => { complete = resolve })
  const fetcher = vi.fn().mockResolvedValueOnce(json(config)).mockReturnValueOnce(pending).mockResolvedValueOnce(json({ success: true }))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useUserConfig)
  await act(async () => {})
  act(() => { result.current.update({ ...config, activePresetGroupId: 'first' }); result.current.update(config) })
  expect(fetcher).toHaveBeenCalledTimes(2)
  await act(async () => { complete(json({ success: true })) })
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(JSON.parse(fetcher.mock.calls[2][1].body).activePresetGroupId).toBe('a')
})

it('coalesces resume/retry events and removes timers on unmount', async () => {
  const fetcher = vi.fn().mockRejectedValue(new Error('offline'))
  vi.stubGlobal('fetch', fetcher)
  const { result, unmount } = renderHook(useUserConfig)
  act(() => { result.current.retry(); window.dispatchEvent(new Event('online')) })
  expect(fetcher).toHaveBeenCalledTimes(1)
  await act(async () => {})
  unmount()
  await act(async () => { await vi.advanceTimersByTimeAsync(60000) })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('rejects HTTP errors and malformed config rather than reporting success', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(json([])).mockResolvedValueOnce(new Response('', { status: 500 })))
  await expect(loadUserConfig()).rejects.toThrow('503')
  await expect(loadUserConfig()).rejects.toThrow('Invalid')
  await expect(saveUserConfig(config)).rejects.toThrow('500')
})

it('revalidates the in-memory config and applies changes from outside the tab', async () => {
  const tagged = new Response(JSON.stringify(config), { headers: { 'Content-Type': 'application/json', ETag: '"v1"' } })
  const fetcher = vi.fn().mockResolvedValueOnce(tagged)
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(json({ ...config, commands: [{ label: 'changed', cmd: 'pwd' }] }))
  vi.stubGlobal('fetch', fetcher)
  const first = await loadUserConfig()
  expect(await loadUserConfig()).toBe(first)
  expect(fetcher.mock.calls[1][1].headers['If-None-Match']).toBe('"v1"')
  expect((await loadUserConfig()).commands[0].label).toBe('changed')
})

it('allows a progressing body to outlast the header timeout and aborts a stalled one', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(config))
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const fetcher = vi.fn((_url: string, init: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller } })
    init.signal?.addEventListener('abort', () => stream.error(new Error('stalled')))
    return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'application/json' } }))
  })
  vi.stubGlobal('fetch', fetcher)
  const loaded = loadUserConfig()
  // Split the UTF-8 inside the first Chinese character.
  const split = bytes.findIndex(byte => byte > 127) + 1
  await vi.advanceTimersByTimeAsync(2000)
  stream.enqueue(bytes.slice(0, split))
  await vi.advanceTimersByTimeAsync(2000)
  stream.enqueue(bytes.slice(split))
  stream.close()
  expect((await loaded).presetGroups[0].label).toBe('我的模板')
  const stalled = expect(loadUserConfig()).rejects.toThrow('stalled')
  await vi.advanceTimersByTimeAsync(3001)
  await stalled
})

it('sends just commands and preserves that scope when retrying an uncertain write', async () => {
  const media = 'application/vnd.vibeterm.commands+json'
  const source = new Response(JSON.stringify(config), { headers: { 'Content-Type': 'application/json', 'Accept-Patch': media } })
  const fetcher = vi.fn().mockResolvedValueOnce(source).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(json({ success: true }))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useUserConfig)
  await act(async () => {})
  const commands = [{ label: 'new', cmd: 'pwd', autoEnter: false }]
  await act(async () => { result.current.update({ ...result.current.config, commands }) })
  expect(result.current.status).toContain('保存失败')
  expect(fetcher).toHaveBeenCalledTimes(2)
  await act(async () => { result.current.retry() })
  for (const [, init] of fetcher.mock.calls.slice(1)) {
    expect(init.method).toBe('PATCH')
    expect(init.headers['Content-Type']).toBe(media)
    expect(JSON.parse(init.body)).toEqual({ commands })
  }
})

it.each([405, 415])('uses the full configuration after a server explicitly rejects PATCH with %s', async status => {
  const source = new Response(JSON.stringify(config), { headers: {
    'Content-Type': 'application/json', 'Accept-Patch': 'application/vnd.vibeterm.commands+json',
  } })
  const fetcher = vi.fn().mockResolvedValueOnce(source).mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(json({ success: true }))
  vi.stubGlobal('fetch', fetcher)
  const current = await loadUserConfig()
  const next = { ...current, commands: [{ label: 'new', cmd: 'pwd', autoEnter: false }] }
  await saveUserConfig(next, current)
  expect(fetcher.mock.calls[1][1].method).toBe('PATCH')
  expect(fetcher.mock.calls[2][1].method).toBe('POST')
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual(next)
})
