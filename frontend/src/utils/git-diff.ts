import { fetchProgressJson } from './progress-json'

export async function fetchGitDiff<T>(url: string, signal: AbortSignal, options?: Pick<RequestInit, 'method' | 'headers' | 'body'>): Promise<T | null> {
  try {
    const { data } = await fetchProgressJson(url, { ...options, signal, timeoutMs: 10000 })
    return data as T | null
  } catch {
    return null
  }
}
