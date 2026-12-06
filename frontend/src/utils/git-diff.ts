import { requestTimeout } from './network-quality'

// A large diff may take many timeout intervals on a slow link. Limit each wait
// for headers or more body bytes, while letting an active download finish.
export async function fetchGitDiff<T>(url: string, signal: AbortSignal, options?: Pick<RequestInit, 'method' | 'headers' | 'body'>): Promise<T | null> {
  const controller = new AbortController()
  const timeout = requestTimeout(10000)
  const abort = () => controller.abort()
  if (signal.aborted) return null
  signal.addEventListener('abort', abort, { once: true })
  let timer = setTimeout(abort, timeout)
  try {
    const response = await fetch(url, { ...options, signal: controller.signal })
    if (!response.ok) return null
    if (!response.body) return await response.json()
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const parts: string[] = []
    for (;;) {
      clearTimeout(timer)
      timer = setTimeout(abort, timeout)
      const { done, value } = await reader.read()
      if (done) break
      parts.push(decoder.decode(value, { stream: true }))
    }
    parts.push(decoder.decode())
    return JSON.parse(parts.join(''))
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}
