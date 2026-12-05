import React, { useEffect } from 'react'
import { useTerminal } from '../contexts/TerminalContext'
import { isMissingHerdrPaneReason } from '../utils/terminal-api'

export const ConnectionOverlay: React.FC<{ onOpenSessions: () => void }> = ({ onOpenSessions }) => {
  const { mux, connectionState, reconnect, reconnectAttempt, disconnectReason } = useTerminal()
  const disconnected = connectionState === 'disconnected'
  const gone = mux === 'herdr' && isMissingHerdrPaneReason(disconnectReason ?? '')

  useEffect(() => {
    if (!disconnected || gone) return
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Enter' && !event.defaultPrevented && !event.isComposing
        && (event.target === document.body || (event.target instanceof Element && event.target.closest('.xterm')))) {
        reconnect()
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [disconnected, gone, reconnect])

  if (connectionState === 'connected') return null

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center overflow-auto bg-black/70">
      <div className="mx-4 w-full max-w-xs rounded-xl border border-border-subtle bg-bg-secondary p-6 text-center shadow-xl">
        {disconnected ? (
          <>
            <h3 className="mb-2 text-lg font-semibold">{gone ? '终端已结束或不存在' : 'Disconnected'}</h3>
            <p className="mb-4 text-sm text-text-secondary">
              {gone ? '从工作区选择其他终端继续。' : disconnectReason ?? 'Connection lost'}
            </p>
            {!gone && (
              <button onClick={reconnect} className="w-full rounded-lg bg-accent-purple py-2.5 font-medium text-white active:opacity-80">
                {reconnectAttempt > 0 ? 'Reconnect Now' : 'Reconnect'}
              </button>
            )}
          </>
        ) : (
          <>
            <div className="mx-auto mb-4 h-8 w-8 animate-spin rounded-full border-2 border-accent-purple border-t-transparent" />
            <h3 className="mb-2 text-lg font-semibold">{connectionState === 'reconnecting' ? 'Reconnecting...' : 'Connecting...'}</h3>
            {connectionState === 'reconnecting' && <p className="text-sm text-text-secondary">Attempt {reconnectAttempt}</p>}
            {disconnectReason && <p className="mt-2 text-xs text-accent-orange">{disconnectReason}</p>}
          </>
        )}
        <button onClick={onOpenSessions} className={`mt-2 w-full rounded-lg py-2.5 font-medium ${gone ? 'bg-accent-purple text-white' : 'bg-bg-tertiary text-text-primary'}`}>
          选择其他终端
        </button>
      </div>
    </div>
  )
}
