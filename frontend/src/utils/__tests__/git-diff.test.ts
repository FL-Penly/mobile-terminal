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
