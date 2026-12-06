import type { TerminalMux } from '../contexts/TerminalContext'
import { requestSignal } from './network-quality'

export function gitTargetKey(mux: TerminalMux, pane: string | null, tty: string | null, session?: string | null) {
  return JSON.stringify(mux === 'herdr' ? [mux, pane] : [mux, tty, session ?? null])
}

export const withTerminalTarget = (
  url: string,
  mux: TerminalMux,
  paneId: string | null,
  clientTty: string | null,
): string => {
  const [path, query = ''] = url.split('?', 2)
  const params = new URLSearchParams(query)

  if (mux === 'herdr') {
    params.set('mux', 'herdr')
    if (paneId) params.set('pane', paneId)
    else params.delete('pane')
    params.delete('client_tty')
  } else if (clientTty) {
    params.set('client_tty', clientTty)
  }

  const encoded = params.toString()
  return encoded ? `${path}?${encoded}` : path
}

interface HerdrPaneSummary {
  pane_id: string
  workspace_id: string
  focused?: boolean
}

export const isMissingHerdrPaneReason = (reason: string): boolean => (
  reason === 'Herdr terminal is no longer available' ||
  /terminal (?:target )?\S+ (?:was )?not found|unknown terminal|no (?:such |live )?terminal/i.test(reason)
)

// Prefer the pane herdr considers active in the same workspace, then anywhere else.
export const pickHerdrFallbackPane = (panes: HerdrPaneSummary[], missingPaneId: string, workspaceId?: string): string | null => {
  const candidates = panes.filter(pane => pane.pane_id !== missingPaneId)
  const fallback = candidates.find(p => p.workspace_id === workspaceId && p.focused)
    ?? candidates.find(p => p.workspace_id === workspaceId)
    ?? candidates.find(pane => pane.focused)
    ?? candidates[0]
  return fallback?.pane_id ?? null
}

export const findHerdrFallbackPane = async (missingPaneId: string): Promise<string | null> => {
  try {
    const response = await fetch('/api/herdr/list', { signal: requestSignal(3000) })
    if (!response.ok) return null
    const data = await response.json() as { panes?: HerdrPaneSummary[] }
    return pickHerdrFallbackPane(data.panes ?? [], missingPaneId, sessionStorage.getItem('core.lastSpace') ?? undefined)
  } catch (error) {
    console.error('[Terminal] Herdr fallback pane lookup failed:', error)
    return null
  }
}
