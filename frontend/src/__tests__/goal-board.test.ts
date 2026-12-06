import { fireEvent, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import boardTransfer from '../../public/board-transfer.js?raw'
import goalBoardHtml from '../../public/goal-board.html?raw'

const workspace = {
  version: 1,
  templates: [],
  workingCopies: [{
    id: 'copy-test',
    sourceTemplateId: 'template-test',
    sourceTemplateTitle: '测试母版',
    title: '测试副本',
    variables: [
      { name: 'TEST_ENV', value: 'BOECN' },
      { name: 'TEST_HINTS', value: '大段测试内容' },
    ],
    body: '完整 Goal 正文',
    createdAt: '2026-07-22T00:00:00.000Z',
    updatedAt: '2026-07-22T00:00:00.000Z',
  }],
  activeItem: { kind: 'copy', id: 'copy-test' },
}

const loadGoalBoard = async (
  fetchMock: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  isReady = () => expect(document.querySelectorAll('.expand-editor')).toHaveLength(3),
) => {
  const script = goalBoardHtml.match(/<script>([\s\S]*)<\/script>/)?.[1]
  if (!script) throw new Error('Goal 工作台脚本缺失')

  document.open()
  document.write(goalBoardHtml.replace(/<script>[\s\S]*<\/script>/, ''))
  document.close()
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response: Response = await fetchMock(input, init)
    if (String(input) === '/api/goal-workspace' && response.ok && !response.headers.has('ETag')) {
      response.headers.set('ETag', '"fixture-version"')
    }
    return response
  })
  window.eval(boardTransfer + '\n' + script)

  await waitFor(isReady)
}

describe('Goal 工作台编辑入口', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('只在点击打开编辑按钮时打开大编辑器', async () => {
    await loadGoalBoard(vi.fn(async () => new Response(JSON.stringify(workspace), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })))
    const modal = document.getElementById('editor-modal')
    const hintsTextarea = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="TEST_HINTS 的值"]')
    expect(modal).toHaveAttribute('aria-hidden', 'true')
    expect(hintsTextarea).not.toBeNull()
    expect([...document.querySelectorAll<HTMLButtonElement>('.expand-editor')]
      .every(button => button.textContent === '打开编辑')).toBe(true)

    fireEvent.click(hintsTextarea!)
    expect(modal).toHaveAttribute('aria-hidden', 'true')

    const hintsOpenButton = hintsTextarea!
      .closest('[data-copy-variable-index]')
      ?.querySelector<HTMLButtonElement>('[data-expand-variable]')
    expect(hintsOpenButton).not.toBeNull()
    fireEvent.click(hintsOpenButton!)
    expect(modal).toHaveAttribute('aria-hidden', 'false')
  })

  it('落盘完整 Goal 并复制返回的绝对路径', async () => {
    const path = '/Users/test/promptgoal/attachments/copy-test/20260831-120000-000.md'
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input) === '/api/goal-dump') {
        return new Response(JSON.stringify({ path }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify(workspace), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    await loadGoalBoard(fetchMock)

    fireEvent.click(document.getElementById('dump-goal')!)

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(path))
    const dumpCall = fetchMock.mock.calls.find(([input]) => String(input) === '/api/goal-dump')
    expect(dumpCall).toBeDefined()
    expect(dumpCall?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(JSON.parse(String(dumpCall?.[1]?.body))).toEqual({
      workingCopyId: 'copy-test',
      text: '【变量区】\nTEST_ENV = BOECN\nTEST_HINTS = 大段测试内容\n\n【执行区】\n完整 Goal 正文',
    })
    expect(document.getElementById('dump-feedback')).toHaveTextContent('完整 Goal 已落盘，路径已复制。')
    expect(document.getElementById('dump-feedback')).toHaveTextContent(path)
    expect(document.getElementById('dump-goal')).toBeEnabled()
  })

  it('落盘失败时保留当前 Goal 并允许重试', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input) === '/api/goal-dump') {
        return new Response(JSON.stringify({ message: '磁盘写入失败' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify(workspace), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadGoalBoard(fetchMock)

    fireEvent.click(document.getElementById('dump-goal')!)

    await waitFor(() => {
      expect(document.getElementById('dump-feedback')).toHaveTextContent('磁盘写入失败，完整 Goal 未落盘，可重试。')
    })
    expect(document.getElementById('copy-body')).toHaveValue('完整 Goal 正文')
    expect(document.getElementById('dump-goal')).toBeEnabled()
  })
})

const createVersionedWorkspaceServer = (initial: object = workspace) => {
  let saved = JSON.parse(JSON.stringify(initial))
  let revision = 1
  const writes: object[] = []
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      if (new Headers(init.headers).get('If-Match') !== `"${revision}"`) {
        return new Response(JSON.stringify({ error: 'workspace_conflict' }), { status: 409 })
      }
      saved = JSON.parse(String(init.body))
      writes.push(saved)
      revision++
      return new Response(JSON.stringify({ success: true }), { headers: { ETag: `"${revision}"` } })
    }
    return new Response(JSON.stringify(saved), { headers: { ETag: `"${revision}"` } })
  })
  return {
    fetchMock,
    writes,
    saved: () => saved,
    update: (change: (value: typeof workspace) => void) => { change(saved); revision++ },
  }
}

describe('工作台保存冲突保护', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('旧页面不能覆盖服务器更新，不同位置的修改合并后一起保存', async () => {
    const server = createVersionedWorkspaceServer()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadGoalBoard(server.fetchMock)
    server.update(value => { value.workingCopies[0].body = 'Agent 更新的正文' })
    fireEvent.input(document.querySelector('textarea[aria-label="TEST_ENV 的值"]')!, { target: { value: 'PPE' } })
    fireEvent.click(document.getElementById('status')!)
    await waitFor(() => expect(document.getElementById('merge-workspace')).toBeEnabled())
    expect(server.saved().workingCopies[0].body).toBe('Agent 更新的正文')
    expect(server.saved().workingCopies[0].variables[0].value).toBe('BOECN')
    expect(document.querySelector('textarea[aria-label="TEST_ENV 的值"]')).toHaveValue('PPE')
    fireEvent.click(document.getElementById('merge-workspace')!)
    await waitFor(() => expect(document.getElementById('status')).toHaveTextContent('已保存'))
    expect(server.saved().workingCopies[0]).toMatchObject({
      body: 'Agent 更新的正文', variables: [{ name: 'TEST_ENV', value: 'PPE' }, { name: 'TEST_HINTS', value: '大段测试内容' }],
    })
    expect(server.saved().workingCopies[0].contentRevision).toBeGreaterThan(1)
    expect(server.writes).toHaveLength(1)
  })

  it('同一正文发生冲突时逐项选择，其他服务器修改仍然保留', async () => {
    const server = createVersionedWorkspaceServer()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadGoalBoard(server.fetchMock)
    server.update(value => {
      value.workingCopies[0].body = '服务器正文'
      value.workingCopies[0].variables[1].value = '服务器更新的参考'
    })
    fireEvent.input(document.getElementById('copy-body')!, { target: { value: '本页正文' } })
    fireEvent.click(document.getElementById('status')!)
    await waitFor(() => expect(document.getElementById('merge-workspace')).toBeDisabled())
    expect(document.getElementById('result-content')).toHaveTextContent('本页正文')
    expect(document.getElementById('result-content')).toHaveTextContent('服务器正文')
    fireEvent.click(document.querySelector('input[name="conflict-0"][value="local"]')!)
    fireEvent.click(document.getElementById('merge-workspace')!)
    await waitFor(() => expect(server.saved().workingCopies[0].body).toBe('本页正文'))
    expect(server.saved().workingCopies[0].variables[1].value).toBe('服务器更新的参考')
  })

  it('删除与编辑冲突不会自动复活副本，选择服务器后保留删除', async () => {
    const server = createVersionedWorkspaceServer()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadGoalBoard(server.fetchMock)
    server.update(value => { value.workingCopies = [] })
    fireEvent.input(document.getElementById('copy-body')!, { target: { value: '仍在编辑的正文' } })
    fireEvent.click(document.getElementById('status')!)
    await waitFor(() => expect(document.querySelector('input[name="conflict-0"][value="remote"]')).not.toBeNull())
    expect(server.saved().workingCopies).toHaveLength(0)
    fireEvent.click(document.querySelector('input[name="conflict-0"][value="remote"]')!)
    fireEvent.click(document.getElementById('merge-workspace')!)
    await waitFor(() => expect(document.getElementById('status')).toHaveTextContent('已保存'))
    expect(server.saved().workingCopies).toHaveLength(0)
    expect(server.saved().activeItem).toBeNull()
    expect(document.getElementById('detail')).toHaveTextContent('暂无 Goal 分组')
  })

  it('母版尚在编辑时保留草稿，完成编辑后再选择冲突内容', async () => {
    const server = createVersionedWorkspaceServer({ ...templateWorkspace, activeItem: { kind: 'template', id: 'template-meta' } })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadGoalBoard(server.fetchMock, () => expect(document.getElementById('edit-template')).not.toBeNull())
    fireEvent.click(document.getElementById('edit-template')!)
    fireEvent.input(document.getElementById('template-body')!, { target: { value: '尚未保存的母版草稿' } })
    server.update(() => { server.saved().templates[0].body = 'Agent 更新的母版' })
    fireEvent.click(document.getElementById('status')!)
    await waitFor(() => expect(document.getElementById('result-content')).toHaveTextContent('本页母版编辑仍保留'))
    expect(document.getElementById('template-body')).toHaveValue('尚未保存的母版草稿')
    expect(server.saved().templates[0].body).toBe('Agent 更新的母版')
    fireEvent.click(document.getElementById('close-result')!)
    fireEvent.click(document.getElementById('save-template')!)
    await waitFor(() => expect(document.querySelector('input[name="conflict-0"][value="local"]')).not.toBeNull())
    fireEvent.click(document.querySelector('input[name="conflict-0"][value="local"]')!)
    fireEvent.click(document.getElementById('merge-workspace')!)
    await waitFor(() => expect(server.saved().templates[0].body).toBe('尚未保存的母版草稿'))
    expect(server.saved().workingCopies).toEqual(templateWorkspace.workingCopies)
  })

  it('冲突返回前的新输入会保留，排队旧快照不会绕过冲突保护', async () => {
    const server = createVersionedWorkspaceServer()
    let finishPost: ((response: Response) => void) | undefined
    let holdFirst = true
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && holdFirst) {
        holdFirst = false
        return new Promise<Response>(resolve => { finishPost = resolve })
      }
      return server.fetchMock(input, init)
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadGoalBoard(fetchMock)
    server.update(value => { value.workingCopies[0].body = '服务器正文' })
    fireEvent.input(document.querySelector('textarea[aria-label="TEST_ENV 的值"]')!, { target: { value: 'PPE-1' } })
    fireEvent.click(document.getElementById('status')!)
    await waitFor(() => expect(finishPost).toBeDefined())
    fireEvent.input(document.querySelector('textarea[aria-label="TEST_ENV 的值"]')!, { target: { value: 'PPE-最新' } })
    fireEvent.click(document.getElementById('status')!)
    finishPost?.(new Response('{}', { status: 409 }))
    await waitFor(() => expect(document.getElementById('merge-workspace')).toBeEnabled())
    expect(server.writes).toHaveLength(0)
    fireEvent.click(document.getElementById('merge-workspace')!)
    await waitFor(() => expect(document.getElementById('status')).toHaveTextContent('已保存'))
    expect(server.saved().workingCopies[0].variables[0].value).toBe('PPE-最新')
    expect(server.saved().workingCopies[0].body).toBe('服务器正文')
    expect(server.writes).toHaveLength(1)
  })
})

const installClipboard = (writeText = vi.fn(async (_text: string) => undefined)) => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  return writeText
}

const createWorkspaceServer = () => {
  let saved = JSON.parse(JSON.stringify(workspace))
  const writes: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/goal-dump') {
      writes.push(JSON.parse(String(init?.body)).text)
      return new Response(JSON.stringify({ path: `/tmp/goals/file-${writes.length}.md` }))
    }
    if (init?.method === 'POST') saved = JSON.parse(String(init.body))
    return new Response(JSON.stringify(saved))
  })
  return { fetchMock, writes, saved: () => saved }
}

describe('Goal 移动工作流', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('在全屏编辑器中提取全文并撤销，附件仍随副本持久化', async () => {
    const server = createWorkspaceServer()
    await loadGoalBoard(server.fetchMock)
    fireEvent.click(document.querySelector('[data-expand-variable="1"]')!)
    fireEvent.click(document.getElementById('editor-dump-all')!)
    await waitFor(() => expect(document.getElementById('expanded-editor')).toHaveValue('/tmp/goals/file-1.md'))
    expect(server.writes).toEqual(['大段测试内容'])
    await waitFor(() => expect(document.getElementById('editor-undo')).toBeEnabled())
    fireEvent.click(document.getElementById('editor-undo')!)
    expect(document.getElementById('expanded-editor')).toHaveValue('大段测试内容')
    expect(document.getElementById('copy-body')).toHaveValue('完整 Goal 正文')
    await waitFor(() => expect(server.saved().workingCopies[0].variables[1].value).toBe('大段测试内容'))
    expect(server.saved().workingCopies[0].files).toEqual([expect.objectContaining({ kind: 'attachment', path: '/tmp/goals/file-1.md', label: 'TEST_HINTS' })])
    fireEvent.click(document.getElementById('close-expanded-editor')!)
    expect(document.querySelector('.layout')).not.toHaveAttribute('inert')
  })

  it('保留提取请求期间的新输入，不用旧选区覆盖内容', async () => {
    const server = createWorkspaceServer()
    let finishDump: ((response: Response) => void) | undefined
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/goal-dump') return new Promise<Response>(resolve => { finishDump = resolve })
      return server.fetchMock(input, init)
    })
    await loadGoalBoard(fetchMock)
    fireEvent.click(document.querySelector('[data-expand-variable="1"]')!)
    fireEvent.click(document.getElementById('editor-dump-all')!)
    await waitFor(() => expect(finishDump).toBeDefined())
    fireEvent.input(document.getElementById('expanded-editor')!, { target: { value: '请求期间继续输入的内容' } })
    finishDump?.(new Response(JSON.stringify({ path: '/tmp/goals/earlier-selection.md' })))
    await waitFor(() => expect(document.getElementById('editor-feedback')).toHaveTextContent('保留最新内容'))
    expect(document.getElementById('expanded-editor')).toHaveValue('请求期间继续输入的内容')
    expect(document.getElementById('editor-undo')).toBeDisabled()
    await waitFor(() => expect(server.saved().workingCopies[0].files).toHaveLength(1))
  })

  it('修改参数后文件标记过期，重新生成和刷新保留各版本', async () => {
    const server = createWorkspaceServer()
    installClipboard()
    await loadGoalBoard(server.fetchMock)
    fireEvent.click(document.getElementById('dump-goal')!)
    await waitFor(() => expect(document.getElementById('dump-feedback')).toHaveTextContent('路径已复制'))
    expect(document.getElementById('file-list')).toHaveTextContent('与当前内容一致')
    const originalFile = document.querySelector('[data-copy-file]')
    expect(originalFile).not.toBeNull()
    fireEvent.input(document.querySelector('textarea[aria-label="TEST_ENV 的值"]')!, { target: { value: 'PPE' } })
    expect(document.getElementById('file-list')).toHaveTextContent('内容已修改，请重新落盘')
    expect(document.querySelector('[data-copy-file]')).toBe(originalFile)
    fireEvent.click(document.getElementById('regenerate-goal')!)
    await waitFor(() => expect(server.saved().workingCopies[0].files).toHaveLength(2))
    await waitFor(() => expect(document.getElementById('regenerate-goal')).toBeEnabled())
    fireEvent.click(document.getElementById('reload')!)
    await waitFor(() => expect(document.getElementById('status')).toHaveTextContent('已加载'))
    expect(document.getElementById('file-list')).toHaveTextContent('版本 2')
    expect(document.getElementById('file-list')).toHaveTextContent('版本 1')
    expect(document.getElementById('file-list')).toHaveTextContent('与当前内容一致')
    expect(server.writes[1]).toContain('TEST_ENV = PPE')
  })

  it('复制被浏览器拒绝时给出完整的手动复制原文', async () => {
    const server = createWorkspaceServer()
    installClipboard(vi.fn(async () => { throw new Error('Clipboard blocked') }))
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadGoalBoard(server.fetchMock)
    fireEvent.click(document.getElementById('copy-goal')!)
    await waitFor(() => expect(document.getElementById('result-modal')).toHaveAttribute('aria-hidden', 'false'))
    expect(document.getElementById('result-text')).toHaveValue('【变量区】\nTEST_ENV = BOECN\nTEST_HINTS = 大段测试内容\n\n【执行区】\n完整 Goal 正文')
    fireEvent.click(document.getElementById('select-result')!)
    const text = document.getElementById('result-text') as HTMLTextAreaElement
    expect(text.selectionEnd - text.selectionStart).toBe(text.value.length)
  })
})

const templateWorkspace = {
  version: 1,
  templates: [{
    id: 'template-meta',
    title: '出GOAL｜元prompt',
    variables: [
      { name: '部署', defaultValue: 'ppe ppe_fl_dev4 CN' },
      { name: '已知坑', defaultValue: '坑1' },
    ],
    body: '母版正文',
    createdAt: '2026-10-22T00:00:00.000Z',
    updatedAt: '2026-10-22T00:00:00.000Z',
  }],
  workingCopies: [{
    id: 'copy-meta',
    sourceTemplateId: 'template-meta',
    sourceTemplateTitle: '出GOAL｜元prompt',
    title: '本次副本',
    variables: [
      { name: '部署', value: 'ppe ppe_fl_dev4 CN' },
      { name: '已知坑', value: '坑1' },
    ],
    body: '母版正文',
    createdAt: '2026-10-22T00:00:00.000Z',
    updatedAt: '2026-10-22T00:00:00.000Z',
  }],
  activeItem: { kind: 'copy', id: 'copy-meta' },
}

const createTemplateServer = (initial: object) => {
  let saved = JSON.parse(JSON.stringify(initial))
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') saved = JSON.parse(String(init.body))
    return new Response(JSON.stringify(saved))
  })
  return { fetchMock, saved: () => saved }
}

describe('Goal 母版维护', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('副本里的参数和正文经确认后存回母版，副本本身不变', async () => {
    const server = createTemplateServer(templateWorkspace)
    await loadGoalBoard(server.fetchMock, () => expect(document.querySelectorAll('.save-default')).toHaveLength(3))
    fireEvent.input(document.querySelector('textarea[aria-label="已知坑 的值"]')!, { target: { value: '坑1\n坑2：新踩的' } })
    fireEvent.input(document.getElementById('copy-body')!, { target: { value: '改过的正文' } })

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    fireEvent.click(document.querySelector('[data-save-default="1"]')!)
    expect(server.saved().templates[0].variables[1].defaultValue).toBe('坑1')

    confirmSpy.mockReturnValue(true)
    fireEvent.click(document.querySelector('[data-save-default="1"]')!)
    await waitFor(() => expect(server.saved().templates[0].variables[1].defaultValue).toBe('坑1\n坑2：新踩的'))
    expect(server.saved().templates[0].variables[0].defaultValue).toBe('ppe ppe_fl_dev4 CN')
    expect(server.saved().templates[0].body).toBe('母版正文')

    fireEvent.click(document.getElementById('save-body-default')!)
    await waitFor(() => expect(server.saved().templates[0].body).toBe('改过的正文'))
    expect(server.saved().workingCopies[0].variables[1].value).toBe('坑1\n坑2：新踩的')
  })

  it('源母版已删除的副本不显示存回按钮', async () => {
    const server = createTemplateServer({ ...templateWorkspace, templates: [] })
    await loadGoalBoard(server.fetchMock, () => expect(document.getElementById('copy-body')).not.toBeNull())
    expect(document.querySelector('.save-default')).toBeNull()
  })

  it('在母版页编辑并保存母版', async () => {
    const server = createTemplateServer({ ...templateWorkspace, activeItem: { kind: 'template', id: 'template-meta' } })
    await loadGoalBoard(server.fetchMock, () => expect(document.getElementById('edit-template')).not.toBeNull())
    fireEvent.click(document.getElementById('edit-template')!)
    fireEvent.input(document.querySelectorAll<HTMLTextAreaElement>('.draft-variable-value')[1], { target: { value: '坑1\n坑3' } })
    fireEvent.input(document.getElementById('template-body')!, { target: { value: '新的母版正文' } })
    fireEvent.click(document.getElementById('save-template')!)

    await waitFor(() => expect(server.saved().templates[0]).toMatchObject({
      id: 'template-meta',
      body: '新的母版正文',
      variables: [
        { name: '部署', defaultValue: 'ppe ppe_fl_dev4 CN' },
        { name: '已知坑', defaultValue: '坑1\n坑3' },
      ],
    }))
    expect(document.getElementById('edit-template')).not.toBeNull()
  })
})

describe('工作副本批量删除', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
  const multiple = { ...workspace, workingCopies: [workspace.workingCopies[0], {
    ...workspace.workingCopies[0], id: 'second', title: '第二个副本',
  }] }
  const click = (id: string) => fireEvent.click(document.getElementById(id)!)
  const select = (id: string) => fireEvent.click(document.querySelector(`[data-select-copy="${id}"]`)!)

  it('勾选不切换详情，仅保存一次，并保留当前副本', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(multiple)))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await loadGoalBoard(fetchMock)
    const title = document.getElementById('copy-title')
    click('manage-copies')
    expect(document.getElementById('delete-selected-copies')).toBeDisabled()
    select('second')
    expect(document.getElementById('copy-title')).toBe(title)
    click('delete-selected-copies')
    await waitFor(() => expect(document.getElementById('manage-copies')).toHaveTextContent('批量管理'))
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(posts).toHaveLength(1)
    const saved = JSON.parse(String(posts[0][1]?.body))
    expect(saved.workingCopies.map((copy: { id: string }) => copy.id)).toEqual(['copy-test'])
    expect(saved.activeItem).toEqual(workspace.activeItem)
    expect(document.getElementById('copy-title')).toBe(title)
  })

  it('取消确认保留勾选，退出管理清空勾选', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(multiple)))
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    await loadGoalBoard(fetchMock)
    click('manage-copies'); select('second'); click('delete-selected-copies')
    expect(document.querySelector('[data-select-copy="second"]')).toBeChecked()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    click('manage-copies'); click('manage-copies')
    expect(document.getElementById('delete-selected-copies')).toBeDisabled()
  })

  it('失败保留勾选，重试后切换到剩余副本', async () => {
    let fail = true
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'POST' && fail ? new Response('{}', { status: 500 }) : new Response(JSON.stringify(multiple)))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadGoalBoard(fetchMock)
    click('manage-copies'); select('copy-test'); click('delete-selected-copies')
    await waitFor(() => expect(document.getElementById('status')).toHaveTextContent('保存失败'))
    expect(document.querySelector('[data-select-copy="copy-test"]')).toBeChecked()
    expect(document.getElementById('copy-title')).toHaveValue('测试副本')
    fail = false
    click('delete-selected-copies')
    await waitFor(() => expect(document.getElementById('copy-title')).toHaveValue('第二个副本'))
  })

  it('全选可取消，全部删除后显示空态', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await loadGoalBoard(vi.fn(async () => new Response(JSON.stringify(multiple))))
    click('manage-copies'); click('select-all-copies')
    expect(document.getElementById('delete-selected-copies')).toHaveTextContent('删除所选（2）')
    click('select-all-copies')
    expect(document.getElementById('delete-selected-copies')).toBeDisabled()
    click('select-all-copies'); click('delete-selected-copies')
    await waitFor(() => expect(document.getElementById('detail')).toHaveTextContent('暂无 Goal 分组'))
    expect(document.getElementById('sidebar')).toHaveTextContent('从母版创建独立工作副本')
  })
})

it('加载超时展示中文提示，点击重试能恢复', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const fetchMock = vi.fn()
    .mockRejectedValueOnce(new DOMException('signal timed out', 'TimeoutError'))
    .mockImplementation(async () => new Response(JSON.stringify(workspace)))
  try {
    await loadGoalBoard(fetchMock, () => expect(document.getElementById('retry-load')).not.toBeNull())
    expect(document.getElementById('detail')).toHaveTextContent('加载工作台超时，请检查网络后重试。')
    fireEvent.click(document.getElementById('retry-load')!)
    await waitFor(() => expect(document.getElementById('copy-title')).toHaveValue('测试副本'))
  } finally {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  }
})

describe('工作台的小修改', () => {
  const media = 'application/vnd.vibeterm.goal-edits+json'
  const loaded = (data: object) => new Response(JSON.stringify(data), {
    headers: { ETag: '"r1"', 'Accept-Patch': media },
  })
  const ok = (revision: number) => new Response('{"success":true}', { headers: { ETag: '"r' + revision + '"' } })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('queues against the confirmed revision and excludes unchanged large fields and variables', async () => {
    const initial = structuredClone(templateWorkspace)
    initial.workingCopies[0].variables[1].value = '无关大变量'.repeat(12000)
    const writes: RequestInit[] = []
    let confirm!: (response: Response) => void
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method) return loaded(initial)
      writes.push(init)
      if (writes.length === 1) return new Promise<Response>(resolve => { confirm = resolve })
      return ok(writes.length + 1)
    })
    await loadGoalBoard(fetcher, () => expect(document.getElementById('copy-title')).not.toBeNull())
    fireEvent.input(document.getElementById('copy-title')!, { target: { value: '改名' } })
    fireEvent.click(document.getElementById('status')!)
    await waitFor(() => expect(writes).toHaveLength(1))
    fireEvent.input(document.querySelector('[aria-label="部署 的值"]')!, { target: { value: 'remote' } })
    fireEvent.click(document.getElementById('status')!)
    expect(writes).toHaveLength(1)
    confirm(ok(2))
    await waitFor(() => expect(writes).toHaveLength(2))
    expect(writes.map(i => i.method)).toEqual(['PATCH', 'PATCH'])
    expect(writes.map(i => new Headers(i.headers).get('If-Match'))).toEqual(['"r1"', '"r2"'])
    for (const request of writes) {
      expect(new Headers(request.headers).get('Content-Type')).toBe(media)
      expect(String(request.body).length).toBeLessThan(300)
    }
    expect(JSON.parse(String(writes[0].body))[0].fields.title).toBe('改名')
    const next = JSON.parse(String(writes[1].body))[0].fields
    expect(next.title).toBeUndefined()
    expect(next.variables).toEqual({ index: 0, name: '部署', value: 'remote' })
    fireEvent.click(document.querySelector('[data-kind="template"][data-id="template-meta"]')!)
    fireEvent.click(document.getElementById('status')!)
    await waitFor(() => expect(writes).toHaveLength(3))
    expect(JSON.parse(String(writes[2].body))).toEqual([{ op: 'select', item: { kind: 'template', id: 'template-meta' } }])
    fireEvent.click(document.getElementById('reload')!)
    await waitFor(() => expect(document.getElementById('status')).toHaveTextContent('已加载'))
    expect(writes).toHaveLength(3)
    const request = fetcher.mock.calls[fetcher.mock.calls.length - 1][1]
    expect(request?.method).toBeUndefined()
    expect(new Headers(request?.headers).get('If-None-Match')).toBe('"r4"')
  })

  it('refreshes a confirmed revision without writing and keeps edits made during the read', async () => {
    let finish!: (r: Response) => void
    const saved = ok(2)
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method) return saved.clone()
      if (!new Headers(init?.headers).has('If-None-Match')) return loaded(templateWorkspace)
      return new Promise<Response>(resolve => { finish = resolve })
    })
    await loadGoalBoard(fetcher, () => expect(document.getElementById('copy-title')).not.toBeNull())
    const reload = () => fireEvent.click(document.getElementById('reload')!)
    reload()
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    finish(new Response(null, { status: 304, headers: { ETag: '"r1"', 'Accept-Patch': media } }))
    await waitFor(() => expect(document.getElementById('status')).toHaveTextContent('已加载'))
    reload()
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3))
    fireEvent.input(document.getElementById('copy-title')!, { target: { value: '刷新中编辑' } })
    finish(loaded(templateWorkspace))
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4))
    expect(document.getElementById('copy-title')).toHaveValue('刷新中编辑')
    expect(fetcher.mock.calls.slice(1, 3).map(([, init]) => new Headers(init?.headers).get('If-None-Match')))
      .toEqual(['"r1"', '"r1"'])
    expect(fetcher.mock.calls[3][1]?.method).toBe('PATCH')
  })

  it('retries unsupported patches with the same revision and keeps deletions on full POST', async () => {
    const initial = structuredClone(templateWorkspace)
    initial.workingCopies[0].body = '大正文'.repeat(4000)
    const writes: RequestInit[] = []
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method) {
        const response = loaded(initial)
        response.headers.set('Accept-Encoding', 'gzip, identity')
        return response
      }
      writes.push(init)
      if (init.method === 'PATCH') return new Response(null, { status: 405 })
      return ok(writes.length)
    })
    await loadGoalBoard(fetcher, () => expect(document.getElementById('copy-title')).not.toBeNull())
    fireEvent.input(document.getElementById('copy-title')!, { target: { value: '兼容' } })
    fireEvent.click(document.getElementById('status')!)
    await waitFor(() => expect(writes).toHaveLength(2))
    expect(writes.map(i => i.method)).toEqual(['PATCH', 'POST'])
    expect(writes.map(i => new Headers(i.headers).get('If-Match'))).toEqual(['"r1"', '"r1"'])
    expect(new Headers(writes[1].headers).get('Content-Encoding')).toBeNull()
    expect(JSON.parse(String(writes[1].body)).workingCopies[0]).toMatchObject({ title: '兼容', body: initial.workingCopies[0].body })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    fireEvent.click(document.getElementById('manage-copies')!)
    fireEvent.click(document.querySelector('[data-select-copy]')!)
    fireEvent.click(document.getElementById('delete-selected-copies')!)
    await waitFor(() => expect(writes).toHaveLength(3))
    expect(writes[2].method).toBe('POST')
    expect(JSON.parse(String(writes[2].body)).workingCopies).toEqual([])
  })
})

describe('Goal 字典读取', () => {
  const media = 'application/vnd.vibeterm.goal-dict+json'
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('restores exact text before rendering, generating a goal or falling back to a full save', async () => {
    const repeated = '前缀"\n🧪test\\\n'
    const copy = { ...workspace.workingCopies[0], body: 0, variables: [{ name: 'X', value: 0 }], contentRevision: 5 }
    const encoded = [[repeated], { ...workspace, workingCopies: [copy] }]
    const writeText = installClipboard()
    const requests: RequestInit[] = []
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      requests.push(init || {})
      return init?.method === 'POST'
        ? new Response('{"success":true}', { headers: { ETag: '"2"' } })
        : new Response(JSON.stringify(encoded), { headers: { 'Content-Type': media, ETag: '"1"' } })
    })
    await loadGoalBoard(fetcher, () => expect(document.getElementById('copy-body')).toHaveValue(repeated))
    expect(new Headers(requests[0].headers).get('Accept')).toContain(media)
    expect(document.querySelector('[aria-label="X 的值"]')).toHaveValue(repeated)
    fireEvent.click(document.getElementById('copy-goal')!)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('【变量区】\nX = ' + repeated.replace(/\n/g, '\n  ') + '\n\n【执行区】\n' + repeated))
    fireEvent.input(document.getElementById('copy-title')!, { target: {value:'renamed'} })
    fireEvent.click(document.getElementById('status')!)
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(new Headers(requests[1].headers).get('If-Match')).toBe('"1"')
    expect(JSON.parse(String(requests[1].body)).workingCopies[0]).toMatchObject({
      contentRevision: 5, body:repeated, variables:[{name:'X',value:repeated}], title:'renamed',
    })
  })

  it.each([-1, 2, 0.5])('rejects an invalid reference %s before offering to save', async bad => {
    vi.spyOn(console,'error').mockImplementation(() => undefined)
    const encoded = [['ok'],{...workspace,workingCopies:[{...workspace.workingCopies[0],body:bad}]}]
    const fetcher = vi.fn(async () => new Response(JSON.stringify(encoded), {headers:{'Content-Type':media}}))
    await loadGoalBoard(fetcher, () => expect(document.getElementById('retry-load')).not.toBeNull())
    expect(document.getElementById('detail')).toHaveTextContent('索引无效')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
