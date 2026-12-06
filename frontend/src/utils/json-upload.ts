import { requestSignal } from './network-quality'

function fetchUpload(url: string, options: RequestInit, timeoutMs: number) {
  return fetch(url, { ...options, signal: requestSignal(timeoutMs) })
}

// Fetch has no upload progress event. Budget for the actual wire bytes on
// a slow uplink, and keep the original deadline for small edits.
export async function sendJsonUpload(
  url: string, json: string, method: 'POST' | 'PATCH', headers: Record<string, string>,
  acceptsGzip: boolean, baseTimeout: number, fetchWithBudget = fetchUpload,
): Promise<Response> {
  const plain = new Blob([json])
  const body = acceptsGzip ? await smallerGzip(plain) ?? json : json
  const send = (data: string | Blob) => fetchWithBudget(url, {
    method, body: data,
    headers: typeof data === 'string' ? headers : { ...headers, 'Content-Encoding': 'gzip' },
  }, uploadTimeout(baseTimeout, typeof data === 'string' ? plain.size : data.size))
  const response = await send(body)
  if (typeof body !== 'string') {
    // A service can be replaced after it advertised gzip. Retry only when
    // the old extractor rejected the request before entering the handler.
    if (response.status === 415 || (response.status === 400
      && response.headers.get('content-type')?.startsWith('text/plain')
      && (await response.clone().text()).startsWith('Failed to parse the request body as JSON:'))) {
      return send(json)
    }
  }
  return response
}

export async function smallerGzip(plain: Blob): Promise<Blob | null> {
  if (plain.size < 4096 || typeof CompressionStream !== 'function') return null
  try {
    const packed = await new Response(plain.stream().pipeThrough(new CompressionStream('gzip'))).blob()
    return packed.size < plain.size ? packed : null
  } catch { return null }
}

export function uploadSignal(baseTimeout: number, bytes: number): AbortSignal {
  return requestSignal(uploadTimeout(baseTimeout, bytes))
}

function uploadTimeout(baseTimeout: number, bytes: number) {
  return baseTimeout + (bytes >= 4096 ? Math.ceil(bytes / 8192 * 1000) : 0)
}
