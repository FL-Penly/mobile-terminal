import { requestTimeout } from './network-quality'
import { sendJsonUpload } from './json-upload'

interface JsonRequest extends Pick<RequestInit, 'method' | 'headers' | 'body' | 'cache'> {
  signal: AbortSignal
  timeoutMs: number
  readErrorBody?: boolean
  postJson?: { json: string; acceptsGzip: boolean }
}

// Apply the same idle budget to the response headers and each read. Large
// bodies may take many intervals while they are still making progress.
export async function fetchProgressJson(url: string, { signal, timeoutMs, readErrorBody, postJson, ...options }: JsonRequest) {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timeout = requestTimeout(timeoutMs)
  let timer = setTimeout(abort, timeout)
  try {
    const response = postJson
      ? await sendJsonUpload(url, postJson.json, 'POST', { 'Content-Type': 'application/json' },
        postJson.acceptsGzip, timeoutMs, (target, init, headerBudget) => {
          if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
          clearTimeout(timer)
          timer = setTimeout(abort, requestTimeout(headerBudget))
          return fetch(target, { ...init, signal: controller.signal })
        })
      : await fetch(url, { ...options, signal: controller.signal })
    if (!response.ok && !readErrorBody) return { response, data: null }
    if (!response.body) return { response, data: await response.json() as unknown }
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
    let data: unknown = null
    try { data = JSON.parse(parts.join('')) } catch { /* empty or invalid JSON */ }
    return { response, data }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}
