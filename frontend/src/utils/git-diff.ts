import { fetchProgressJson } from './progress-json'

export async function fetchGitDiff<T>(url: string, signal: AbortSignal, postJson?: { json: string; acceptsGzip: boolean }): Promise<T | null> {
  try {
    const { data } = await fetchProgressJson(url, { postJson, signal, timeoutMs: 10000 })
    return data as T | null
  } catch {
    return null
  }
}
