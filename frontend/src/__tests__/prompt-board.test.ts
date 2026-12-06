import { fireEvent, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { legacyGroupSelection } from '../../public/config-raw.js'
import boardTransfer from '../../public/board-transfer.js?raw'
import promptBoardHtml from '../../public/prompt-board.html?raw'

const TEMPLATE = '模板正文：全方面严谨测试，确保功能没问题'

const createConfig = () => ({
  commands: [],
  presets: [] as { label: string; text: string }[],
  presetGroups: [{
    id: 'goal',
    label: 'goal',
    presets: [
      { label: '出GOAL', text: TEMPLATE },
      { label: '另一个', text: '另一个正文' },
    ],
  }],
  activePresetGroupId: 'goal',
})

type Config = ReturnType<typeof createConfig>

const createServer = () => {
  let saved: Config = createConfig()
  const posts: Config[] = []
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      saved = JSON.parse(String(init.body))
      posts.push(saved)
      return new Response('{}', { status: 200 })
    }
    return new Response(JSON.stringify(saved), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  })
  return { fetchMock, posts, savedText: (i = 0) => saved.presetGroups[0].presets[i]?.text }
}

const loadPromptBoard = async (fetchMock: ReturnType<typeof vi.fn>) => {
  const script = promptBoardHtml.match(/<script>([\s\S]*)<\/script>/)?.[1]
    .replace("import('./config-raw.js')", 'Promise.resolve(rawModule)')
  if (!script) throw new Error('Prompt 库脚本缺失')

  document.open()
  document.write(promptBoardHtml.replace(/<script>[\s\S]*<\/script>/, ''))
  document.close()
  vi.stubGlobal('fetch', fetchMock)
  // 包一层函数作用域，同一个文件里多次加载时顶层 const 不会重复声明。
  window.eval(`(rawModule => {${boardTransfer}\n${script}\n})`)({ legacyGroupSelection })

  await waitFor(() => {
    expect(document.querySelector('.detail textarea.prompt-text')).not.toBeNull()
  })
}

const editor = () => document.querySelector<HTMLTextAreaElement>('.detail textarea.prompt-text')!
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('.detail button')]
  .find(btn => btn.textContent === text)!
const typeDraft = (value: string) => fireEvent.input(editor(), { target: { value } })

describe('Prompt 库「使用」模式的临时改动', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('临时改动不写回模板，复制用改动后的内容，刷新后还在，重置后回到模板', async () => {
    const server = createServer()
    const writeText = vi.fn(async (_text: string) => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await loadPromptBoard(server.fetchMock)

    typeDraft(`${TEMPLATE}\n这次补充：部署到 ppe_fl_dev4`)
    fireEvent.change(editor())
    fireEvent.click(button('复制内容'))

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${TEMPLATE}\n这次补充：部署到 ppe_fl_dev4`))
    expect(server.posts).toHaveLength(0)
    expect(document.querySelector('.prompt-row.active .draft-badge')).not.toBeNull()

    await loadPromptBoard(server.fetchMock)
    expect(editor()).toHaveValue(`${TEMPLATE}\n这次补充：部署到 ppe_fl_dev4`)

    vi.spyOn(window, 'confirm').mockReturnValue(true)
    fireEvent.click(button('重置为模板'))
    expect(editor()).toHaveValue(TEMPLATE)
    expect(document.querySelector('.draft-badge')).toBeNull()
    expect(server.posts).toHaveLength(0)
  })

  it('写回模板需要确认，确认后才保存', async () => {
    const server = createServer()
    await loadPromptBoard(server.fetchMock)
    typeDraft('改过的正文')

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    fireEvent.click(button('写回模板'))
    expect(server.posts).toHaveLength(0)

    confirmSpy.mockReturnValue(true)
    fireEvent.click(button('写回模板'))
    await waitFor(() => expect(server.posts).toHaveLength(1))
    expect(server.savedText()).toBe('改过的正文')
    expect(document.querySelector('.draft-badge')).toBeNull()
  })

  it('另存为新 prompt 时原模板不变', async () => {
    const server = createServer()
    await loadPromptBoard(server.fetchMock)
    typeDraft('这次的变体')
    vi.spyOn(window, 'prompt').mockReturnValue('出GOAL（dev4）')

    fireEvent.click(button('另存为新 prompt'))

    await waitFor(() => expect(server.posts).toHaveLength(1))
    expect(server.posts[0].presetGroups[0].presets).toEqual([
      { label: '出GOAL', text: TEMPLATE },
      { label: '出GOAL（dev4）', text: '这次的变体' },
      { label: '另一个', text: '另一个正文' },
    ])
    expect(document.querySelector('.detail-title')).toHaveTextContent('出GOAL（dev4）')
    expect(document.querySelector('.draft-badge')).toBeNull()
  })

  it('「编辑模板」模式下改动直接保存到模板，切换 prompt 后回到「使用」', async () => {
    const server = createServer()
    await loadPromptBoard(server.fetchMock)

    fireEvent.click(document.querySelector<HTMLButtonElement>('.detail-mode button[data-mode="edit"]')!)
    fireEvent.input(editor(), { target: { value: '直接改模板' } })
    fireEvent.change(editor())

    await waitFor(() => expect(server.posts).toHaveLength(1))
    expect(server.savedText()).toBe('直接改模板')

    fireEvent.click(document.querySelectorAll<HTMLElement>('.prompt-row')[1])
    expect(document.querySelector('.detail-mode button.active')).toHaveAttribute('data-mode', 'use')
  })
})

it('saves rapid template changes in order and sends only the newest pending snapshot', async () => {
  const config = createConfig()
  const bodies: Config[] = []
  let finish: (() => void) | undefined
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return new Response(JSON.stringify(config))
    bodies.push(JSON.parse(String(init.body)))
    if (bodies.length === 1) await new Promise<void>(resolve => { finish = resolve })
    return new Response('{}')
  })
  try {
    await loadPromptBoard(fetchMock)
    fireEvent.click(document.querySelector<HTMLButtonElement>('.detail-mode [data-mode="edit"]')!)
    for (const value of ['first', 'middle', 'latest']) {
      fireEvent.input(editor(), { target: { value } })
      fireEvent.change(editor())
    }
    expect(bodies.map(body => body.presets[0].text)).toEqual(['first'])
    finish?.()
    await waitFor(() => expect(bodies.map(body => body.presets[0].text)).toEqual(['first', 'latest']))
    expect(bodies[1].presetGroups[0].presets[0].text).toBe('latest')
  } finally { vi.unstubAllGlobals() }
})

it('retries a rejected gzip POST as identity with the same revision when the server is replaced', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response('{"error":"invalid_json"}', {status:400}))
    .mockResolvedValueOnce(new Response('{}'))
    .mockResolvedValueOnce(new Response('{}'))
  const { Blob: nativeBlob } = await vi.importActual<{ Blob: typeof Blob }>('node:buffer')
  vi.stubGlobal('Blob', nativeBlob)
  vi.stubGlobal('fetch', fetchMock)
  const post = window.eval('(() => {' + boardTransfer + '; return postBoardJson})()') as (
    url: string, json: string, gzip: boolean, headers: Record<string, string>, timeout: number
  ) => Promise<Response>
  try {
    const json = JSON.stringify({body: '字段🧪'.repeat(3000)})
    for (let i = 0; i < 2; i++) {
      expect((await post('/api/goal-workspace', json, true, {'If-Match':'"revision"'}, 10000)).ok).toBe(true)
    }
    expect(fetchMock.mock.calls.map(([, init]) => init.headers['Content-Encoding'])).toEqual(['gzip', undefined, undefined])
    for (const [, init] of fetchMock.mock.calls) expect(init.headers['If-Match']).toBe('"revision"')
    expect(fetchMock.mock.calls[1][1].body).toBe(json)
  } finally { vi.unstubAllGlobals() }
})

it('patches group selections and waits for a queued edit before reloading the board', async () => {
  const original = createConfig()
  original.presetGroups.push({ id: 'b', label: 'B', presets: [{ label: 'b', text: 'second' }] })
  let saved = structuredClone(original)
  let complete: (() => void) | undefined
  const writes: string[] = []
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      saved = JSON.parse(String(init.body))
      writes.push(saved.presetGroups[0].presets[0].text)
      if (writes.length === 1) await new Promise<void>(resolve => { complete = resolve })
      return new Response('{}')
    }
    if (init?.method === 'PATCH') {
      const patch = JSON.parse(String(init.body))
      expect(patch).toEqual({ activePresetGroupId: 'b' })
      saved.activePresetGroupId = patch.activePresetGroupId
      saved.presets = saved.presetGroups[1].presets
      writes.push('selected')
      return new Response('{}')
    }
    return new Response(JSON.stringify(saved), { headers: { 'vibeterm-group-patch': 'application/vnd.vibeterm.active-group+json' } })
  })
  try {
    await loadPromptBoard(fetchMock)
    const groups = () => document.querySelectorAll<HTMLElement>('#groups .item')
    fireEvent.click(groups()[0])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fireEvent.click(document.querySelector<HTMLButtonElement>('.detail-mode [data-mode="edit"]')!)
    for (const value of ['first','latest']) {
      fireEvent.input(editor(), { target: { value } }); fireEvent.change(editor())
    }
    fireEvent.click(document.querySelector('#reload')!)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    complete?.()
    await waitFor(() => expect(writes).toEqual(['first','latest']))
    await waitFor(() => expect(document.querySelector('#status')).toHaveTextContent('已同步'))
    expect(editor()).toHaveValue('latest')
    fireEvent.click(groups()[1])
    await waitFor(() => expect(writes).toEqual(['first','latest','selected']))
    expect(saved.presetGroups[0].presets[0].text).toBe('latest')
  } finally { vi.unstubAllGlobals() }
})

it('keeps unconfirmed template content when a selection follows a failed full write', async () => {
  const config = createConfig()
  config.presetGroups.push({ id:'second', label:'Second', presets:[{ label:'prompt', text:'second' }] })
  const writes: { method: string; body: Config }[] = []
  let fail: (() => void) | undefined
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init?.method) return new Response(JSON.stringify(config), { headers: { 'vibeterm-group-patch':'application/vnd.vibeterm.active-group+json' } })
    writes.push({ method: init.method, body: JSON.parse(String(init.body)) })
    if (writes.length === 1) {
      await new Promise<void>(resolve => { fail = resolve })
      return new Response('', {status:500})
    }
    return new Response('{}')
  })
  try {
    await loadPromptBoard(fetchMock)
    fireEvent.click(document.querySelector<HTMLButtonElement>('.detail-mode [data-mode="edit"]')!)
    fireEvent.input(editor(), { target: { value:'local template' } })
    fireEvent.change(editor())
    const leaving = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leaving)
    expect(leaving.defaultPrevented).toBe(true)
    fireEvent.click(document.querySelectorAll<HTMLElement>('#groups .item')[1])
    fail?.()
    await waitFor(() => expect(document.querySelector('#status')).toHaveTextContent('已同步'))
    expect(writes.map(w => w.method)).toEqual(['POST', 'POST'])
    expect(writes[1].body.presetGroups[0].presets[0].text).toBe('local template')
    expect(writes[1].body.activePresetGroupId).toBe('second')
    expect(writes[1].body.presets).toEqual(config.presetGroups[1].presets)
    const clean = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)
  } finally { vi.unstubAllGlobals() }
})
