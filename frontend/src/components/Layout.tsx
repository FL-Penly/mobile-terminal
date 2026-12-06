import React, { useState, useEffect, useRef } from 'react'
import { useTerminal } from '../contexts/TerminalContext'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { Toolbar } from './Toolbar'
import { StatusBar } from './StatusBar'
import { ConnectionOverlay } from './ConnectionOverlay'
import { TmuxSidebar } from './TmuxSidebar'

const SIDEBAR_COLLAPSED_KEY = 'tmux_sidebar_collapsed'

export const Layout: React.FC<{ children: React.ReactNode; uploadReceipt?: React.ReactNode }> = ({ children, uploadReceipt }) => {
  const { terminalRef } = useTerminal()
  const isDesktop = useMediaQuery('(min-width: 768px)')
  const layoutRef = useRef<HTMLDivElement>(null)
  const [desktopCollapsed, setDesktopCollapsed] = useState(() => localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true')
  const [mobileOpen, setMobileOpen] = useState(false)

  useEffect(() => {
    const viewport = window.visualViewport
    const layout = layoutRef.current
    if (!viewport || !layout) return
    const updateHeight = () => {
      const height = viewport.height ? `${viewport.height}px` : ''
      if (layout.style.height !== height) layout.style.height = height
    }
    viewport.addEventListener('resize', updateHeight)
    viewport.addEventListener('scroll', updateHeight)
    updateHeight()
    return () => {
      viewport.removeEventListener('resize', updateHeight)
      viewport.removeEventListener('scroll', updateHeight)
    }
  }, [])

  const openSessions = () => {
    if (isDesktop) {
      setDesktopCollapsed(false)
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, 'false')
    } else {
      setMobileOpen(true)
    }
  }

  const collapseDesktop = () => {
    setDesktopCollapsed(true)
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, 'true')
  }

  return (
    <div
      ref={layoutRef}
      className="flex h-[100dvh] flex-col bg-bg-primary overflow-hidden text-text-primary font-sans selection:bg-accent-blue/30"
    >
      <StatusBar onOpenSessions={openSessions} />

      <div className="relative flex min-h-0 flex-1">
        {isDesktop && !desktopCollapsed && (
          <div className="hidden h-full shrink-0 md:block">
            <TmuxSidebar mobile={false} onClose={() => undefined} onCollapseDesktop={collapseDesktop} />
          </div>
        )}
        <div
          ref={terminalRef}
          className="relative min-w-0 flex-1 bg-bg-primary overflow-hidden"
        >
          {children}
          <ConnectionOverlay onOpenSessions={openSessions} />
        </div>
        {!isDesktop && mobileOpen && (
          <div className="fixed inset-0 z-50 md:hidden">
            <button className="absolute inset-0 bg-black/70" onClick={() => setMobileOpen(false)} aria-label="Close sessions drawer overlay" />
            <div className="absolute inset-y-0 left-0 shadow-2xl">
              <TmuxSidebar mobile onClose={() => setMobileOpen(false)} onCollapseDesktop={() => undefined} />
            </div>
          </div>
        )}
      </div>

      {uploadReceipt}
      <Toolbar />

    </div>
  )
}
