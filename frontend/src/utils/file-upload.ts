import { smallerGzip, uploadSignal } from './json-upload'

export async function postFileBody(
  url: string, body: File | string, headers: Record<string, string>, timeout: number, text: boolean,
): Promise<Response> {
  const plain = typeof body === 'string' ? new Blob([body]) : body
  if (text && plain.size >= 32768 && plain.size <= 50 * 1024 * 1024) {
    const packed = await smallerGzip(plain)
    if (packed) {
      // Older endpoints store arbitrary bytes, including gzip files. Use a
      // distinct route so a rolling downgrade cannot store the transport encoding.
      const response = await fetch(url + '/gzip', {
        method: 'POST', headers: { ...headers, 'Content-Encoding': 'gzip' }, body: packed,
        signal: uploadSignal(timeout, packed.size),
      })
      // Old single-page servers serve index.html for unknown paths.
      if (![404, 405, 415].includes(response.status)
        && !(response.ok && response.headers.get('content-type')?.startsWith('text/html'))) return response
      await response.body?.cancel()
    }
  }
  return fetch(url, { method: 'POST', headers, body, signal: uploadSignal(timeout, plain.size) })
}

export async function uploadTerminalFile(file: File): Promise<string> {
  const type = file.type || 'application/octet-stream'
  const text = type.startsWith('text/') || /(?:json|xml|javascript|yaml)(?:;|$)/i.test(type)
    || (!file.type && /\.(?:txt|md|csv|tsv|log|jsonl?|xml|html?|css|[jt]sx?|ya?ml|rs|py)$/i.test(file.name))
  const response = await postFileBody('/api/upload', file, {
    'Content-Type': type, 'X-Filename': encodeURIComponent(file.name),
  }, 30000, text)
  if (!response.ok) throw new Error(`Upload failed: ${response.status}`)
  const result = await response.json()
  if (typeof result.path !== 'string' || !result.path) throw new Error('Upload returned no path')
  return result.path
}
