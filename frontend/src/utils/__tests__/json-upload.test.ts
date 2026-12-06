// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { sendJsonUpload } from '../json-upload'

const json = JSON.stringify({ patch: '+中文🙂\n'.repeat(3000) })
const write = () => sendJsonUpload('/api/git/stage-hunk', json, 'POST', { 'Content-Type': 'application/json' }, true, 10000)

afterEach(() => vi.unstubAllGlobals())

it('compresses a negotiated hunk and sends its original UTF-8 bytes', async () => {
  const send = vi.fn(async (_url: string, request: RequestInit) => {
    expect(request.headers).toHaveProperty('Content-Encoding', 'gzip')
    const packed = request.body as Blob
    expect(packed.size).toBeLessThan(1000)
    expect(await new Response(packed.stream().pipeThrough(new DecompressionStream('gzip'))).text()).toBe(json)
    return new Response()
  })
  vi.stubGlobal('fetch', send)
  expect((await write()).ok).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
})

it.each([
  new Response('unsupported encoding', { status: 415 }),
  new Response('Failed to parse the request body as JSON: expected value at line 1 column 1', { status: 400 }),
])('falls back after explicit rejection before parsing', async rejection => {
  const send = vi.fn().mockResolvedValueOnce(rejection).mockResolvedValueOnce(new Response())
  vi.stubGlobal('fetch', send)
  expect((await write()).ok).toBe(true)
  expect(send.mock.calls[1][1].body).toBe(json)
  expect(send.mock.calls[1][1].headers).not.toHaveProperty('Content-Encoding')
})

it('does not replay a mutation after an application error or a network failure', async () => {
  const send = vi.fn().mockResolvedValueOnce(new Response('patch does not apply', { status: 400 }))
    .mockRejectedValueOnce(new TypeError('connection lost'))
  vi.stubGlobal('fetch', send)
  expect((await write()).status).toBe(400)
  await expect(write()).rejects.toThrow('connection lost')
  expect(send).toHaveBeenCalledTimes(2)
})
