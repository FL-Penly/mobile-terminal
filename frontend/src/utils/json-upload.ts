import { requestSignal } from './network-quality'

// Fetch has no upload progress event. Budget for the actual wire bytes on
// a slow uplink, and keep the original deadline for small edits.
export async function sendJsonUpload(
  url: string, json: string, method: 'POST' | 'PATCH', headers: Record<string, string>,
  acceptsGzip: boolean, baseTimeout: number,
): Promise<Response> {
  const plain = new Blob([json])
  let body: string | Blob = json
  if (acceptsGzip && plain.size >= 4096 && typeof CompressionStream === 'function') {
    try {
      const packed = await new Response(plain.stream().pipeThrough(new CompressionStream('gzip'))).blob()
      if (packed.size < plain.size) body = packed
    } catch { /* Embedded browsers may expose only part of the streams API. */ }
  }
  const send = (data: string | Blob) => {
    const size = typeof data === 'string' ? plain.size : data.size
    const uploadMs = size >= 4096 ? Math.ceil(size / 8192 * 1000) : 0
    return fetch(url, {
      method, body: data, signal: requestSignal(baseTimeout + uploadMs),
      headers: typeof data === 'string' ? headers : { ...headers, 'Content-Encoding': 'gzip' },
    })
  }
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
