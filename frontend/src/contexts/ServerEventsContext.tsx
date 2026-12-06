import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useTerminal } from './TerminalContext'
import { mapHerdrSessions, type HerdrListPayload } from '../utils/herdr-sessions'
import { withTerminalTarget } from '../utils/terminal-api'
import { createPollThrottle, isNetworkDegraded, requestSignal } from '../utils/network-quality'

const POLL_INTERVAL = 5000
// Herdr hides pane mouse modes, so these agents scroll Herdr's scrollback instead of receiving
// wheel sequences that would arrive as typed text.
const NO_MOUSE_AGENTS = new Set(['cursor'])

interface RawTmuxSession {
  name: string
  windows: number
  attached: boolean
  last_activity: number
  agent_status?: AgentStatus
}

interface RawDiscoveredSession {
  name: string
  path: string
  relativePath: string
  command: string
  attached: boolean
  windows: number
  lastActivity: number
  agentStatus?: AgentStatus
  displayName?: string
  detail?: string
  tabId?: string
  tabLabel?: string
}

interface RawProjectGroup {
  projectRoot: string
  displayName: string
  sessions: RawDiscoveredSession[]
}

interface RawTmuxPayload {
  rows?: string | false
  sessions?: RawTmuxSession[]
  currentSession?: string | null
  scannedAt?: number
  projectGroups?: RawProjectGroup[]
  otherSessions?: RawDiscoveredSession[]
}

// This payload contains discovery rows only. TTY-specific fields always come
// from the enclosing event, including while another list is being decoded.
async function decodeTmuxRows(encoded: string, signal: AbortSignal): Promise<RawTmuxPayload> {
  const raw = atob(encoded)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  const input = new Response(bytes).body
  if (!input) throw new Error('Missing compressed tmux session list')
  const stream = input.pipeThrough(new DecompressionStream('gzip'), { signal })
  const list: RawTmuxPayload = await new Response(stream).json()
  if (!Array.isArray(list.sessions) || !Array.isArray(list.projectGroups) || !Array.isArray(list.otherSessions)) {
    throw new Error('Invalid compressed tmux session list')
  }
  return list
}

export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown'

export interface TmuxSession {
  name: string
  windows: number
  attached: boolean
  lastActivity: number
  hasNewActivity: boolean
  agentStatus?: AgentStatus
}

export interface DiscoveredTmuxSession extends TmuxSession {
  path: string
  relativePath: string
  command: string
  displayName?: string
  detail?: string
  tabId?: string
  tabLabel?: string
}

export interface TmuxProjectGroup {
  projectRoot: string
  displayName: string
  sessions: DiscoveredTmuxSession[]
}

interface ServerEventsContextValue {
  branch: string
  path: string
  tuiActive: boolean
  herdrScrollback: boolean
  tmuxSessions: TmuxSession[]
  projectGroups: TmuxProjectGroup[]
  otherSessions: DiscoveredTmuxSession[]
  herdrPayload: HerdrListPayload | null
  tmuxScannedAt: number
  currentTmuxSession: string | null
  isOffline: boolean
  clientTty: string | null
  sessionsLoaded: boolean
  refresh: () => void
}

interface EventPayload {
  branch?: string
  path?: string
  tuiActive?: boolean
  tmux?: RawTmuxPayload
  herdr?: HerdrListPayload
  event?: unknown
}

const ServerEventsContext = createContext<ServerEventsContextValue | null>(null)

interface TerminalModes {
  tuiActive: boolean
  herdrScrollback: boolean
  turn?: number
}

// Output rendering and input handlers do not need every session-list revision.
const TerminalModesContext = createContext<TerminalModes | null>(null)

export const useTerminalModes = () => {
  const context = useContext(TerminalModesContext)
  if (!context) throw new Error('useTerminalModes must be used within ServerEventsProvider')
  return context
}


export const useServerEvents = () => {
  const context = useContext(ServerEventsContext)
  if (!context) throw new Error('useServerEvents must be used within ServerEventsProvider')
  return context
}

export const ServerEventsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { clientTty, mux, paneId } = useTerminal()
  const clientTtyRef = useRef<string | null>(null)
  const [branch, setBranch] = useState('')
  const [path, setPath] = useState('')
  const [rawSessions, setRawSessions] = useState<RawTmuxSession[]>([])
  const [rawProjectGroups, setRawProjectGroups] = useState<RawProjectGroup[]>([])
  const [rawOtherSessions, setRawOtherSessions] = useState<RawDiscoveredSession[]>([])
  const [tmuxScannedAt, setTmuxScannedAt] = useState(0)
  const [currentTmuxSession, setCurrentTmuxSession] = useState<string | null>(null)
  const [isOffline, setIsOffline] = useState(false)
  const [tuiActive, setTuiActive] = useState(false)
  const [herdrScrollback, setHerdrScrollback] = useState(false)
  const [herdrPayload, setHerdrPayload] = useState<HerdrListPayload | null>(null)
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  const [lastViewedMap, setLastViewedMap] = useState<Record<string, number>>({})
  const targetGeneration = useRef(0)
  useEffect(() => {
    targetGeneration.current += 1
    return () => { targetGeneration.current += 1 }
  }, [mux, paneId, clientTty])
  const herdrRefreshRef = useRef<() => void>(() => undefined)
  const pollIntervalRef = useRef<number | null>(null)
  const agentStatusesRef = useRef<Record<string, AgentStatus>>({})
  const notificationTimersRef = useRef<Record<string, number>>({})

  useEffect(() => {
    if (currentTmuxSession) {
      setLastViewedMap(previous => ({ ...previous, [currentTmuxSession]: Math.floor(Date.now() / 1000) }))
    }
  }, [currentTmuxSession])

  const hasNewActivity = useCallback((name: string, lastActivity: number) => (
    mux !== 'herdr'
    &&
    !!currentTmuxSession
    && name !== currentTmuxSession
    && lastActivity > (lastViewedMap[name] ?? 0)
  ), [currentTmuxSession, lastViewedMap, mux])

  const tmuxSessions = useMemo<TmuxSession[]>(() => rawSessions.map(session => ({
    name: session.name,
    windows: session.windows,
    attached: session.attached,
    lastActivity: session.last_activity,
    hasNewActivity: hasNewActivity(session.name, session.last_activity),
    agentStatus: session.agent_status,
  })), [rawSessions, hasNewActivity])

  const mapDiscovered = useCallback((session: RawDiscoveredSession): DiscoveredTmuxSession => ({
    ...session,
    hasNewActivity: hasNewActivity(session.name, session.lastActivity),
  }), [hasNewActivity])

  const projectGroups = useMemo<TmuxProjectGroup[]>(() => rawProjectGroups.map(group => ({
    ...group,
    sessions: group.sessions.map(mapDiscovered),
  })), [rawProjectGroups, mapDiscovered])

  const otherSessions = useMemo(() => rawOtherSessions.map(mapDiscovered), [rawOtherSessions, mapDiscovered])

  const applyTmux = useCallback((tmux: RawTmuxPayload | undefined) => {
    setRawSessions(tmux?.sessions ?? [])
    setRawProjectGroups(tmux?.projectGroups ?? [])
    setRawOtherSessions(tmux?.otherSessions ?? [])
    setTmuxScannedAt(tmux?.scannedAt ?? 0)
    setCurrentTmuxSession(tmux?.currentSession ?? null)
    setSessionsLoaded(true)
  }, [])

  const applyHerdr = useCallback((payload: HerdrListPayload) => {
    const panes = payload.panes ?? []
    const agents = new Map((payload.agents ?? []).map(agent => [agent.pane_id, agent]))
    const nextStatuses = Object.fromEntries(panes.map(pane => [
      pane.pane_id,
      agents.get(pane.pane_id)?.agent_status ?? pane.agent_status ?? 'unknown',
    ])) as Record<string, AgentStatus>
    for (const [statusPaneId, nextStatus] of Object.entries(nextStatuses)) {
      const previousStatus = agentStatusesRef.current[statusPaneId]
      if (nextStatus === 'working' && notificationTimersRef.current[statusPaneId]) {
        window.clearTimeout(notificationTimersRef.current[statusPaneId])
        delete notificationTimersRef.current[statusPaneId]
      }
      if (previousStatus !== 'working' || !['idle', 'blocked', 'done'].includes(nextStatus)) continue
      if (notificationTimersRef.current[statusPaneId]) {
        window.clearTimeout(notificationTimersRef.current[statusPaneId])
      }
      notificationTimersRef.current[statusPaneId] = window.setTimeout(() => {
        delete notificationTimersRef.current[statusPaneId]
        if (agentStatusesRef.current[statusPaneId] !== nextStatus) return
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          const body = nextStatus === 'blocked'
            ? `${statusPaneId} is waiting for confirmation`
            : `${statusPaneId} is ${nextStatus}`
          new Notification('Rust Terminal agent update', { body, tag: `herdr-${statusPaneId}-${nextStatus}` })
        }
        navigator.vibrate?.(nextStatus === 'blocked' ? [120, 80, 120] : 120)
      }, 1500)
    }
    agentStatusesRef.current = nextStatuses
    const { projectGroups: groups, otherSessions: other } = mapHerdrSessions(payload)
    setRawSessions(panes.map(pane => ({
      name: pane.pane_id,
      windows: 1,
      attached: pane.focused ?? false,
      last_activity: pane.revision ?? 0,
      agent_status: agents.get(pane.pane_id)?.agent_status ?? pane.agent_status ?? 'unknown',
    })))
    setRawProjectGroups(groups)
    setRawOtherSessions(other)
    setHerdrPayload(payload)
    setTmuxScannedAt(Math.floor(Date.now() / 1000))
    setCurrentTmuxSession(paneId)
    const currentPane = panes.find(pane => pane.pane_id === paneId)
    if (currentPane) sessionStorage.setItem('core.lastSpace', currentPane.workspace_id)
    const currentAgent = paneId ? agents.get(paneId) : undefined
    const agent = currentAgent?.agent ?? currentPane?.agent
    const noMouseAgent = NO_MOUSE_AGENTS.has(agent ?? '')
    setTuiActive((Boolean(agent) && !noMouseAgent))
    setHerdrScrollback(noMouseAgent)
    setSessionsLoaded(true)
  }, [paneId])

  useEffect(() => () => {
    Object.values(notificationTimersRef.current).forEach(timer => window.clearTimeout(timer))
    notificationTimersRef.current = {}
  }, [])

  const tmuxEventRevision = useRef(0)
  const applyData = useCallback((data: EventPayload) => {
    tmuxEventRevision.current += 1
    setBranch(data.branch ?? '')
    setPath(data.path ?? '')
    setTuiActive(data.tuiActive ?? false)
    applyTmux(data.tmux)
    setIsOffline(false)
  }, [applyTmux])

  const pollPendingRef = useRef<number | null>(null)
  const fetchPollData = useCallback(async () => {
    const generation = targetGeneration.current
    if (mux === 'herdr') {
      herdrRefreshRef.current()
      return
    }
    if (pollPendingRef.current === generation) return
    pollPendingRef.current = generation
    const revision = tmuxEventRevision.current
    const current = () => generation === targetGeneration.current && revision === tmuxEventRevision.current
    const tty = clientTtyRef.current
    const ttyParam = tty ? `?client_tty=${encodeURIComponent(tty)}` : ''
    let failed = false
    const read = async <T,>(url: string, apply: (data: T) => void) => {
      try {
        const response = await fetch(url, { signal: requestSignal(3000) })
        if (!response.ok || !current()) return
        const data: T = await response.json()
        if (current()) apply(data)
      } catch (error) {
        if (current() && !failed) {
          failed = true
          setIsOffline(true)
          console.error('[ServerEvents] Poll failed:', error)
        }
      }
    }
    try {
      // Paint each field as its own response arrives. A slow Git process must
      // not hold the pane mode or session list behind its response.
      await Promise.all([
        read<{ branch?: string; git_root?: string; cwd?: string }>(
          withTerminalTarget('/api/diff?metadata_only=true', mux, paneId, tty), data => {
            setBranch(data.branch ?? '')
            setPath(data.git_root ?? data.cwd ?? '')
          }),
        read<RawTmuxPayload>(`/api/tmux/list${ttyParam}`, applyTmux),
        read<{ tuiActive?: boolean }>(`/api/tmux/pane-mode${ttyParam}`, data => setTuiActive(data.tuiActive ?? false)),
      ])
      if (current() && !failed) setIsOffline(false)
    } finally {
      if (pollPendingRef.current === generation) pollPendingRef.current = null
    }
  }, [applyTmux, mux, paneId])

  const startPolling = useCallback(() => {
    if (pollIntervalRef.current) return
    void fetchPollData()
    const shouldPoll = createPollThrottle()
    pollIntervalRef.current = window.setInterval(() => {
      if (shouldPoll()) void fetchPollData()
    }, POLL_INTERVAL)
  }, [fetchPollData])

  const stopPolling = useCallback(() => {
    if (pollIntervalRef.current) window.clearInterval(pollIntervalRef.current)
    pollIntervalRef.current = null
  }, [])

  const refresh = useCallback(() => { void fetchPollData() }, [fetchPollData])

  useEffect(() => { clientTtyRef.current = clientTty }, [clientTty])

  useEffect(() => {
    if (mux === 'herdr') return
    let cancelled = false
    const revision = tmuxEventRevision.current
    const load = async () => {
      try {
        const response = await fetch('/api/tmux/list', { signal: requestSignal(3000) })
        if (response.ok && !cancelled) {
          const data = await response.json()
          if (!cancelled && revision === tmuxEventRevision.current) applyTmux(data)
        }
      } catch (error) {
        console.error('[ServerEvents] Initial session load failed:', error)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [applyTmux, fetchPollData, mux])

  useEffect(() => {
    if (mux === 'herdr') return
    if (!clientTty) return
    let eventSource: EventSource | null = null
    let useGzip = typeof DecompressionStream === 'function'
    let decoder: AbortController | undefined
    let reconnectTimer: number | null = null
    let stopped = false
    const connect = () => {
      if (stopped) return
      const params = new URLSearchParams({ client_tty: clientTty })
      if (useGzip) params.set('list_encoding', 'gzip')
      const source = new EventSource(`/api/events?${params}`)
      eventSource = source
      const abort = new AbortController()
      decoder = abort
      let previousRows: RawTmuxPayload | undefined
      let pending: EventPayload | null = null
      let pendingRows: RawTmuxPayload | string | undefined
      let draining = false
      const current = () => !stopped && eventSource === source
      const recover = (error: unknown) => {
        if (!current()) return
        console.error('[ServerEvents] Invalid SSE payload:', error)
        if (useGzip) {
          useGzip = false
          abort.abort()
          source.close()
          connect()
        }
      }
      const drain = async () => {
        draining = true
        try {
          while (pending && current()) {
            const payload = pending
            const rows = pendingRows
            pending = null
            pendingRows = undefined
            if (typeof rows === 'string') previousRows = await decodeTmuxRows(rows, abort.signal)
            else if (rows) previousRows = rows
            if (!current()) return
            if (payload.tmux && 'rows' in payload.tmux) {
              if (!previousRows) throw new Error('Missing initial tmux session list')
              const { currentSession, scannedAt } = payload.tmux
              payload.tmux = { ...previousRows, currentSession, scannedAt }
            }
            applyData(payload)
          }
        } catch (error) {
          recover(error)
        } finally {
          draining = false
        }
      }
      source.onopen = () => { if (current()) stopPolling() }
      source.onmessage = event => {
        if (!current()) return
        try {
          // tmux publishes snapshots. While decoding one, retain only the latest
          // metadata and the full set of rows it references.
          const payload: EventPayload = JSON.parse(event.data)
          const rows = payload.tmux?.rows
          if (rows !== false) pendingRows = typeof rows === 'string' ? rows : payload.tmux
          pending = payload
          if (!draining) void drain()
        } catch (error) { recover(error) }
      }
      source.onerror = () => {
        if (stopped || eventSource !== source) return
        abort.abort()
        source.close()
        eventSource = null
        startPolling()
        if (reconnectTimer) window.clearTimeout(reconnectTimer)
        reconnectTimer = window.setTimeout(connect, POLL_INTERVAL)
      }
    }
    connect()
    return () => {
      stopped = true
      decoder?.abort()
      eventSource?.close()
      if (reconnectTimer) window.clearTimeout(reconnectTimer)
      stopPolling()
    }
  }, [clientTty, mux, paneId, applyData, applyHerdr, startPolling, stopPolling])

  // Each target owns its requests and retry timers. SSE data wins over older HTTP results.
  useEffect(() => {
    if (mux !== 'herdr') return
    let stopped = false
    let pending = false
    let revision = 0
    let sseHealthy = false
    let retry: number | undefined
    let reconnect: number | undefined
    let source: EventSource | null = null
    const retryLater = () => {
      if (stopped || retry !== undefined) return
      const delay = isNetworkDegraded() ? POLL_INTERVAL * 4 : POLL_INTERVAL
      retry = window.setTimeout(() => { retry = undefined; void load() }, delay)
    }
    const load = async () => {
      if (stopped || pending) return
      pending = true
      const startedAt = revision
      try {
        const response = await fetch('/api/herdr/list', { signal: requestSignal(3000) })
        if (!response.ok) throw new Error(`Herdr list HTTP ${response.status}`)
        const payload = await response.json() as HerdrListPayload
        if (stopped || startedAt !== revision) return
        applyHerdr(payload)
        setIsOffline(false)
      } catch (error) {
        if (stopped || startedAt !== revision) return
        console.error('[ServerEvents] Herdr list failed:', error)
        setIsOffline(true)
        retryLater()
      } finally {
        pending = false
        if (!sseHealthy) retryLater()
      }
    }
    let diffPending = false
    const refreshGit = async () => {
      if (stopped || diffPending) return
      diffPending = true
      try {
        const response = await fetch(withTerminalTarget('/api/diff?metadata_only=true', mux, paneId, clientTtyRef.current), { signal: requestSignal(3000) })
        if (!response.ok) return
        const data = await response.json()
        if (!stopped) {
          setBranch(data.branch ?? '')
          setPath(data.git_root ?? data.cwd ?? '')
        }
      } catch (error) {
        if (!stopped) console.error('[ServerEvents] Git refresh failed:', error)
      } finally { diffPending = false }
    }
    const refreshHerdr = () => { void load(); void refreshGit() }
    herdrRefreshRef.current = refreshHerdr
    const connect = () => {
      if (stopped) return
      const current = new EventSource(`/api/events?mux=herdr${paneId ? `&pane=${encodeURIComponent(paneId)}` : ''}`)
      source = current
      current.onmessage = event => {
        if (stopped || source !== current) return
        try {
          const data = JSON.parse(event.data) as EventPayload
          if (!data.herdr) return
          sseHealthy = true
          revision += 1
          applyHerdr(data.herdr)
          setIsOffline(false)
          window.clearTimeout(retry)
          retry = undefined
        } catch (error) {
          console.error('[ServerEvents] Invalid herdr SSE payload:', error)
          retryLater()
        }
      }
      current.onerror = () => {
        if (stopped || source !== current) return
        current.close()
        sseHealthy = false
        source = null
        void load()
        retryLater()
        window.clearTimeout(reconnect)
        reconnect = window.setTimeout(connect, POLL_INTERVAL)
      }
    }
    const resume = () => {
      if (document.visibilityState === 'hidden') return
      refreshHerdr()
      if (!source) { window.clearTimeout(reconnect); connect() }
    }
    refreshHerdr()
    connect()
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      stopped = true
      herdrRefreshRef.current = () => undefined
      source?.close()
      window.clearTimeout(retry)
      window.clearTimeout(reconnect)
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [mux, paneId, applyHerdr])

  const value = useMemo<ServerEventsContextValue>(() => ({
    branch,
    path,
    tuiActive,
    herdrScrollback,
    tmuxSessions,
    projectGroups,
    otherSessions,
    herdrPayload,
    tmuxScannedAt,
    currentTmuxSession,
    isOffline,
    clientTty,
    sessionsLoaded,
    refresh,
  }), [branch, path, tuiActive, herdrScrollback, tmuxSessions, projectGroups, otherSessions, herdrPayload, tmuxScannedAt, currentTmuxSession, isOffline, clientTty, sessionsLoaded, refresh])

  const turn = herdrPayload?.panes?.find(pane => pane.pane_id === paneId && pane.agent)?.turn
  const terminalModes = useMemo(() => ({ tuiActive, herdrScrollback, turn }), [tuiActive, herdrScrollback, turn])

  return (
    <TerminalModesContext.Provider value={terminalModes}>
      <ServerEventsContext.Provider value={value}>{children}</ServerEventsContext.Provider>
    </TerminalModesContext.Provider>
  )
}
