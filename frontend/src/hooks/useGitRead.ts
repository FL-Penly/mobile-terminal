import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { fetchProgressJson } from '../utils/progress-json'

// A read belongs to one open panel and one terminal URL. A write can finish
// after that panel has closed, so even starting its follow-up read needs a guard.
export function useGitRead<T>(url: string, open: boolean, publish: (value: T) => void, timeoutMs = 10000) {
  const saved = useRef<{ url: string; etag: string; value: T } | null>(null)
  const scope = useMemo(() => ({ open: false, request: null as AbortController | null }), [url, open])
  useLayoutEffect(() => {
    scope.open = open
    return () => {
      scope.open = false
      scope.request?.abort()
    }
  }, [scope, open])

  return useCallback(async (): Promise<T | null> => {
    if (!scope.open) return null
    scope.request?.abort()
    const request = new AbortController()
    scope.request = request
    const previous = saved.current?.url === url ? saved.current : null
    try {
      const { response, data } = await fetchProgressJson(url, {
        timeoutMs, signal: request.signal, cache: 'no-store',
        headers: previous ? { 'If-None-Match': previous.etag } : undefined,
      })
      if (request.signal.aborted) return null
      if (response.status === 304 && previous) return previous.value
      if (!response.ok || data === null) return null
      const value = data as T
      const etag = response.headers.get('etag')
      saved.current = etag ? { url, etag, value } : null
      publish(value)
      return value
    } catch {
      return null
    } finally {
      if (scope.request === request) scope.request = null
    }
  }, [scope, url, publish, timeoutMs])
}
