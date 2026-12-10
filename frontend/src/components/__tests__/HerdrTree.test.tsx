import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HerdrTree } from '../HerdrTree'
import type { HerdrListPayload } from '../../utils/herdr-sessions'

const payload: HerdrListPayload = {
  workspaces: [{ workspace_id: 'w1', label: '开发' }],
  tabs: [{ tab_id: 't1', workspace_id: 'w1', label: '修复输入' }],
  panes: [{ pane_id: 'p1', workspace_id: 'w1', tab_id: 't1', agent: 'codex', agent_status: 'working', title: '输入任务' }],
}
const props = {
  payload, loaded: true, query: '', selectedPaneId: 'p1', switchingPaneId: null,
  onSelect: vi.fn(), onOpen: vi.fn(), onSplit: vi.fn(), splitting: false, onRename: vi.fn(), onChanged: vi.fn(),
}

describe('Herdr workspace folding', () => {
  beforeEach(() => localStorage.clear())
  afterEach(cleanup)

  it('shows the machine alias and opens the matching pane when both cores have a t1', () => {
    const onSelect = vi.fn()
    const machines: HerdrListPayload = {
      workspaces: [{ workspace_id: 'sp', label: 'agent-home' },
        { workspace_id: 'botmux/sp', label: 'agent-home', machine: 'botmux', machine_label: 'sherlock' }],
      panes: [{ workspace_id: 'sp', pane_id: 't1', title: 'Local task', agent: 'codex' },
        { workspace_id: 'botmux/sp', pane_id: 'botmux/t1', title: 'Peer task', agent: 'codex' }],
    }
    render(<HerdrTree {...props} payload={machines} onSelect={onSelect} query="sherlock" />)
    expect(screen.getByRole('button', { name: '工作区 agent-home · sherlock' })).toBeVisible()
    expect(screen.queryByText('Local task')).toBeNull()
    fireEvent.click(screen.getByText('Peer task'))
    expect(onSelect).toHaveBeenCalledWith('botmux/t1')
  })

  it('folds the selected workspace, retaining its location and live status across refreshes', () => {
    const view = render(<HerdrTree {...props} />)
    const heading = screen.getByRole('button', { name: '工作区 开发' })
    fireEvent.click(heading)
    expect(heading).toHaveAttribute('aria-expanded', 'false')
    expect(heading).toHaveTextContent('当前')
    expect(heading).toHaveTextContent('修复输入')
    expect(view.container.querySelector('[data-pane-id="p1"]')).toBeNull()
    expect(screen.getByRole('img', { name: '工作中' })).toHaveClass('motion-safe:animate-spin')
    view.rerender(<HerdrTree {...props} payload={{ ...payload, panes: payload.panes?.map(pane => ({ ...pane, agent_status: 'done' })) }} />)
    expect(heading).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('img', { name: '已完成，还没看' })).toBeInTheDocument()
    view.unmount()
    render(<HerdrTree {...props} />)
    expect(screen.getByRole('button', { name: '工作区 开发' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('collapses all including the active workspace, and search does not overwrite the preference', () => {
    const view = render(<HerdrTree {...props} />)
    fireEvent.click(screen.getByRole('button', { name: '全部收起' }))
    expect(screen.getByRole('button', { name: '工作区 开发' })).toHaveAttribute('aria-expanded', 'false')
    view.rerender(<HerdrTree {...props} query="开发" />)
    expect(screen.getByRole('button', { name: '工作区 开发' })).toHaveAttribute('aria-expanded', 'true')
    view.rerender(<HerdrTree {...props} />)
    expect(screen.getByRole('button', { name: '工作区 开发' })).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: '全部展开' }))
    expect(view.container.querySelector('[data-pane-id="p1"]')).not.toBeNull()
  })

  it('lets the terminals-only section collapse while retaining the active workspace label', () => {
    render(<HerdrTree {...props} payload={{ ...payload, panes: payload.panes?.map(pane => ({ ...pane, agent: null })) }} />)
    const heading = screen.getByRole('button', { name: /只有终端/ })
    fireEvent.click(heading)
    expect(heading).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(heading)
    expect(heading).toHaveAttribute('aria-expanded', 'false')
    expect(heading).toHaveTextContent('当前 · 开发')
  })
})

describe('Herdr goal badge', () => {
  afterEach(cleanup)

  it('marks an open or paused /goal next to the agent and shows nothing without one', () => {
    const withGoal = (lens_goal?: string): HerdrListPayload => ({
      ...payload,
      panes: payload.panes?.map(pane => ({ ...pane, tokens: lens_goal ? { lens_goal } : {} })),
    })
    const view = render(<HerdrTree {...props} payload={withGoal('goal')} />)
    expect(screen.getByTitle('有进行中的 /goal，目标尚未达成')).toHaveTextContent('goal')
    view.rerender(<HerdrTree {...props} payload={withGoal('paused')} />)
    expect(screen.getByTitle('/goal 已暂停')).toHaveTextContent('paused')
    view.rerender(<HerdrTree {...props} payload={withGoal()} />)
    expect(screen.queryByTitle(/\/goal/)).toBeNull()
  })
})

describe('Herdr lens window and background badges', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('shows the reported window and background tasks without duplicating the long-run window', async () => {
    const tokens = { lens_ctx: '258k', lens_bg: '2' }
    const view = render(<HerdrTree {...props} payload={{ ...payload, panes: payload.panes?.map(pane => ({ ...pane, tokens })) }} />)
    expect(screen.getByTitle('上下文窗口 258k tokens')).toHaveTextContent('258k')
    expect(screen.getByTitle('还有 2 个后台任务在运行')).toHaveTextContent('后台 2')
    view.unmount()

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ panes: { p1: 500000 } }))))
    const claude = { ...payload, panes: payload.panes?.map(pane => ({ ...pane, agent: 'claude', tokens: { lens_ctx: '500k' } })) }
    const pane = render(<HerdrTree {...props} payload={claude} />).container.querySelector('[data-pane-id="p1"]')
    await waitFor(() => expect(screen.getByTitle('上下文到 500k tokens 才自动压缩（long run）')).toBeInTheDocument())
    expect(pane?.textContent?.match(/500k/g)).toHaveLength(1)
  })
})

describe('Herdr workspace closing', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    fetchMock = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })))
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
  const closeRequests = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/herdr/close'))

  it('requires confirmation, sends the workspace target, and refreshes after success', async () => {
    render(<HerdrTree {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Actions for workspace 开发' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '关闭工作区' }))
    expect(screen.getByRole('dialog', { name: '关闭工作区' })).toHaveTextContent('全部标签页和窗格（当前 1 个窗格）')
    expect(closeRequests()).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(closeRequests()).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Actions for workspace 开发' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '关闭工作区' }))
    fireEvent.click(screen.getByRole('button', { name: '确认关闭' }))
    await waitFor(() => expect(props.onChanged).toHaveBeenCalledTimes(1))
    expect(closeRequests()).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/herdr/close?workspace=w1', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('offers close after a touch long press', async () => {
    vi.useFakeTimers()
    render(<HerdrTree {...props} />)
    fireEvent.pointerDown(screen.getByRole('button', { name: '工作区 开发' }), { pointerType: 'touch', clientX: 40, clientY: 80 })
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(screen.getByRole('menuitem', { name: '关闭工作区' })).toBeInTheDocument()
    expect(closeRequests()).toHaveLength(0)
  })

  it('also closes an empty terminals-only workspace through its menu', async () => {
    render(<HerdrTree {...props} payload={{ workspaces: [{ workspace_id: 'empty:1', label: '空工作区' }], tabs: [], panes: [] }} />)
    fireEvent.click(screen.getByRole('button', { name: /只有终端/ }))
    expect(screen.getByRole('button', { name: '空工作区' })).not.toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for workspace 空工作区' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '关闭工作区' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('当前 0 个窗格')
    fireEvent.click(screen.getByRole('button', { name: '确认关闭' }))
    await waitFor(() => expect(props.onChanged).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledWith('/api/herdr/close?workspace=empty%3A1', expect.anything())
  })

  it('shows server errors without reporting a successful removal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('{"message":"busy"}', { status: 503 })))
    render(<HerdrTree {...props} />)
    fireEvent.contextMenu(screen.getByRole('button', { name: '工作区 开发' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '关闭工作区' }))
    fireEvent.click(screen.getByRole('button', { name: '确认关闭' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('关闭失败: busy')
    expect(props.onChanged).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '工作区 开发' })).toBeInTheDocument()
  })
})

describe('inline pane positions', () => {
  afterEach(cleanup)

  const split: HerdrListPayload = {
    ...payload,
    tabs: [{ tab_id: 't1', workspace_id: 'w1', label: '开发联调', layout: {
      axis: 'row', weights: [3, 1], children: ['p1', { axis: 'column', children: ['p2', 'p3'] }],
    } }],
    panes: [
      { pane_id: 'p3', workspace_id: 'w1', tab_id: 't1', title: '日志' },
      { pane_id: 'p1', workspace_id: 'w1', tab_id: 't1', title: '编写代码', agent: 'codex' },
      { pane_id: 'p2', workspace_id: 'w1', tab_id: 't1', title: '测试' },
    ],
  }

  it('maps unsorted terminals to the correct weighted regions and keeps selection local', () => {
    const onSelect = vi.fn()
    const view = render(<HerdrTree {...props} payload={split} onSelect={onSelect} />)
    const log = screen.getByRole('button', { name: /日志\s*右下/ })
    const cells = log.querySelectorAll('rect')
    expect(cells).toHaveLength(3)
    expect(cells[2]).toHaveAttribute('x', '24')
    expect(cells[2]).toHaveAttribute('y', '11')
    expect(cells[2]).toHaveAttribute('fill', 'var(--text-primary)')
    fireEvent.click(log)
    expect(onSelect).toHaveBeenCalledWith('p3')
    view.rerender(<HerdrTree {...props} payload={split} selectedPaneId="p3" onSelect={onSelect} />)
    expect(cells[2]).toHaveAttribute('fill', 'var(--accent-purple)')
    const heading = screen.getByRole('button', { name: /开发联调.*3 窗格/ })
    fireEvent.click(heading)
    expect(heading).toHaveTextContent('当前')
    expect(screen.queryByText('日志')).toBeNull()
    view.rerender(<HerdrTree {...props} payload={split} query="右下" />)
    expect(screen.getByText('日志')).toBeInTheDocument()
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('allows inspecting a split shell workspace before connecting to it', () => {
    const onSelect = vi.fn()
    const shell = { ...split, panes: split.panes?.map(pane => ({ ...pane, agent: null })) }
    render(<HerdrTree {...props} onSelect={onSelect} selectedPaneId={null} payload={shell} />)
    const section = screen.getByRole('button', { name: /只有终端/ })
    if (section.getAttribute('aria-expanded') === 'false') fireEvent.click(section)
    fireEvent.click(screen.getByRole('button', { name: '查看 开发 的分屏' }))
    expect(screen.getByText('右下')).toBeInTheDocument()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('keeps all panes selectable without assigning positions for older snapshots', () => {
    const old = { ...split, tabs: payload.tabs }
    render(<HerdrTree {...props} payload={old} />)
    expect(screen.getByRole('button', { name: /3 窗格/ })).toBeInTheDocument()
    const log = screen.getByRole('button', { name: '日志' })
    expect(log.querySelector('svg')).toBeNull()
    fireEvent.click(log)
    expect(props.onSelect).toHaveBeenCalledWith('p3')
  })
})
