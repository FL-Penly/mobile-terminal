// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { postFileBody, uploadTerminalFile } from '../file-upload'

const text = '中文日志🙂\n'.repeat(5000)
const file = new File([text], '日志.txt', { type: 'text/plain' })
const saved = () => Response.json({ path: '/tmp/saved' })

afterEach(() => vi.unstubAllGlobals())

it('sends large text on the gzip route and preserves the filename and UTF-8 contents', async () => {
  const send = vi.fn(async (url: string, request: RequestInit) => {
    expect(url).toBe('/api/upload/gzip')
    expect(request.headers).toHaveProperty('X-Filename', encodeURIComponent(file.name))
    expect(request.headers).toHaveProperty('Content-Encoding', 'gzip')
    const packed = request.body as Blob
    expect(packed.size).toBeLessThan(file.size)
    expect(await new Response(packed.stream().pipeThrough(new DecompressionStream('gzip'))).text()).toBe(text)
    return saved()
  })
  vi.stubGlobal('fetch', send)
  expect(await uploadTerminalFile(file)).toBe('/tmp/saved')
  expect(send).toHaveBeenCalledTimes(1)
})

it('recovers the original draft when an older server serves the app for the gzip URL', async () => {
  const send = vi.fn().mockResolvedValueOnce(new Response('<html/>', { headers: { 'Content-Type': 'text/html' } }))
    .mockResolvedValueOnce(saved())
  vi.stubGlobal('fetch', send)
  await postFileBody('/api/dump-file', text, { 'Content-Type': 'text/plain' }, 3000, true)
  expect(send.mock.calls.map(call => call[0])).toEqual(['/api/dump-file/gzip', '/api/dump-file'])
  expect(send.mock.calls[1][1].body).toBe(text)
  expect(send.mock.calls[1][1].headers).not.toHaveProperty('Content-Encoding')
})

it('sends a binary attachment directly even when its bytes compress well', async () => {
  const binary = new File([new Uint8Array(65536)], 'data.bin')
  const send = vi.fn().mockResolvedValueOnce(saved())
  vi.stubGlobal('fetch', send)
  await uploadTerminalFile(binary)
  expect(send.mock.calls[0][0]).toBe('/api/upload')
  expect(send.mock.calls[0][1].body).toBe(binary)
})

it('does not resend when the write outcome is uncertain', async () => {
  const send = vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockRejectedValueOnce(new TypeError('connection lost'))
  vi.stubGlobal('fetch', send)
  await expect(uploadTerminalFile(file)).rejects.toThrow('500')
  await expect(uploadTerminalFile(file)).rejects.toThrow('connection lost')
  expect(send).toHaveBeenCalledTimes(2)
})
