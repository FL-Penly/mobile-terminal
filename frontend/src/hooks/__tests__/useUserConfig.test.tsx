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
  const fetcher = vi.fn().mockResolvedValueOnce(source).mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(json(config)).mockResolvedValueOnce(json({ success: true }))
  vi.stubGlobal('fetch', fetcher)
  const current = await loadUserConfig()
  const next = { ...current, commands: [{ label: 'new', cmd: 'pwd', autoEnter: false }] }
  await saveUserConfig(next, current)
  expect(fetcher.mock.calls[1][1].method).toBe('PATCH')
  expect(fetcher.mock.calls[3][1].method).toBe('POST')
  expect(JSON.parse(fetcher.mock.calls[3][1].body)).toEqual(next)
})

const originalCommands = [{ label: '中文 🧪', cmd: 'first', autoEnter: false }]
const addedCommands = [...originalCommands, { label: 'added', cmd: 'pwd', autoEnter: true }]

function configStream(commands = originalCommands) {
  const record = { commands, presetGroups: config.presetGroups, activePresetGroupId: 'a' }
  const prefix = new TextEncoder().encode('{"commands":' + JSON.stringify(commands))
  const data = new TextEncoder().encode(JSON.stringify(record))
  let chunks!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { chunks = controller } })
  const headers = {
    'Content-Type': 'application/json', 'Accept-Patch': 'application/vnd.vibeterm.commands+json',
    'Vibeterm-Commands-Prefix': String(prefix.length), ETag: '"stream"',
  }
  return { response: new Response(body, { headers }), chunks, prefix, data }
}

it('exposes UTF-8 commands across chunks and patches an edit before any template arrives', async () => {
  const { response, chunks, prefix, data } = configStream()
  const fetcher = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce(json({ success: true }))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useUserConfig)
  const split = prefix.findIndex(b => b > 127) + 1
  await act(async () => { chunks.enqueue(prefix.slice(0, split)) })
  expect(result.current.commandsReady).toBe(false)
  await act(async () => { chunks.enqueue(prefix.slice(split)) })
  expect(result.current.commandsReady).toBe(true)
  expect(result.current.ready).toBe(false)
  expect(result.current.config.commands).toEqual(originalCommands)
  await act(async () => { result.current.updateCommands(addedCommands) })
  const write = fetcher.mock.calls[1][1]
  expect(write.method).toBe('PATCH')
  expect(JSON.parse(write.body)).toEqual({ commands: addedCommands })
  await act(async () => { chunks.enqueue(data.slice(prefix.length)); chunks.close() })
  expect(result.current.ready).toBe(true)
  expect(result.current.config.commands).toEqual(addedCommands)
  expect(result.current.config.presetGroups).toEqual(config.presetGroups)
  expect(result.current.status).toBe('')
})

it('a replacement pane validates and reuses the still downloading template body', async () => {
  const { response, chunks, prefix, data } = configStream()
  const fetcher = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce(new Response(null, {
    status: 304, headers: { 'Accept-Patch': 'application/vnd.vibeterm.commands+json' },
  }))
  vi.stubGlobal('fetch', fetcher)
  const first = renderHook(useUserConfig)
  await act(async () => { chunks.enqueue(prefix) })
  expect(first.result.current.commandsReady).toBe(true)
  first.unmount()
  const second = renderHook(useUserConfig)
  await act(async () => {})
  expect(second.result.current.config.commands).toEqual(originalCommands)
  expect(second.result.current.commandsReady).toBe(true)
  expect(second.result.current.ready).toBe(false)
  expect(fetcher.mock.calls[1][1].headers['If-None-Match']).toBe('"stream"')
  await act(async () => { chunks.enqueue(data.slice(prefix.length)); chunks.close() })
  expect(second.result.current.config.presetGroups).toEqual(config.presetGroups)
  expect(second.result.current.ready).toBe(true)
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it.each([false, true])('reuses the confirmed command edit across panes while its original download is pending (broken body: %s)', async broken => {
  const { response, chunks, prefix, data } = configStream()
  const fetcher = vi.fn().mockResolvedValueOnce(response)
    .mockResolvedValueOnce(new Response(null, { headers: { 'vibeterm-config-etag': '"patched"' } }))
    .mockResolvedValueOnce(new Response(null, {
      status: 304, headers: { 'accept-patch': 'application/vnd.vibeterm.commands+json' },
    }))
    .mockResolvedValueOnce(json({ ...config, commands: addedCommands }))
  vi.stubGlobal('fetch', fetcher)
  const first = renderHook(useUserConfig)
  await act(async () => { chunks.enqueue(prefix) })
  await act(async () => { first.result.current.updateCommands(addedCommands) })
  expect(fetcher.mock.calls[1][1].headers['vibeterm-config-base']).toBe('"stream"')
  first.unmount()
  const second = renderHook(useUserConfig)
  await act(async () => {})
  expect(fetcher.mock.calls[2][1].headers['If-None-Match']).toBe('"patched"')
  expect(second.result.current.config.commands).toEqual(addedCommands)
  expect(second.result.current.ready).toBe(false)
  if (broken) {
    await act(async () => { chunks.error(new Error('body interrupted')) })
    await act(async () => { second.result.current.retry() })
    expect(fetcher.mock.calls[3][1].headers).toBeUndefined()
  } else {
    await act(async () => { chunks.enqueue(data.slice(prefix.length)); chunks.close() })
  }
  expect(second.result.current.ready).toBe(true)
  expect(second.result.current.config).toEqual({ ...config, commands: addedCommands })
})

it('keeps a newer external snapshot when an earlier PATCH confirmation arrives late', async () => {
  const headers = { 'content-type': 'application/json', 'accept-patch': 'application/vnd.vibeterm.commands+json' }
  const external = { ...config, presetGroups: [{ ...config.presetGroups[0], label: 'external' }] }
  let finish!: (response: Response) => void
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(config), { headers: { ...headers, etag: '"first"' } }))
    .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    .mockResolvedValueOnce(new Response(JSON.stringify(external), { headers: { ...headers, etag: '"external"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers }))
  vi.stubGlobal('fetch', fetcher)
  await loadUserConfig()
  const saving = saveUserConfig({ commands: addedCommands })
  await loadUserConfig()
  finish(new Response(null, { headers: { 'vibeterm-config-etag': '"patch"' } }))
  await saving
  expect(await loadUserConfig()).toEqual(external)
  expect(fetcher.mock.calls[3][1].headers['If-None-Match']).toBe('"external"')
})

it('revalidates the original revision after a successful PATCH from an older service', async () => {
  const headers = { 'content-type': 'application/json', 'accept-patch': 'application/vnd.vibeterm.commands+json' }
  const external = { ...config, commands: addedCommands, presetGroups: [{ ...config.presetGroups[0], label: 'external' }] }
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(config), { headers: { ...headers, etag: '"old"' } }))
    .mockResolvedValueOnce(json({ success: true }))
    .mockResolvedValueOnce(json(external))
  vi.stubGlobal('fetch', fetcher)
  await loadUserConfig()
  await saveUserConfig({ commands: addedCommands })
  expect(await loadUserConfig()).toEqual(external)
  expect(fetcher.mock.calls[2][1].headers['If-None-Match']).toBe('"old"')
})

it('keeps a rejected early edit and waits for a full config before an explicit fallback POST', async () => {
  const { response, chunks, prefix, data } = configStream()
  const fresh = { ...config, extension: { retained: ['value'] }, presetGroups: [{ ...config.presetGroups[0], label: 'edited on the replacement service' }] }
  const raw = JSON.stringify(fresh).replace('"commands":[]', '"commands":[{"cmd":"escaped \\" ,]}","label":"x"}]')
    .replace('"retained":["value"]', '"retained":["value"],"counter":12345678901234567890123')
  const freshResponse = new Response(raw, { headers: { 'Content-Type': 'application/json' } })
  const fetcher = vi.fn().mockResolvedValueOnce(response)
    .mockResolvedValueOnce(new Response(null, { status: 405 })).mockResolvedValueOnce(freshResponse).mockResolvedValueOnce(json({ success: true }))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useUserConfig)
  await act(async () => { chunks.enqueue(prefix) })
  await act(async () => { result.current.updateCommands(addedCommands) })
  expect(result.current.status).toContain('保存失败')
  await act(async () => { chunks.enqueue(data.slice(prefix.length)); chunks.close() })
  expect(result.current.status).toContain('保存失败')
  expect(fetcher).toHaveBeenCalledTimes(2)
  await act(async () => { result.current.retry() })
  expect(fetcher.mock.calls.map(c => c[1].method)).toEqual([undefined, 'PATCH', undefined, 'POST'])
  expect(JSON.parse(fetcher.mock.calls[3][1].body)).toEqual({ ...JSON.parse(raw), commands: addedCommands })
  expect(fetcher.mock.calls[3][1].body).toContain('12345678901234567890123')
  expect(result.current.config.presetGroups).toEqual(fresh.presetGroups)
  fetcher.mockResolvedValueOnce(json({ success: true }))
  await act(async () => { result.current.updateCommands(addedCommands.slice(1)) })
  expect(JSON.parse(fetcher.mock.calls[4][1].body)).toEqual({ ...JSON.parse(raw), commands: addedCommands.slice(1) })
  expect(fetcher.mock.calls[4][1].body).toContain('12345678901234567890123')
  expect(result.current.status).toBe('')
})

it('finishes queued early edits before reloading in a new pane', async () => {
  const { response, chunks, prefix, data } = configStream()
  let complete!: (response: Response) => void
  const write = new Promise<Response>(resolve => { complete = resolve })
  const newCommands = addedCommands.slice(1)
  const fetcher = vi.fn().mockResolvedValueOnce(response).mockReturnValueOnce(write)
    .mockResolvedValueOnce(json({ success: true })).mockResolvedValueOnce(json({ ...config, commands: newCommands }))
  vi.stubGlobal('fetch', fetcher)
  const first = renderHook(useUserConfig)
  await act(async () => { chunks.enqueue(prefix) })
  act(() => { first.result.current.updateCommands(addedCommands); first.result.current.updateCommands(newCommands) })
  first.unmount()
  const second = renderHook(useUserConfig)
  expect(fetcher).toHaveBeenCalledTimes(2)
  await act(async () => { complete(json({ success: true })) })
  expect(fetcher.mock.calls.map(c => c[1].method)).toEqual([undefined, 'PATCH', 'PATCH', undefined])
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({ commands: newCommands })
  await act(async () => { chunks.enqueue(data.slice(prefix.length)); chunks.close() })
  expect(second.result.current.config.commands).toEqual(newCommands)
})

it('retains default commands when a large legacy config omits commands', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const res = new Response(new ReadableStream<Uint8Array>({ start(c) { stream = c } }), { headers: {
    'Content-Type': 'application/json', 'Vibeterm-Commands-Prefix': '0', 'Accept-Patch': 'application/vnd.vibeterm.commands+json',
  } })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(res))
  const { result } = renderHook(useUserConfig)
  await act(async () => {})
  expect(result.current.commandsReady).toBe(true)
  expect(result.current.ready).toBe(false)
  const defaults = result.current.config.commands
  expect(defaults.length).toBeGreaterThan(0)
  await act(async () => { stream.enqueue(new TextEncoder().encode(JSON.stringify({ presets: config.presets }))); stream.close() })
  expect(result.current.ready).toBe(true)
  expect(result.current.config.commands).toEqual(defaults)
})

it('keeps queued commands on the fresh fallback snapshot even when the old body finishes last', async () => {
  const { response, chunks, prefix, data } = configStream()
  const fresh = { ...config, commands: originalCommands, presetGroups: [{ ...config.presetGroups[0], label: 'fresh' }] }
  let accept!: (r: Response) => void
  const writes = new Promise<Response>(resolve => { accept = resolve })
  const fetcher = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce(new Response(null, { status: 415 }))
    .mockResolvedValueOnce(json(fresh)).mockReturnValueOnce(writes).mockResolvedValueOnce(json({ success: true }))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useUserConfig)
  await act(async () => { chunks.enqueue(prefix) })
  await act(async () => { result.current.updateCommands(addedCommands) })
  await act(async () => { result.current.retry() })
  expect(result.current.ready).toBe(false)
  const newer = addedCommands.slice(1)
  await act(async () => { result.current.updateCommands(newer) })
  await act(async () => { accept(json({ success: true })) })
  expect(result.current.ready).toBe(true)
  expect(result.current.config.commands).toEqual(newer)
  expect(result.current.config.presetGroups).toEqual(fresh.presetGroups)
  await act(async () => { chunks.enqueue(data.slice(prefix.length)); chunks.close() })
  expect(result.current.config.presetGroups).toEqual(fresh.presetGroups)
  expect(result.current.config.commands).toEqual(newer)
  expect(JSON.parse(fetcher.mock.calls[4][1].body)).toEqual({ ...fresh, commands: newer })
})

it('patches only a selected group, retries the same scope, and uses POST for unsaved template edits', async () => {
  const media = 'application/vnd.vibeterm.active-group+json'
  const groups = [...config.presetGroups, { id: 'b', label: 'B', presets: [{ label: 'b', text: 'B' }] }]
  const source = new Response(JSON.stringify({ ...config, presetGroups: groups }), { headers: {
    'Content-Type': 'application/json', 'vibeterm-group-patch': media,
  } })
  const fetcher = vi.fn().mockResolvedValueOnce(source).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(json({})).mockResolvedValueOnce(json({}))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useUserConfig)
  await act(async () => {})
  const group = result.current.config.presetGroups[1]
  await act(async () => { result.current.update({ ...result.current.config, activePresetGroupId: group.id, presets: group.presets }) })
  expect(result.current.status).toContain('保存失败')
  await act(async () => { result.current.retry() })
  for (const [, init] of fetcher.mock.calls.slice(1)) {
    expect(init.method).toBe('PATCH')
    expect(init.headers['Content-Type']).toBe(media)
    expect(JSON.parse(init.body)).toEqual({ activePresetGroupId: 'b' })
  }
  const changedGroups = result.current.config.presetGroups.map(g => ({ ...g, label: 'edited' }))
  await act(async () => { result.current.update({ ...result.current.config, presetGroups: changedGroups }) })
  expect(fetcher.mock.calls[3][1].method).toBe('POST')
  expect(JSON.parse(fetcher.mock.calls[3][1].body).presetGroups[0].label).toBe('edited')
})

it('merges only the intended selection into a downgraded service’s latest full source', async () => {
  const groups = [...config.presetGroups, { id:'b', label:'B', presets:[] }]
  const media = 'application/vnd.vibeterm.active-group+json'
  const source = new Response(JSON.stringify({ ...config, presetGroups: groups }), { headers: {
    'Content-Type': 'application/json', 'vibeterm-group-patch': media,
  } })
  const latest = '{"commands":[{"cmd":"external"}],"extension":12345678901234567890123,"presetGroups":[{"id":"b","presets":[{"label":"updated","n":12345678901234567890123}]}]}'
  const fetcher = vi.fn().mockResolvedValueOnce(source).mockResolvedValueOnce(new Response('', { status: 415 }))
    .mockResolvedValueOnce(new Response(latest, { headers: { 'Content-Type':'application/json' } })).mockResolvedValueOnce(json({}))
  vi.stubGlobal('fetch', fetcher)
  const expected = await loadUserConfig()
  const group = expected.presetGroups[1]
  await saveUserConfig({ ...expected, activePresetGroupId: group.id, presets: group.presets }, expected)
  expect(fetcher.mock.calls[1][1].method).toBe('PATCH')
  expect(fetcher.mock.calls[2][0]).toBe('/api/user-config')
  const write = fetcher.mock.calls[3][1]
  expect(write.method).toBe('POST')
  expect(write.body.match(/12345678901234567890123/g)).toHaveLength(3)
  expect(JSON.parse(write.body).commands).toEqual([{ cmd:'external' }])
})

it('sends the source revision and selected row for a generated legacy group ID', async () => {
  const source = new Response(JSON.stringify({ ...config, presetGroups: [
    null, { id: 'a', presets: [] }, { id:'  ', presets: [{ label:'one',text:'template' }] },
  ] }), { headers: { 'content-type':'application/json', 'vibeterm-group-patch':'application/vnd.vibeterm.active-group+json', 'vibeterm-group-revision':'fixture-revision' } })
  const fetcher = vi.fn().mockResolvedValueOnce(source).mockResolvedValueOnce(json({}))
  vi.stubGlobal('fetch', fetcher)
  const loaded = await loadUserConfig()
  const next = loaded.presetGroups[1]
  expect(next.id).toBe('group-2')
  await saveUserConfig({ ...loaded, activePresetGroupId: next.id, presets: next.presets }, loaded)
  expect(fetcher.mock.calls[1][1].method).toBe('PATCH')
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ activePresetGroupId:'group-2', groupIndex:1, groupRevision:'fixture-revision' })
})
