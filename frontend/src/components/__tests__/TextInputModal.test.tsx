import { Profiler } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { InputSendResult } from '../../contexts/TerminalContext'
import { TextInputModal } from '../TextInputModal'

const renderModal = (
  onSend: (text: string) => InputSendResult | Promise<InputSendResult>,
  onClose = vi.fn(),
) => {
  render(
    <TextInputModal
      isOpen
      onClose={onClose}
      onSend={onSend}
      presetGroups={[]}
      activePresetGroupId=""
      onActivePresetGroupChange={vi.fn()}
      onPresetGroupsChange={vi.fn()}
    />,
  )
  return { onClose }
}

describe('TextInputModal reliable send', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('edits a nonempty native draft without committing the template controls', () => {
    const commits = vi.fn()
    const preset = { label: 'Append block', text: 'next' }
    render(
      <Profiler id="draft" onRender={commits}>
        <TextInputModal isOpen onClose={vi.fn()} onSend={vi.fn()}
          presetGroups={[{ id: 'group', label: 'Group', presets: [preset] }]}
          activePresetGroupId="group" onActivePresetGroupChange={vi.fn()} onPresetGroupsChange={vi.fn()} />
      </Profiler>,
    )
    const input = screen.getByPlaceholderText<HTMLTextAreaElement>('Type or paste text...')
    fireEvent.change(input, { target: { value: 'ac' } })
    const initialCommits = commits.mock.calls.length
    fireEvent.change(input, { target: { value: 'a中c', selectionStart: 2, selectionEnd: 2 } })
    expect(commits).toHaveBeenCalledTimes(initialCommits)
    expect(input.selectionStart).toBe(2)
    expect(sessionStorage.getItem('ttyd_text_input_draft')).toBe('a中c')
    fireEvent.click(screen.getByRole('button', { name: 'Append block' }))
    expect(input).toHaveValue('a中c\nnext')
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })

  it('keeps the capped textarea at its measured height until the draft can fit again', () => {
    vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { height: 500 }))
    renderModal(vi.fn())
    const input = screen.getByPlaceholderText<HTMLTextAreaElement>('Type or paste text...')
    let contentHeight = 600
    const readAt: string[] = []
    Object.defineProperty(input, 'scrollHeight', {
      get: () => { readAt.push(input.style.height); return contentHeight },
    })
    fireEvent.change(input, { target: { value: 'long draft' } })
    expect(input.style.height).toBe('200px')
    readAt.length = 0
    fireEvent.change(input, { target: { value: 'long draft plus a character' } })
    expect(readAt).toEqual(['200px'])
    contentHeight = 32
    fireEvent.change(input, { target: { value: 'short' } })
    expect(input.style.height).toBe('32px')
    expect(input.style.overflowY).toBe('hidden')
  })

  it('fits an open draft to keyboard height without moving the caret or stealing focus', () => {
    vi.useFakeTimers()
    try {
      const viewport = Object.assign(new EventTarget(), { height: 800 })
      vi.stubGlobal('visualViewport', viewport)
      renderModal(vi.fn())
      const input = screen.getByPlaceholderText<HTMLTextAreaElement>('Type or paste text...')
      Object.defineProperty(input, 'scrollHeight', { value: 500 })
      fireEvent.change(input, { target: { value: 'draft 中文' } })
      act(() => vi.advanceTimersByTime(50))
      input.setSelectionRange(2, 5)
      const send = screen.getByRole('button', { name: 'Send' })
      send.focus()
      viewport.height = 500
      act(() => {
        viewport.dispatchEvent(new Event('resize'))
        vi.advanceTimersByTime(100)
      })
      expect(input.style.height).toBe('200px')
      expect(input.style.overflowY).toBe('auto')
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5])
      expect(send).toHaveFocus()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the complete draft open and out of history when sending fails', async () => {
    const text = 'START 中文 😀\n\n```md\n完整代码块\n```\nEND'
    const onSend = vi.fn<(text: string) => InputSendResult>(() => ({
      ok: false,
      reason: 'disconnected',
    }))
    const { onClose } = renderModal(onSend)
    const textarea = screen.getByPlaceholderText('Type or paste text...')

    fireEvent.change(textarea, { target: { value: text } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith(text)
      expect(screen.getByRole('alert')).toHaveTextContent('连接已断开')
    })
    expect(textarea).toHaveValue(text)
    expect(sessionStorage.getItem('ttyd_text_input_draft')).toBe(text)
    expect(localStorage.getItem('ttyd_input_history')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('clears, closes, and writes history only after a successful send', async () => {
    const text = '第一行\n第二行\n最后一行'
    const onSend = vi.fn<(text: string) => InputSendResult>(() => ({
      ok: true,
      byteLength: new TextEncoder().encode(text).byteLength,
    }))
    const { onClose } = renderModal(onSend)
    const textarea = screen.getByPlaceholderText('Type or paste text...')

    fireEvent.change(textarea, { target: { value: text } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith(text)
      expect(textarea).toHaveValue('')
    })
    expect(sessionStorage.getItem('ttyd_text_input_draft')).toBeNull()
    expect(JSON.parse(localStorage.getItem('ttyd_input_history') ?? '[]')).toEqual([text])
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('waits for asynchronous acknowledgement before clearing the draft', async () => {
    const text = '完整的多行\nprompt'
    let resolveSend: (result: InputSendResult) => void = () => undefined
    const onSend = vi.fn(() => new Promise<InputSendResult>(resolve => { resolveSend = resolve }))
    const { onClose } = renderModal(onSend)
    const textarea = screen.getByPlaceholderText('Type or paste text...')

    fireEvent.change(textarea, { target: { value: text } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(screen.getByRole('button', { name: '发送中…' })).toBeDisabled()
    expect(textarea).toHaveValue(text)
    expect(onClose).not.toHaveBeenCalled()

    resolveSend({ ok: true, byteLength: new TextEncoder().encode(text).byteLength })
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(sessionStorage.getItem('ttyd_text_input_draft')).toBeNull()
  })

  it('retains edits made while the previous text awaits acknowledgement', async () => {
    let acknowledge: (result: InputSendResult) => void = () => undefined
    const { onClose } = renderModal(() => new Promise(resolve => { acknowledge = resolve }))
    const textarea = screen.getByPlaceholderText('Type or paste text...')
    fireEvent.change(textarea, { target: { value: 'first' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    fireEvent.change(textarea, { target: { value: '下一条草稿' } })
    acknowledge({ ok: true, byteLength: 5 })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
    expect(sessionStorage.getItem('ttyd_text_input_draft')).toBe('下一条草稿')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('does not submit the composing IME text on Ctrl-Enter', () => {
    const send = vi.fn(() => ({ ok: true as const, byteLength: 3 }))
    renderModal(send)
    const textarea = screen.getByPlaceholderText('Type or paste text...')
    fireEvent.change(textarea, { target: { value: '拼' } })
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(send).not.toHaveBeenCalled()
  })

  it('places the caret after appended preset text', async () => {
    const presetText = 'P3 测试补充信息\nTEST_HINTS = '
    render(
      <TextInputModal
        isOpen
        onClose={vi.fn()}
        onSend={() => ({ ok: true, byteLength: 0 })}
        presetGroups={[{
          id: 'mobile',
          label: '移动完整',
          presets: [{ label: 'TEST_HINTS（末尾填写）', text: presetText }],
        }]}
        activePresetGroupId="mobile"
        onActivePresetGroupChange={vi.fn()}
        onPresetGroupsChange={vi.fn()}
      />,
    )
    const textarea = screen.getByPlaceholderText('Type or paste text...') as HTMLTextAreaElement

    fireEvent.click(screen.getByRole('button', { name: 'TEST_HINTS（末尾填写）' }))

    await waitFor(() => {
      expect(textarea).toHaveFocus()
      expect(textarea.selectionStart).toBe(presetText.length)
      expect(textarea.selectionEnd).toBe(presetText.length)
    })
  })

  it('dumps the current draft, copies its path, and leaves the draft unsent', async () => {
    const text = '最新草稿\n包含尚未保存的编辑'
    const path = '/Users/test/promptgoal/20260719-013245-123.md'
    const fetchMock = vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ path }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )))
    const writeText = vi.fn(() => Promise.resolve())
    vi.stubGlobal('fetch', fetchMock)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const onSend = vi.fn<(value: string) => InputSendResult>(() => ({ ok: true, byteLength: 0 }))
    const { onClose } = renderModal(onSend)
    const textarea = screen.getByPlaceholderText('Type or paste text...')

    fireEvent.change(textarea, { target: { value: text } })
    fireEvent.click(screen.getByRole('button', { name: '落盘并复制路径' }))

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(path))
    expect(fetchMock).toHaveBeenCalledWith('/api/dump-file', expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: text,
    }))
    expect(textarea).toHaveValue(text)
    expect(sessionStorage.getItem('ttyd_text_input_draft')).toBe(text)
    expect(onSend).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(localStorage.getItem('ttyd_input_history')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent(`已落盘：${path}`)
    expect(screen.getByRole('button', { name: '落盘并复制路径' })).toBeEnabled()
  })

  it('disables dumping for an empty draft', () => {
    renderModal(() => ({ ok: true, byteLength: 0 }))

    expect(screen.getByRole('button', { name: '落盘并复制路径' })).toBeDisabled()
  })

  it('keeps the draft and shows an API error when dumping fails', async () => {
    const text = '不能丢失的草稿'
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ error: 'write_failed', message: '磁盘写入失败' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    ))))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const onSend = vi.fn<(value: string) => InputSendResult>(() => ({ ok: true, byteLength: 0 }))
    renderModal(onSend)
    const textarea = screen.getByPlaceholderText('Type or paste text...')

    fireEvent.change(textarea, { target: { value: text } })
    fireEvent.click(screen.getByRole('button', { name: '落盘并复制路径' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('磁盘写入失败')
    expect(textarea).toHaveValue(text)
    expect(sessionStorage.getItem('ttyd_text_input_draft')).toBe(text)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('shows the complete path when both clipboard methods fail', async () => {
    const path = '/Users/test/promptgoal/manual-copy.md'
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ path }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(() => Promise.reject(new Error('blocked'))) },
    })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn(() => false),
    })
    renderModal(() => ({ ok: true, byteLength: 0 }))

    fireEvent.change(screen.getByPlaceholderText('Type or paste text...'), {
      target: { value: '需要手动复制' },
    })
    fireEvent.click(screen.getByRole('button', { name: '落盘并复制路径' }))

    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('已落盘，但自动复制失败')
    expect(status).toHaveTextContent(path)
  })
})


it('protects templates while loading without disabling ordinary text input', () => {
  render(<TextInputModal isOpen templatesReady={false} onClose={vi.fn()} onSend={vi.fn()}
    presetGroups={[]} activePresetGroupId="" onActivePresetGroupChange={vi.fn()} onPresetGroupsChange={vi.fn()} />)
  expect(screen.getByRole('button', { name: /模板加载中/ })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Manage presets' })).toBeDisabled()
  const input = screen.getByPlaceholderText('Type or paste text...')
  expect(input).not.toBeDisabled()
  fireEvent.change(input, { target: { value: 'still usable' } })
  expect(input).toHaveValue('still usable')
})
