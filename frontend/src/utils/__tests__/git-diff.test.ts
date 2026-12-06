// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { fetchGitDiff } from '../git-diff'

function slowResponse() {
  let body!: ReadableStreamDefaultController<Uint8Array>
  vi.stubGlobal('fetch', (_url: string, options: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller } })
    options.signal?.addEventListener('abort', () => body.error(new Error('aborted')))
    return Promise.resolve(new Response(stream))
  })
  return () => body
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('reads a progressing diff across the deadline and a split UTF-8 code point', async () => {
  vi.useFakeTimers()
  const body = slowResponse()
  const result = fetchGitDiff('/diff', new AbortController().signal)
  const data = new TextEncoder().encode('{"line":"终🙂"}')
  await vi.advanceTimersByTimeAsync(6000)
  body().enqueue(data.slice(0, 10))
  await vi.advanceTimersByTimeAsync(6000)
  body().enqueue(data.slice(10))
  body().close()
  expect(await result).toEqual({ line: '终🙂' })
  expect(vi.getTimerCount()).toBe(0)
})

it('aborts a stalled body and cancels an abandoned review immediately', async () => {
  vi.useFakeTimers()
  slowResponse()
  const stalled = fetchGitDiff('/diff', new AbortController().signal)
  await vi.advanceTimersByTimeAsync(10001)
  expect(await stalled).toBeNull()

  const active = new AbortController()
  const abandoned = fetchGitDiff('/diff', active.signal)
  active.abort()
  expect(await abandoned).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})

it('uploads large review lists compressed only when supported, and retries a stale capability', async () => {
  const json = JSON.stringify({ files: Array(160).fill({ file: 'src/目录/组件', staged: false }) })
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.body instanceof Blob) {
      expect(init.headers).toHaveProperty('Content-Encoding', 'gzip')
      expect(await new Response(init.body.stream().pipeThrough(new DecompressionStream('gzip'))).text()).toBe(json)
      return new Response('Failed to parse the request body as JSON: expected value', { status: 400 })
    }
    expect(init.headers).not.toHaveProperty('Content-Encoding')
    expect(init.body).toBe(json)
    return Response.json({ reviewed: true })
  })
  vi.stubGlobal('fetch', send)
  for (const acceptsGzip of [false, true]) {
    expect(await fetchGitDiff('/review', new AbortController().signal, { json, acceptsGzip })).toEqual({ reviewed: true })
  }
  expect(send.mock.calls.map(([, init]) => typeof init.body)).toEqual(['string', 'object', 'string'])
})

it('extends only the header deadline for large uploads and aborts during an upload', async () => {
  vi.useFakeTimers()
  const upload = { json: 'a'.repeat(81920), acceptsGzip: false }
  let receive!: (response: Response) => void
  let requestSignal!: AbortSignal
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    requestSignal = init.signal!
    requestSignal.addEventListener('abort', () => reject(new Error('aborted')))
    receive = resolve
  }))
  const pending = fetchGitDiff('/review', new AbortController().signal, upload)
  await vi.advanceTimersByTimeAsync(15000)
  expect(requestSignal.aborted).toBe(false)
  const stalled = new ReadableStream<Uint8Array>({ start(body) {
    requestSignal.addEventListener('abort', () => body.error(new Error('aborted')))
  } })
  receive(new Response(stalled))
  await vi.advanceTimersByTimeAsync(10001)
  expect(requestSignal.aborted).toBe(true)
  expect(await pending).toBeNull()

  const abandoned = new AbortController()
  const second = fetchGitDiff('/review', abandoned.signal, upload)
  abandoned.abort()
  expect(await second).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})
