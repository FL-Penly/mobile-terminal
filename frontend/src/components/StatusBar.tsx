import React, { useCallback } from 'react'
import { useTerminal } from '../contexts/TerminalContext'
import { useServerEvents } from '../contexts/ServerEventsContext'
import { useNetworkQuality } from '../hooks/useNetworkQuality'
import { BranchSelector } from './BranchSelector'
import { gitTargetKey } from '../utils/terminal-api'
import { VISIBLE_RTT_MS } from '../utils/network-quality'

const formatRtt = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`)

// Truncate path to max length
function truncatePath(path: string, maxLen: number = 20): string {
  if (path.length <= maxLen) return path
  const parts = path.split('/')
  if (parts.length <= 2) return '...' + path.slice(-maxLen + 3)
  return '~/' + parts.slice(-2).join('/')
}

interface StatusBarProps {
  onOpenSessions: () => void
}

export const StatusBar: React.FC<StatusBarProps> = ({ onOpenSessions }) => {
  const { connectionState, mux, paneId, clientTty } = useTerminal()
  const { branch, path, isOffline, refresh, currentTmuxSession, tmuxSessions } = useServerEvents()
  const { rtt, degraded } = useNetworkQuality()

  const handleBranchChange = useCallback(() => {
    setTimeout(() => refresh(), 500)
  }, [refresh])

  const isConnected = connectionState === 'connected'
  const showRtt = isConnected && rtt !== null && rtt >= VISIBLE_RTT_MS

  return (
    <div className="h-[40px] shrink-0 border-b border-border-subtle flex items-center px-3 bg-bg-secondary overflow-visible">
      <div className="flex items-center gap-2 text-xs text-text-secondary font-mono w-full">
        <span 
          className={`w-2 h-2 rounded-full shrink-0 ${isConnected ? 'bg-accent-green' : 'bg-accent-red'}`}
          title={isConnected ? 'Connected' : 'Disconnected'}
        />
        {showRtt && (
          <span
            className={`shrink-0 ${degraded ? 'text-accent-red' : 'text-accent-orange'}`}
            title={`终端往返延迟约 ${formatRtt(rtt)}${degraded ? '，网络较慢，已暂缓后台刷新' : ''}`}
          >
            {formatRtt(rtt)}
          </span>
        )}
        
        <button
          onClick={onOpenSessions}
          className="relative flex max-w-[150px] items-center gap-1.5 rounded-md bg-accent-purple px-2.5 py-1 text-xs font-medium text-white"
          aria-label="Open sessions sidebar"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent-green" />
          <span className="truncate">{currentTmuxSession ?? 'Sessions'}</span>
          {tmuxSessions.some(session => session.hasNewActivity) && <span className="absolute -right-0.5 -top-0.5 h-2 w-2 animate-pulse rounded-full bg-accent-orange" />}
        </button>
        
        <span className="text-border-subtle shrink-0">│</span>
        
        {isOffline ? (
          <span className="text-text-muted">(offline)</span>
        ) : (
          <>
            <BranchSelector key={gitTargetKey(mux, paneId, clientTty, currentTmuxSession)} currentBranch={branch || '-'} onBranchChange={handleBranchChange} />
            <span className="text-border-subtle shrink-0">│</span>
            <span className="truncate" title={path}>{truncatePath(path)}</span>
          </>
        )}

      </div>
    </div>
  )
}
