import type { AgentStatus, DiscoveredTmuxSession, TmuxProjectGroup } from '../contexts/ServerEventsContext'
import { herdrLayoutCells, type HerdrLayoutCell, type HerdrSplitLayout } from './herdr-split-layout'

export interface HerdrPane {
  pane_id: string
  workspace_id: string
  tab_id?: string
  label?: string | null
  title?: string | null
  terminal_title_stripped?: string | null
  agent?: string | null
  cwd?: string | null
  foreground_cwd?: string | null
  focused?: boolean
  revision?: number
  agent_status?: AgentStatus
  turn?: number
  seen?: string | null
  /** Metadata other plugins report on the pane (herdr-lens: `lens_goal`, `lens_ctx`…). */
  tokens?: Record<string, unknown>
}

export interface HerdrWorkspace {
  machine?: string
  machine_label?: string
  workspace_id: string
  label?: string
  active_tab_id?: string
}

export interface HerdrTab {
  layout?: HerdrSplitLayout
  tab_id: string
  workspace_id: string
  label?: string
}

export interface HerdrAgent {
  pane_id: string
  agent?: string | null
  agent_status?: AgentStatus
  name?: string | null
  terminal_title_stripped?: string | null
  tokens?: Record<string, unknown>
}

export interface HerdrListPayload {
  panes?: HerdrPane[]
  workspaces?: HerdrWorkspace[]
  tabs?: HerdrTab[]
  agents?: HerdrAgent[]
}

export interface HerdrSessions {
  projectGroups: TmuxProjectGroup[]
  otherSessions: DiscoveredTmuxSession[]
}

const nonEmpty = (value?: string | null) => value?.trim() || undefined

function groupBy<T, K>(rows: T[], key: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const row of rows) {
    const id = key(row)
    const group = groups.get(id)
    if (group) group.push(row)
    else groups.set(id, [row])
  }
  return groups
}

// Herdr labels an unnamed tab with its 1-based position in the workspace (tab.list order),
// so only a label that differs from that position is a name the user gave it.
const herdrTabNames = (tabs: HerdrTab[]) => {
  const positions = new Map<string, number>()
  return new Map(tabs.map(tab => {
    const position = (positions.get(tab.workspace_id) ?? 0) + 1
    positions.set(tab.workspace_id, position)
    const label = nonEmpty(tab.label) ?? String(position)
    return [tab.tab_id, { label, custom: label === String(position) ? undefined : label }]
  }))
}

// `name` stays the pane id because switching, closing and ordering all target it;
// `displayName` follows Herdr: custom tab name, then the pane's manual label, agent title or terminal title.
export const mapHerdrSessions = (payload: HerdrListPayload): HerdrSessions => {
  const panes = payload.panes ?? []
  const workspaces = payload.workspaces ?? []
  const agents = new Map((payload.agents ?? []).map(agent => [agent.pane_id, agent]))
  const tabs = herdrTabNames(payload.tabs ?? [])
  const panesPerTab = new Map<string, number>()
  panes.forEach(pane => {
    if (pane.tab_id) panesPerTab.set(pane.tab_id, (panesPerTab.get(pane.tab_id) ?? 0) + 1)
  })
  const toSession = (pane: HerdrPane): DiscoveredTmuxSession => {
    const path = pane.foreground_cwd ?? pane.cwd ?? ''
    const pathParts = path.split('/').filter(Boolean)
    const agent = agents.get(pane.pane_id)
    const tab = pane.tab_id ? tabs.get(pane.tab_id) : undefined
    const paneTitle = nonEmpty(pane.label) ?? nonEmpty(pane.title) ?? nonEmpty(pane.terminal_title_stripped)
    const tabName = tab && (tab.custom ?? `Tab ${tab.label}`)
    const displayName = tab?.custom ?? paneTitle ?? tabName ?? pane.pane_id
    const sharesTab = (panesPerTab.get(pane.tab_id ?? '') ?? 0) > 1
    const detail = [
      tabName === displayName ? undefined : tabName,
      sharesTab ? (paneTitle && paneTitle !== displayName ? paneTitle : pane.pane_id) : undefined,
    ].filter(Boolean).join(' · ')
    return {
      name: pane.pane_id,
      displayName,
      detail: detail || undefined,
      tabId: pane.tab_id,
      tabLabel: tab?.label,
      path,
      relativePath: pathParts[pathParts.length - 1] ?? path,
      command: agent?.agent ?? 'shell',
      attached: pane.focused ?? false,
      windows: 1,
      lastActivity: pane.revision ?? 0,
      hasNewActivity: false,
      agentStatus: agent?.agent_status ?? pane.agent_status ?? 'unknown',
    }
  }
  const byWorkspace = groupBy(panes, pane => pane.workspace_id)
  const workspaceIds = new Set(workspaces.map(workspace => workspace.workspace_id))
  return {
    projectGroups: workspaces.map(workspace => ({
      projectRoot: workspace.workspace_id,
      displayName: nonEmpty(workspace.label) ?? workspace.workspace_id,
      sessions: (byWorkspace.get(workspace.workspace_id) ?? []).map(toSession),
    })),
    otherSessions: panes.filter(pane => !workspaceIds.has(pane.workspace_id)).map(toSession),
  }
}

// ─── Sidebar tree ──────────────────────────────────────────────────────────

export interface HerdrTreePane {
  paneId: string
  tabId?: string
  workspaceId: string
  title: string
  /** The agent kind (`claude`, `codex`…); absent for a plain terminal. */
  agent?: string
  /** Optional display name reported by the core. Commands target the terminal address. */
  agentName?: string
  status: AgentStatus
  cwd: string
  folder: string
  focused: boolean
  /** An open `/goal` reported in the terminal labels. */
  goal?: HerdrGoalState
  /** The reported context window label (`500k`): Claude's auto-compact window or Codex's model window. */
  contextWindow?: string
  /** Reported background task count. */
  backgroundTasks?: number
}

export type HerdrGoalState = 'active' | 'paused'

const goalState = (...tokens: (Record<string, unknown> | undefined)[]): HerdrGoalState | undefined => {
  for (const value of tokens.map(token => token?.lens_goal)) {
    if (value === 'goal') return 'active'
    if (value === 'paused') return 'paused'
  }
  return undefined
}

const firstToken = (key: string, ...tokens: (Record<string, unknown> | undefined)[]) => (
  tokens.map(token => token?.[key]).find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim()
)

const taskCount = (value?: string) => {
  const count = value && /^\d+$/.test(value) ? Number(value) : 0
  return count > 0 ? count : undefined
}

export interface HerdrTreeTab {
  /** Absent when Herdr reported the pane without a known tab. */
  tabId?: string
  /** 1-based place in its workspace, which is also Herdr's automatic name. */
  position: number
  /** The raw Herdr label (the position for an unnamed tab). */
  label: string
  customName?: string
  cells?: HerdrLayoutCell[]
  head: HerdrTreePane
  under: HerdrTreePane[]
}

export interface HerdrTreeWorkspace {
  machine?: string
  machineLabel?: string
  /** Empty for panes whose workspace Herdr no longer lists. */
  workspaceId: string
  label: string
  activeTabId?: string
  tabs: HerdrTreeTab[]
  hasAgent: boolean
}

const shortenHome = (path: string) => path.replace(/^(?:\/data\d+)?\/home\/[^/]+(?=\/|$)/, '~')

// A shell's title is its prompt (`user@host:/path`): the folder is the part worth reading.
const terminalTitle = (title?: string) => {
  const prompt = title?.match(/^[^\s@]+@[^\s:]+:\s*(.+)$/)
  if (!prompt) return title
  const path = shortenHome(prompt[1].trim())
  return path === '~' ? path : path.split('/').filter(Boolean).pop() ?? path
}

/** Herdr's workspaces in Herdr's order, each with its tabs in Herdr's order and a tab's panes under its first. */
export const buildHerdrTree = (payload: HerdrListPayload | null): HerdrTreeWorkspace[] => {
  if (!payload) return []
  const panes = payload.panes ?? []
  const agents = new Map((payload.agents ?? []).map(agent => [agent.pane_id, agent]))
  const tabNames = herdrTabNames(payload.tabs ?? [])
  const toPane = (pane: HerdrPane): HerdrTreePane => {
    const agentInfo = agents.get(pane.pane_id)
    const agent = nonEmpty(pane.agent) ?? nonEmpty(agentInfo?.agent)
    const cwd = pane.foreground_cwd ?? pane.cwd ?? ''
    const folder = cwd.split('/').filter(Boolean).pop() ?? cwd
    const title = nonEmpty(pane.label)
      ?? (agent
        ? nonEmpty(pane.title) ?? nonEmpty(agentInfo?.terminal_title_stripped) ?? nonEmpty(pane.terminal_title_stripped) ?? agent
        : nonEmpty(pane.title) ?? terminalTitle(nonEmpty(pane.terminal_title_stripped)) ?? (folder || undefined))
      ?? pane.pane_id
    return {
      paneId: pane.pane_id,
      tabId: pane.tab_id,
      workspaceId: pane.workspace_id,
      title,
      agent,
      agentName: agent ? nonEmpty(agentInfo?.name) : undefined,
      status: agentInfo?.agent_status ?? pane.agent_status ?? 'unknown',
      cwd,
      folder,
      focused: pane.focused ?? false,
      goal: agent ? goalState(pane.tokens, agentInfo?.tokens) : undefined,
      contextWindow: agent ? firstToken('lens_ctx', pane.tokens, agentInfo?.tokens) : undefined,
      backgroundTasks: agent ? taskCount(firstToken('lens_bg', pane.tokens, agentInfo?.tokens)) : undefined,
    }
  }
  const panesByWorkspace = groupBy(panes, pane => pane.workspace_id)
  const tabsByWorkspace = groupBy(payload.tabs ?? [], tab => tab.workspace_id)
  const workspaceRows = (workspaceId: string, label: string, activeTabId?: string): HerdrTreeWorkspace => {
    const own = (panesByWorkspace.get(workspaceId) ?? []).map(toPane)
    const byTab = groupBy(own, pane => pane.tabId)
    const knownTabs = tabsByWorkspace.get(workspaceId) ?? []
    const known = new Set(knownTabs.map(tab => tab.tab_id))
    const tabs: HerdrTreeTab[] = []
    knownTabs.forEach((tab, index) => {
      const [head, ...under] = byTab.get(tab.tab_id) ?? []
      const name = tabNames.get(tab.tab_id)
      if (head) tabs.push({
        tabId: tab.tab_id, position: index + 1, label: name?.label ?? String(index + 1),
        customName: name?.custom, cells: herdrLayoutCells(tab.layout), head, under,
      })
    })
    own.filter(pane => !pane.tabId || !known.has(pane.tabId)).forEach(pane => {
      tabs.push({ position: tabs.length + 1, label: String(tabs.length + 1), head: pane, under: [] })
    })
    return { workspaceId, label, activeTabId, tabs, hasAgent: own.some(pane => pane.agent) }
  }
  const workspaces = payload.workspaces ?? []
  const listed = new Set(workspaces.map(workspace => workspace.workspace_id))
  const tree = workspaces.map(workspace => ({
    ...workspaceRows(
      workspace.workspace_id,
      nonEmpty(workspace.label) ?? workspace.workspace_id,
      workspace.active_tab_id,
    ),
    machine: workspace.machine,
    machineLabel: workspace.machine_label,
  }))
  const orphans = panes.filter(pane => !listed.has(pane.workspace_id)).map(toPane)
  if (orphans.length === 0) return tree
  return [...tree, {
    workspaceId: '',
    label: 'Other',
    tabs: orphans.map((head, index) => ({ position: index + 1, label: String(index + 1), head, under: [] })),
    hasAgent: orphans.some(pane => pane.agent),
  }]
}

/** `500k`, `1m`, `1.2m`: an auto-compact window as the sidebar says it. */
export const compactWindowLabel = (size: number) => {
  if (size >= 1_000_000) return `${Number((size / 1_000_000).toFixed(1))}m`
  if (size >= 1_000) return `${Math.round(size / 1_000)}k`
  return String(size)
}

/**
 * Herdr's moves count insertion boundaries before the moved item is taken out:
 * the boundary that puts `id` just before or after `targetId`, or null when it would not move.
 */
export const herdrMoveBoundary = (ids: string[], id: string, targetId: string, after: boolean): number | null => {
  const from = ids.indexOf(id)
  const target = ids.indexOf(targetId)
  if (from < 0 || target < 0 || id === targetId) return null
  const boundary = target + (after ? 1 : 0)
  return boundary === from || boundary === from + 1 ? null : boundary
}

export const herdrDispatchInstructions = (pane: HerdrTreePane) => {
  const target = pane.paneId
  const who = `${pane.agent ?? 'agent'}「${pane.title}」，目录 ${shortenHome(pane.cwd)}`
  return `把任务派给 herdr 里的 agent ${target}（${who}）。请在目标终端所在机器执行：先用 \`hc get ${target}\` 确认它空闲，再用 \`hc send --wait ${target} "<任务>"\` 发过去，完成后用 \`hc read ${target}\` 看结果。详细用法见 \`hc --skill\`。`
}
