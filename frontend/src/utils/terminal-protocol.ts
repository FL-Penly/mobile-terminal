import { Inflate } from 'fflate'

export const OUTPUT_PREFIX = 0x30
export const CONTROL_PREFIX = 0x34
export const DEFLATE_OUTPUT_PREFIX = 0x35
export const FEATURES = ['heartbeat', 'deflate', 'rtt'] as const
export const HEARTBEAT_TIMEOUT_MS = 15000
export const STABLE_CONNECTION_MS = 10000
export const CONNECT_TIMEOUTS_MS = [10000, 15000, 20000]
export const RECONNECT_DELAYS = [500, 1000, 2000, 3000, 5000]
export const RTT_PROBE_INTERVAL_MS = 5000

const encoder = new TextEncoder()

export type ControlMessage =
  | { type: 'hello'; features: string[]; resume?: string }
  | { type: 'tmux-restore'; exists: boolean }
  | { type: 'heartbeat' }
  | { type: 'closed'; reason: string; retry: boolean }
  | { type: 'pong'; id: number }

export const encodeInitMessage = (cols: number, rows: number, blocks?: string[]): Uint8Array => (
  encoder.encode(JSON.stringify({ AuthToken: '', columns: cols, rows, ...(blocks ? { features: [...FEATURES, 'attach-cache', 'attach-resume'], blocks } : { features: FEATURES }) }))
)

export const parseControlMessage = (payload: Uint8Array): ControlMessage | null => {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(payload))
    if (!value || typeof value !== 'object' || !('type' in value)) return null
    if (value.type === 'tmux-restore' && 'exists' in value && typeof value.exists === 'boolean') {
      return { type: 'tmux-restore', exists: value.exists }
    }
    if (value.type === 'heartbeat') return { type: 'heartbeat' }
    if (value.type === 'hello' && 'features' in value && Array.isArray(value.features)
      && value.features.every(feature => typeof feature === 'string')) {
      const resume = 'resume' in value && typeof value.resume === 'string' && /^[0-9a-f]{32}$/.test(value.resume) ? value.resume : undefined
      return { type: 'hello', features: value.features, resume }
    }
    if (value.type === 'pong' && 'id' in value && typeof value.id === 'number') {
      return { type: 'pong', id: value.id }
    }
    if (value.type === 'closed' && 'reason' in value && typeof value.reason === 'string'
      && 'retry' in value && typeof value.retry === 'boolean') {
      return { type: 'closed', reason: value.reason, retry: value.retry }
    }
  } catch { /* Ignore unknown or malformed controls from a different protocol version. */ }
  return null
}


export const encodePingMessage = (id: number): Uint8Array => (
  encoder.encode(`4${JSON.stringify({ type: 'ping', id })}`)
)

export const reconnectDelay = (attempt: number): number => (
  RECONNECT_DELAYS[Math.min(Math.max(attempt - 1, 0), RECONNECT_DELAYS.length - 1)]
)

export const connectTimeout = (attempt: number): number => (
  CONNECT_TIMEOUTS_MS[Math.min(Math.max(attempt, 0), CONNECT_TIMEOUTS_MS.length - 1)]
)

export const createOutputInflater = (onData: (chunk: Uint8Array) => void) => {
  const inflater = new Inflate(chunk => { if (chunk.length) onData(chunk) })
  return { push: (data: Uint8Array): void => inflater.push(data, false) }
}
