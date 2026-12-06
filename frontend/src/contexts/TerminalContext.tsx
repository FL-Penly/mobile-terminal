import React, { createContext, useContext, useEffect, useRef, useState, useCallback, useMemo } from 'react'
import {
  CONTROL_PREFIX, OUTPUT_PREFIX, DEFLATE_OUTPUT_PREFIX, createOutputInflater, HEARTBEAT_TIMEOUT_MS,
  STABLE_CONNECTION_MS, encodeInitMessage, parseControlMessage, reconnectDelay, connectTimeout,
  encodePingMessage, RTT_PROBE_INTERVAL_MS, type ControlMessage,
} from '../utils/terminal-protocol'
import { currentTargetRevision, withTargetChange } from '../utils/terminal-target-change'
import { AttachCache } from '../utils/attach-cache'
import { uploadTerminalFile } from '../utils/file-upload'
import type { EncodedKey, TerminalKeystroke } from '../utils/terminal-keys'
import { findHerdrFallbackPane, isMissingHerdrPaneReason } from '../utils/terminal-api'
import { paneFromLocation, updatePaneLocation } from '../utils/terminal-location'
import { markStartup } from '../utils/startup-timing'
import {
  adaptiveConnectTimeout, adaptiveLivenessTimeout, isProbeTrustworthy, recordRttLowerBound, recordRttSample, requestSignal,
} from '../utils/network-quality'

const encoder = new TextEncoder()
const MAX_EARLY_CHUNKS = 200

export type InputFailureReason = 'disconnected' | 'terminalUnavailable' | 'sendFailed' | 'unsafeMultiline'

export type InputSendResult =
  | { ok: true; byteLength: number }
  | { ok: false; reason: InputFailureReason; message?: string }

export type PasteInputHandler = (text: string) => InputSendResult
export type KeyInputResult = InputSendResult | Extract<EncodedKey, { ok: false }>
export type KeyInputHandler = (stroke: TerminalKeystroke) => KeyInputResult

export type TerminalMux = 'tmux' | 'herdr'

export interface SubmitTextOptions {
  /** Press Enter after the paste, e.g. to send a prompt to the agent. */
  submit?: boolean
}

const SUBMIT_DELAY_MS = 120

export interface TerminalContextValue {
  connectionState: 'connecting' | 'connected' | 'disconnected' | 'reconnecting'
  
  sendInput: (text: string) => InputSendResult
  uploadFile: (file: File) => Promise<void>

  pasteInput: (text: string) => InputSendResult

  submitText: (text: string, options?: SubmitTextOptions) => Promise<InputSendResult>

  registerPasteHandler: (handler: PasteInputHandler) => () => void
  registerKeyHandler: (handler: KeyInputHandler) => () => void
  sendKeystroke: KeyInputHandler
  
  sendKey: (key: 'ESC' | 'TAB' | 'SHIFT_TAB' | 'ENTER' | 'SHIFT_ENTER' | 'CTRL_C' | 'ARROW_UP' | 'ARROW_DOWN' | 'ARROW_LEFT' | 'ARROW_RIGHT' | 'PAGE_UP' | 'PAGE_DOWN' | 'CTRL_L') => void
  
  subscribeOutput: (callback: (data: string | Uint8Array) => void) => () => void
  
  sendControl: (byte: number) => void
  
  terminalRef: React.RefObject<HTMLDivElement>

  resize: (cols: number, rows: number) => void

  reconnect: () => void
  
  reconnectAttempt: number

  clientTty: string | null
  setClientTty: (tty: string) => void

  mux: TerminalMux

  paneId: string | null

  switchTerminal: (mux: TerminalMux, paneId?: string) => void

  disconnectReason: string | null

}

const TerminalContext = createContext<TerminalContextValue | null>(null)

export const useTerminal = () => {
  const context = useContext(TerminalContext)
  if (!context) {
    throw new Error('useTerminal must be used within a TerminalProvider')
  }
  return context
}

const KEY_SEQUENCES: Record<string, string> = {
  'ESC': '\x1b',
  'TAB': '\t',
  'SHIFT_TAB': '\x1b[Z',
  'ENTER': '\r',
  'SHIFT_ENTER': '\x1b[13;2u',
  'CTRL_C': '\x03',
  'ARROW_UP': '\x1b[A',
  'ARROW_DOWN': '\x1b[B',
  'ARROW_RIGHT': '\x1b[C',
  'ARROW_LEFT': '\x1b[D',
  'PAGE_UP': '\x1b[5~',
  'PAGE_DOWN': '\x1b[6~',
  'CTRL_L': '\x0c',
}

const TMUX_SESSION_KEY = 'ttyd_last_tmux_session'

// Keep long stored names out of the WebSocket handshake and the restore lookup URL.
function tmuxRestoreQuery(name: string): string {
  const query = new URLSearchParams({ restore_session: name }).toString()
  return query.length <= 1024 ? query : ''
}
const TARGET_SWITCH_DELAY = 70

interface TerminalTarget {
  mux: TerminalMux
  paneId: string | null
}

const readTerminalTarget = (): TerminalTarget => {
  const paneId = paneFromLocation(new URL(window.location.href))
  return paneId
    ? { mux: 'herdr', paneId }
    : { mux: 'tmux', paneId: null }
}

const sameTerminalTarget = (left: TerminalTarget, right: TerminalTarget) => (
  left.mux === right.mux && left.paneId === right.paneId
)

const pageOwnsHerdrFocus = () => (
  document.visibilityState === 'visible'
)

export const TerminalProvider: React.FC<{
  children: React.ReactNode
  onUnsentUpload?: (path: string) => void
}> = ({ children, onUnsentUpload }) => {
  const keyHandlerRef = useRef<KeyInputHandler | null>(null)
  const [target, setTarget] = useState<TerminalTarget>(readTerminalTarget)
  const targetRef = useRef<TerminalTarget>(target)
  const terminalRef = useRef<HTMLDivElement>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const pasteHandlerRef = useRef<PasteInputHandler | null>(null)
  const listenersRef = useRef<Set<(data: string | Uint8Array) => void>>(new Set())
  const [connectionState, setConnectionState] = useState<'connecting' | 'connected' | 'disconnected' | 'reconnecting'>('connecting')
  const [reconnectAttempt, setReconnectAttempt] = useState(0)
  const reconnectTimerRef = useRef<number | null>(null)
  const targetSwitchTimerRef = useRef<number | null>(null)
  const pendingTargetRef = useRef<TerminalTarget | null>(null)
  const connectionGenerationRef = useRef(0)
  const reconnectAttemptRef = useRef(0)
  const connectionCleanupRef = useRef<(() => void) | null>(null)
  const automaticReconnectBlockedRef = useRef(false)
  const herdrOwnershipSuspendedRef = useRef(!pageOwnsHerdrFocus())
  const lastConnectedTimeRef = useRef<number>(0)
  const [clientTty, setClientTty] = useState<string | null>(null)
  const [disconnectReason, setDisconnectReason] = useState<string | null>(null)
  const clientTtyRef = useRef<string | null>(null)
  
  const hasMeasuredSize = useRef(false)
  const dimensionsRef = useRef({ cols: 80, rows: 24 })

  const earlyOutputRef = useRef<Uint8Array[]>([])
  const hasSubscribersRef = useRef(false)

  const writeBufferRef = useRef<Uint8Array[]>([])
  const writeTotalRef = useRef(0)
  const rafIdRef = useRef<number | null>(null)

  const flushBuffer = useCallback(() => {
    const chunks = writeBufferRef.current
    if (chunks.length === 0) return
    
    let combined: Uint8Array
    if (chunks.length === 1) {
      combined = chunks[0]
    } else {
      combined = new Uint8Array(writeTotalRef.current)
      let offset = 0
      for (const chunk of chunks) {
        combined.set(chunk, offset)
        offset += chunk.length
      }
    }
    
    writeBufferRef.current = []
    writeTotalRef.current = 0
    
    if (!hasSubscribersRef.current) {
      if (earlyOutputRef.current.length >= MAX_EARLY_CHUNKS) {
        earlyOutputRef.current.shift()
      }
      earlyOutputRef.current.push(combined)
      return
    }
    listenersRef.current.forEach(listener => listener(combined))
  }, [])

  const onRestoreTty = useRef<((tty: string) => void) | null>(null)
  const setClientTtyValue = useCallback((tty: string) => {
    clientTtyRef.current = tty
    setClientTty(tty)
    // The WS fast path and xterm's streaming OSC parser can both see this marker.
    const ready = onRestoreTty.current
    onRestoreTty.current = null
    ready?.(tty)
  }, [])

  const restoreTmuxSession = useCallback(async (ws: WebSocket, tty: string, savedSession: string) => {
    const stillWanted = () => wsRef.current === ws && ws.readyState === WebSocket.OPEN
      && !pendingTargetRef.current && clientTtyRef.current === tty
      && sessionStorage.getItem(TMUX_SESSION_KEY) === savedSession
    const query = new URLSearchParams(tmuxRestoreQuery(savedSession))
    query.set('client_tty', tty)
    for (let attempt = 0; attempt < 10 && stillWanted(); attempt++) {
      const revision = currentTargetRevision()
      if (revision === null) return
      let retryDelay = 500
      try {
        const response = await fetch(`/api/tmux/list?${query}`, { signal: requestSignal(3000), cache: 'no-store' })
        if (!response.ok) return
        const data: { sessionExists?: boolean; sessions?: { name: string }[]; currentSession?: string | null } = await response.json()
        if (!stillWanted() || currentTargetRevision() !== revision) return
        // Older servers return the full list for the same URL.
        if (!(data.sessionExists ?? data.sessions?.some(session => session.name === savedSession))) {
          sessionStorage.removeItem(TMUX_SESSION_KEY)
          return
        }
        if (data.currentSession === savedSession) return
        if (data.currentSession) {
          const params = new URLSearchParams({ session: savedSession, client_tty: tty })
          const switched = await withTargetChange(() => fetch(`/api/tmux/switch?${params}`, { signal: requestSignal(3000) }))
          if (switched.ok) return
        } else if (attempt === 0) {
          // The shell emits its tty before tmux attaches. Older servers may
          // still be configuring that client when the first lookup returns.
          retryDelay = 75
        }
      } catch { /* The tmux client may still be attaching. */ }
      if (!stillWanted() || attempt === 9) return
      const beforeRetry = currentTargetRevision()
      await new Promise(resolve => setTimeout(resolve, retryDelay))
      if (currentTargetRevision() !== beforeRetry) return
    }
  }, [])

  const retireConnection = useCallback((clearScreen: boolean) => {
    const generation = connectionGenerationRef.current + 1
    connectionGenerationRef.current = generation
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    connectionCleanupRef.current?.()
    connectionCleanupRef.current = null
    const previous = wsRef.current
    wsRef.current = null
    if (previous) {
      previous.onopen = null
      previous.onmessage = null
      previous.onclose = null
      previous.onerror = null
      previous.close()
    }
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    writeBufferRef.current = []
    writeTotalRef.current = 0
    earlyOutputRef.current = []
    if (clearScreen) listenersRef.current.forEach(listener => listener('\x1bc'))
    clientTtyRef.current = null
    setClientTty(null)
    return generation
  }, [])

  const previousAttach = useRef<{ pane: string; cache: AttachCache; resume?: string } | null>(null)
  const connectRef = useRef<(nextTarget: TerminalTarget, generation: number, reconnecting: boolean) => void>(() => undefined)
  const switchTerminalRef = useRef<(mux: TerminalMux, paneId?: string) => void>(() => undefined)

  const connect = useCallback((nextTarget: TerminalTarget, generation: number, reconnecting: boolean) => {
    if (generation !== connectionGenerationRef.current) return
    if (nextTarget.mux === 'herdr' && herdrOwnershipSuspendedRef.current) {
      setConnectionState('disconnected')
      return
    }
    const existing = wsRef.current
    if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) return

    setConnectionState(reconnecting ? 'reconnecting' : 'connecting')

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const host = window.location.host
    const path = window.location.pathname.replace(/\/$/, '')
    const wsParams = nextTarget.mux === 'herdr'
      ? `?mux=herdr&pane=${encodeURIComponent(nextTarget.paneId ?? '')}`
      : ''
    const saved = previousAttach.current?.pane === nextTarget.paneId ? previousAttach.current : null
    const previous = saved ? [...saved.cache.blocks] : []
    const retained = nextTarget.mux === 'herdr' ? new AttachCache() : null
    const resume = previous.length && saved?.resume ? `tty.herdr.resume.${saved.resume}.${previous.length}` : null
    const initial = (previous.length === 0 || resume) && hasMeasuredSize.current ? dimensionsRef.current : null
    const protocols = !initial ? ['tty'] : resume ? [resume, 'tty']
      : retained ? ['tty.herdr.v2', 'tty.herdr.v1', 'tty'] : ['tty.pty.v1', 'tty']
    const sizeQuery = initial ? `${wsParams ? '&' : '?'}size=${initial.cols}x${initial.rows}` : ''
    const savedSession = nextTarget.mux === 'tmux' ? sessionStorage.getItem(TMUX_SESSION_KEY) : null
    const preferred = savedSession ? tmuxRestoreQuery(savedSession) : ''
    const restoreQuery = preferred ? `${sizeQuery ? '&' : '?'}${preferred}` : ''
    const wsUrl = `${protocol}//${host}${path}/ws${wsParams}${sizeQuery}${restoreQuery}`

    const attemptStartedAt = Date.now()
    let opened = false
    let receivedOutput = false
    markStartup('ws-start')
    const ws = new WebSocket(wsUrl, protocols)
    ws.binaryType = 'arraybuffer'
    wsRef.current = ws

    let cacheAccepted = false
    let packed = false
    let inflater: ReturnType<typeof createOutputInflater> | null = null
    let livenessTimer: number | null = null
    let probeTimer: number | null = null
    let probeId = 0
    let outstandingProbe: { id: number; sentAt: number } | null = null
    let stableTimer: number | null = null
    let deadline = 0
    let closedControl: Extract<ControlMessage, { type: 'closed' }> | null = null
    const isCurrent = () => generation === connectionGenerationRef.current && wsRef.current === ws

    const scheduleReconnect = (reason: string) => {
      if (!isCurrent()) return
      flushBuffer()
      const nextGeneration = retireConnection(false)
      const missingPaneId = nextTarget.mux === 'herdr' && isMissingHerdrPaneReason(reason) ? nextTarget.paneId : null
      automaticReconnectBlockedRef.current = Boolean(missingPaneId) || closedControl?.retry === false
      setDisconnectReason(reason)
      setConnectionState('disconnected')
      if (missingPaneId) {
        void findHerdrFallbackPane(missingPaneId).then(fallbackPaneId => {
          if (!fallbackPaneId || nextGeneration !== connectionGenerationRef.current || pendingTargetRef.current) return
          console.warn(`[Terminal] Herdr pane ${missingPaneId} is gone; switching to ${fallbackPaneId}`)
          switchTerminalRef.current('herdr', fallbackPaneId)
        })
      }
      if (automaticReconnectBlockedRef.current) {
        reconnectAttemptRef.current = 0
        setReconnectAttempt(0)
        return
      }
      if ((nextTarget.mux === 'herdr' && herdrOwnershipSuspendedRef.current)
        || document.visibilityState !== 'visible') return
      reconnectAttemptRef.current += 1
      setReconnectAttempt(reconnectAttemptRef.current)
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null
        if (document.visibilityState === 'visible') {
          connectRef.current(targetRef.current, nextGeneration, true)
        }
      }, Math.max(0, reconnectDelay(reconnectAttemptRef.current) - (opened ? 0 : Date.now() - attemptStartedAt)))
    }

    const connectTimer = window.setTimeout(() => {
      scheduleReconnect('Connection timed out')
    }, adaptiveConnectTimeout(connectTimeout(reconnectAttemptRef.current)))
    connectionCleanupRef.current = () => {
      onRestoreTty.current = null
      window.clearTimeout(connectTimer)
      if (probeTimer !== null) window.clearInterval(probeTimer)
      if (stableTimer !== null) window.clearTimeout(stableTimer)
      if (livenessTimer !== null) window.clearTimeout(livenessTimer)
    }

    ws.onopen = () => {
      if (!isCurrent()) return
      markStartup('ws-open')
      opened = true
      window.clearTimeout(connectTimer)
      setConnectionState('connected')
      setDisconnectReason(null)
      lastConnectedTimeRef.current = Date.now()
      clientTtyRef.current = null
      setClientTty(null)
      const { cols, rows } = dimensionsRef.current
      try {
        if (initial && ws.protocol !== 'tty' && protocols.includes(ws.protocol)) {
          if (cols !== initial.cols || rows !== initial.rows) {
            ws.send(encoder.encode('1' + JSON.stringify({ columns: cols, rows })))
          }
        } else {
          ws.send(encodeInitMessage(cols, rows, retained ? previous.map(([key]) => key) : undefined))
        }
      } catch (error) {
        console.error('[Terminal] Initialization failed:', error)
        scheduleReconnect('Connection initialization failed')
        return
      }
      stableTimer = window.setTimeout(() => {
        if (!isCurrent()) return
        reconnectAttemptRef.current = 0
        setReconnectAttempt(0)
      }, STABLE_CONNECTION_MS)
      if (savedSession) {
        onRestoreTty.current = tty => {
          void restoreTmuxSession(ws, tty, savedSession).catch(error => console.error('[Terminal] Restore failed:', error))
        }
      }
    }

    const handleOutputChunk = (payload: Uint8Array) => {
      if (packed && retained) payload = retained.unpack(payload, previous)
      if (!receivedOutput && payload.length > 0) {
        receivedOutput = true
        markStartup('first-output')
      }
      if (nextTarget.mux === 'tmux' && !clientTtyRef.current && payload.includes(0x5d)) {
        const text = new TextDecoder().decode(payload)
        const match = text.match(/\]7337;(\/dev\/[A-Za-z0-9/]+)(?:\x07|\x1b\\)/)
        if (match) setClientTtyValue(match[1])
      }
      writeBufferRef.current.push(payload)
      writeTotalRef.current += payload.length
      const SAFETY_VALVE = 512 * 1024
      if (rafIdRef.current === null) {
        // Start parsing an isolated echo immediately. During a burst, combine
        // subsequent packets until the next paint or the byte limit.
        flushBuffer()
        const drain = () => {
          if (writeBufferRef.current.length === 0) {
            rafIdRef.current = null
          } else {
            flushBuffer()
            rafIdRef.current = requestAnimationFrame(drain)
          }
        }
        rafIdRef.current = requestAnimationFrame(drain)
      } else if (writeTotalRef.current > SAFETY_VALVE) {
        flushBuffer()
      }
    }

    ws.onmessage = (event) => {
      if (!isCurrent()) return
      if (livenessTimer !== null) deadline = Date.now() + adaptiveLivenessTimeout(HEARTBEAT_TIMEOUT_MS)
      const data = new Uint8Array(event.data as ArrayBuffer)
      if (data.length === 0) return
      const command = data[0]
      if (command === CONTROL_PREFIX) {
        const control = parseControlMessage(data.subarray(1))
        if (control?.type === 'tmux-restore') {
          // A direct-attach server confirms its live lookup before emitting
          // terminal output. Only older servers need the tty-based HTTP path.
          if (preferred && onRestoreTty.current) {
            onRestoreTty.current = null
            if (!control.exists && !pendingTargetRef.current && sessionStorage.getItem(TMUX_SESSION_KEY) === savedSession) {
              sessionStorage.removeItem(TMUX_SESSION_KEY)
            }
          }
        } else if (control?.type === 'hello') {
          cacheAccepted = Boolean(retained && control.features.includes('attach-cache'))
          previousAttach.current = cacheAccepted && retained && nextTarget.paneId
            ? { pane: nextTarget.paneId, cache: retained, resume: control.resume } : null
          if (control.features.includes('deflate') && inflater === null) {
            inflater = createOutputInflater(handleOutputChunk)
          }
          if (control.features.includes('rtt') && probeTimer === null) {
            const probe = () => {
              if (!isCurrent() || ws.readyState !== WebSocket.OPEN) return
              // One probe in flight: a late answer still yields a true sample.
              if (outstandingProbe && isProbeTrustworthy(outstandingProbe.sentAt)) {
                recordRttLowerBound(Date.now() - outstandingProbe.sentAt)
                return
              }
              probeId += 1
              try {
                ws.send(encodePingMessage(probeId))
                outstandingProbe = { id: probeId, sentAt: Date.now() }
              } catch (error) {
                console.error('[Terminal] Latency probe failed:', error)
              }
            }
            probe()
            probeTimer = window.setInterval(probe, RTT_PROBE_INTERVAL_MS)
          }
          if (control.features.includes('heartbeat') && nextTarget.mux === 'herdr' && livenessTimer === null) {
            deadline = Date.now() + adaptiveLivenessTimeout(HEARTBEAT_TIMEOUT_MS)
            const check = () => {
              const remaining = deadline - Date.now()
              if (remaining <= 0) scheduleReconnect('Connection timed out')
              // A new message can shorten an adaptive deadline, but never to
              // less than the base timeout from its arrival.
              else livenessTimer = window.setTimeout(check, Math.min(remaining, HEARTBEAT_TIMEOUT_MS))
            }
            check()
          }
        } else if (control?.type === 'pong') {
          if (outstandingProbe?.id === control.id) {
            if (isProbeTrustworthy(outstandingProbe.sentAt)) recordRttSample(Date.now() - outstandingProbe.sentAt)
            outstandingProbe = null
          }
        } else if (control?.type === 'closed') {
          closedControl = control
          if (!control.retry) {
            automaticReconnectBlockedRef.current = true
            setDisconnectReason(control.reason)
          }
        }
      } else if ((command === 0x36 || command === 0x37) && cacheAccepted && retained) {
        packed = true
        try {
          if (command === 0x37) handleOutputChunk(data.subarray(1))
          else if (inflater) inflater.push(data.subarray(1))
          else throw Error('Compressed attach frame without negotiation')
        } catch { scheduleReconnect('Invalid attach block') }
        finally { packed = false }
      } else if (command === OUTPUT_PREFIX) {
        handleOutputChunk(data.subarray(1))
      } else if (command === DEFLATE_OUTPUT_PREFIX && inflater) {
        try {
          inflater.push(data.subarray(1))
        } catch (error) {
          console.error('[Terminal] Decompression failed:', error)
          scheduleReconnect('Decompression failed')
        }
      } else if (command === 0x31) {
        document.title = new TextDecoder().decode(data.subarray(1))
      }
    }

    ws.onclose = (event) => {
      const reason = event.code === 4404 && nextTarget.mux === 'herdr'
        ? 'Herdr terminal is no longer available'
        : closedControl?.reason || event.reason || (nextTarget.mux === 'herdr' ? 'Herdr terminal connection closed' : 'Connection lost')
      scheduleReconnect(reason)
    }

    ws.onerror = (error) => {
      if (generation !== connectionGenerationRef.current || wsRef.current !== ws) return
      console.error('[Terminal] WebSocket error', error)
      if (nextTarget.mux === 'herdr') setDisconnectReason('Unable to reach the Herdr terminal controller')
    }
  }, [restoreTmuxSession, setClientTtyValue, flushBuffer, retireConnection])

  connectRef.current = connect

  const replaceConnection = useCallback((nextTarget: TerminalTarget, reconnecting: boolean) => {
    const generation = retireConnection(!reconnecting)
    setDisconnectReason(null)
    automaticReconnectBlockedRef.current = false
    reconnectAttemptRef.current = 0
    setReconnectAttempt(0)
    if (nextTarget.mux === 'herdr' && herdrOwnershipSuspendedRef.current) {
      setConnectionState('disconnected')
      return
    }
    connectRef.current(nextTarget, generation, reconnecting)
  }, [retireConnection])

  const suspendHerdrOwnership = useCallback(() => {
    const alreadySuspended = herdrOwnershipSuspendedRef.current
    herdrOwnershipSuspendedRef.current = true
    if (targetRef.current.mux !== 'herdr') return

    const previous = wsRef.current
    if (alreadySuspended && !previous && reconnectTimerRef.current === null) return

    retireConnection(false)
    setConnectionState('disconnected')
    reconnectAttemptRef.current = 0
    setReconnectAttempt(0)
    if (!automaticReconnectBlockedRef.current) {
      setDisconnectReason(null)
    }
  }, [retireConnection])

  const resumeHerdrOwnership = useCallback(() => {
    if (document.visibilityState !== 'visible') return
    herdrOwnershipSuspendedRef.current = false
    if (targetRef.current.mux !== 'herdr' || automaticReconnectBlockedRef.current) return

    const ws = wsRef.current
    const isActive = ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
    if (!isActive) replaceConnection(targetRef.current, true)
  }, [replaceConnection])

  const switchTerminal = useCallback((mux: TerminalMux, paneId?: string) => {
    const nextTarget: TerminalTarget = mux === 'herdr' && paneId
      ? { mux: 'herdr', paneId }
      : { mux: 'tmux', paneId: null }
    if (targetSwitchTimerRef.current) {
      window.clearTimeout(targetSwitchTimerRef.current)
      targetSwitchTimerRef.current = null
    }
    pendingTargetRef.current = nextTarget
    if (sameTerminalTarget(targetRef.current, nextTarget)) {
      pendingTargetRef.current = null
      return
    }
    targetSwitchTimerRef.current = window.setTimeout(() => {
      const pendingTarget = pendingTargetRef.current
      if (!pendingTarget || !sameTerminalTarget(pendingTarget, nextTarget)) return
      pendingTargetRef.current = null
      targetSwitchTimerRef.current = null
      targetRef.current = nextTarget
      setTarget(nextTarget)

      const url = new URL(window.location.href)
      updatePaneLocation(url, nextTarget.paneId, url.protocol === 'http:' && window.isSecureContext === false)
      window.history.replaceState(window.history.state, '', url)

      replaceConnection(nextTarget, false)
    }, TARGET_SWITCH_DELAY)
  }, [replaceConnection])

  switchTerminalRef.current = switchTerminal

  const reconnect = useCallback(() => {
    replaceConnection(targetRef.current, true)
  }, [replaceConnection])

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        if (reconnectTimerRef.current !== null) {
          window.clearTimeout(reconnectTimerRef.current)
          reconnectTimerRef.current = null
        }
        suspendHerdrOwnership()
        return
      }
      if (targetRef.current.mux === 'herdr') {
        resumeHerdrOwnership()
        return
      }

      const ws = wsRef.current
      const isDisconnected = !ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING

      if (isDisconnected) {
        console.log('[Terminal] Page became visible, connection lost — reconnecting immediately')
        replaceConnection(targetRef.current, true)
      } else if (ws.readyState === WebSocket.OPEN) {
        // Mobile browsers may freeze WebSocket without firing onclose; probe with a resize msg
        const timeSinceConnect = Date.now() - lastConnectedTimeRef.current
        if (timeSinceConnect > 30000) {
          const { cols, rows } = dimensionsRef.current
          const resizeMsg = JSON.stringify({ AuthToken: '', columns: cols, rows: rows })
          try {
            ws.send(encoder.encode('1' + resizeMsg))
          } catch {
            console.log('[Terminal] Connection stale on visibility change — forcing reconnect')
            ws.close()
          }
        }
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [replaceConnection, resumeHerdrOwnership, suspendHerdrOwnership])

  useEffect(() => {
    const handleOnline = () => {
      const ws = wsRef.current
      if (ws?.readyState === WebSocket.OPEN || automaticReconnectBlockedRef.current
        || document.visibilityState !== 'visible'
        || (targetRef.current.mux === 'herdr' && herdrOwnershipSuspendedRef.current)) return
      replaceConnection(targetRef.current, true)
    }
    window.addEventListener('online', handleOnline)
    return () => window.removeEventListener('online', handleOnline)
  }, [replaceConnection])

  useEffect(() => {
    replaceConnection(targetRef.current, false)
    return () => {
      connectionCleanupRef.current?.()
      connectionCleanupRef.current = null
      connectionGenerationRef.current += 1
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current)
      }
      if (targetSwitchTimerRef.current) {
        window.clearTimeout(targetSwitchTimerRef.current)
      }
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = null
      }
      if (wsRef.current) {
        wsRef.current.onopen = null
        wsRef.current.onmessage = null
        wsRef.current.onclose = null
        wsRef.current.onerror = null
        wsRef.current.close()
      }
    }
  }, [replaceConnection])

  const sendInput = useCallback((text: string): InputSendResult => {
    const ws = wsRef.current
    if (pendingTargetRef.current || !ws || ws.readyState !== WebSocket.OPEN) {
      return { ok: false, reason: 'disconnected' }
    }

    const buf = encoder.encode('0' + text)
    try {
      ws.send(buf)
      return { ok: true, byteLength: buf.byteLength - 1 }
    } catch (err) {
      console.error('[Terminal] Failed to send input:', err)
      return { ok: false, reason: 'sendFailed' }
    }
  }, [])

  const pasteInput = useCallback((text: string): InputSendResult => {
    const handler = pasteHandlerRef.current
    if (!handler) return { ok: false, reason: 'terminalUnavailable' }
    return handler(text)
  }, [])

  const uploadFile = useCallback(async (file: File) => {
    const ws = wsRef.current
    const generation = connectionGenerationRef.current
    const revision = currentTargetRevision()
    const canSend = revision !== null && ws?.readyState === WebSocket.OPEN && !pendingTargetRef.current
    const path = await uploadTerminalFile(file)
    if (canSend && revision === currentTargetRevision() && generation === connectionGenerationRef.current && ws === wsRef.current
      && targetRef.current.paneId === paneFromLocation(new URL(window.location.href))
      && sendInput(path).ok) return
    onUnsentUpload?.(path)
  }, [onUnsentUpload, sendInput])

  const submitText = useCallback(async (text: string, options: SubmitTextOptions = {}): Promise<InputSendResult> => {
    if (pendingTargetRef.current) return { ok: false, reason: 'disconnected' }
    const generation = connectionGenerationRef.current
    const currentTarget = targetRef.current
    const submit = options.submit === true
    if (currentTarget.mux !== 'herdr' || (!submit && !/\r|\n/.test(text))) {
      const result = pasteInput(text)
      if (!result.ok || !submit) return result
      // Let the program finish reading the bracketed paste before Enter arrives.
      await new Promise(resolve => window.setTimeout(resolve, SUBMIT_DELAY_MS))
      if (generation !== connectionGenerationRef.current) return { ok: false, reason: 'disconnected' }
      const enter = sendInput('\r')
      return enter.ok ? result : enter
    }
    if (!currentTarget.paneId) {
      return { ok: false, reason: 'terminalUnavailable' }
    }

    try {
      // Address the original terminal even if the phone switches tabs before submission finishes.
      const response = await fetch(
        `/api/herdr/paste?pane=${encodeURIComponent(currentTarget.paneId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(submit ? { text, submit } : { text }),
          signal: requestSignal(30000),
        },
      )
      const payload: unknown = await response.json().catch(() => null)
      if (!response.ok) {
        const message = payload && typeof payload === 'object' && 'message' in payload
          && typeof payload.message === 'string'
          ? payload.message
          : `Herdr paste failed (${response.status})`
        return { ok: false, reason: 'sendFailed', message }
      }
      const byteLength = payload && typeof payload === 'object' && 'byteLength' in payload
        && typeof payload.byteLength === 'number'
        ? payload.byteLength
        : new TextEncoder().encode(text).byteLength
      return { ok: true, byteLength }
    } catch (err) {
      console.error('[Terminal] Failed to paste into Herdr pane:', err)
      return {
        ok: false,
        reason: 'sendFailed',
        message: '无法将内容粘贴到 Herdr pane，内容已保留，请重试。',
      }
    }
  }, [pasteInput, sendInput])

  const registerPasteHandler = useCallback((handler: PasteInputHandler) => {
    pasteHandlerRef.current = handler
    return () => {
      if (pasteHandlerRef.current === handler) pasteHandlerRef.current = null
    }
  }, [])

  const registerKeyHandler = useCallback((handler: KeyInputHandler) => {
    keyHandlerRef.current = handler
    return () => {
      if (keyHandlerRef.current === handler) keyHandlerRef.current = null
    }
  }, [])

  const sendKeystroke = useCallback<KeyInputHandler>((stroke) => {
    if (pendingTargetRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      return { ok: false, reason: 'disconnected' }
    }
    return keyHandlerRef.current?.(stroke) ?? { ok: false, reason: 'terminalUnavailable' }
  }, [])

  const sendKey = useCallback((key: keyof typeof KEY_SEQUENCES) => {
    const sequence = KEY_SEQUENCES[key]
    if (sequence) {
      sendInput(sequence)
    }
  }, [sendInput])

  const subscribeOutput = useCallback((callback: (data: string | Uint8Array) => void) => {
    listenersRef.current.add(callback)
    if (!hasSubscribersRef.current) {
      hasSubscribersRef.current = true
      const buffered = earlyOutputRef.current
      earlyOutputRef.current = []
      for (const chunk of buffered) {
        callback(chunk)
      }
    }
    return () => {
      listenersRef.current.delete(callback)
    }
  }, [])

  const sendControl = useCallback((byte: number) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(new Uint8Array([byte]))
    }
  }, [])

  const resize = useCallback((cols: number, rows: number) => {
    if (hasMeasuredSize.current && dimensionsRef.current.cols === cols && dimensionsRef.current.rows === rows) return
    hasMeasuredSize.current = true
    dimensionsRef.current = { cols, rows }
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      const resizeMsg = JSON.stringify({ AuthToken: '', columns: cols, rows: rows })
      wsRef.current.send(encoder.encode('1' + resizeMsg))
    }
  }, [])

  const contextValue = useMemo(() => ({
    connectionState,
    sendInput,
    uploadFile,
    pasteInput,
    submitText,
    registerPasteHandler,
    registerKeyHandler,
    sendKeystroke,
    sendKey,
    subscribeOutput,
    sendControl,
    terminalRef,
    resize,
    reconnect,
    reconnectAttempt,
    clientTty,
    setClientTty: setClientTtyValue,
    mux: target.mux,
    paneId: target.paneId,
    switchTerminal,
    disconnectReason,
  }), [connectionState, sendInput, uploadFile, pasteInput, submitText, registerPasteHandler, registerKeyHandler, sendKeystroke, sendKey, subscribeOutput, sendControl, terminalRef, resize, reconnect, reconnectAttempt, clientTty, setClientTtyValue, target, switchTerminal, disconnectReason])

  return (
    <TerminalContext.Provider value={contextValue}>
      {children}
    </TerminalContext.Provider>
  )
}
