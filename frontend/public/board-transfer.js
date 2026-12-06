// Both standalone boards keep their own save ordering and revision checks.
let boardGzipRejected = false;
function acceptsBoardGzip(response) {
  boardGzipRejected = false;
  return (response.headers.get('Accept-Encoding') || '').split(',').some(value => value.trim() === 'gzip');
}

async function postBoardJson(url, json, acceptsGzip, headers, timeoutMs) {
  const plain = new Blob([json]);
  let body = json;
  if (acceptsGzip && !boardGzipRejected && plain.size >= 4096 && typeof CompressionStream === 'function') {
    try {
      const packed = await new Response(plain.stream().pipeThrough(new CompressionStream('gzip'))).blob();
      if (packed.size < plain.size) body = packed;
    } catch {
      // Some embedded browsers expose only part of the native streams API.
    }
  }
  const send = data => {
    const compressed = typeof data !== 'string';
    const bytes = compressed ? data.size : plain.size;
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers, ...(compressed ? { 'Content-Encoding': 'gzip' } : {}) },
      body: data,
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs + Math.ceil(bytes / 8192) * 1000) : undefined,
    });
  };
  const response = await send(body);
  if (body !== json) {
    // Older servers used JSON validation before they supported Content-Encoding.
    // An explicit validation rejection is safe to retry with the same revision.
    const error = response.status === 400 ? await response.clone().json().catch(() => ({})) : {};
    if (response.status === 415 || error.error === 'invalid_json' || error.error === 'invalid_config') {
      boardGzipRejected = true;
      return send(json);
    }
  }
  return response;
}
