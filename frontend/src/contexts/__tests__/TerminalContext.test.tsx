import { StrictMode } from 'react'
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTerminalKeyHandler } from '../../utils/terminal-key-input'
import { withTargetChange } from '../../utils/terminal-target-change'
import type { PasteResultCapture } from '../../utils/terminal-paste'

import {
  TerminalProvider,
  useTerminal,
  type InputSendResult,
  type TerminalContextValue,
} from '../TerminalContext'
import flateFrames from '../../utils/__tests__/fixtures/flate2-frames.json'
import { getNetworkQuality, recordRttSample, resetNetworkQualityForTests } from '../../utils/network-quality'

class MockWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  static instances: MockWebSocket[] = []

  readonly url: string
  readonly protocols?: string | string[]
  protocol = ''
  readyState = MockWebSocket.CONNECTING
  binaryType = ''
  onopen: (() => void) | null = null
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null
  onclose: ((event: { reason: string; code?: number }) => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  send = vi.fn<(data: ArrayBufferView) => void>()
  close = vi.fn(() => { this.readyState = MockWebSocket.CLOSED })

  constructor(url: string, protocols?: string | string[]) {
    this.url = url
    this.protocols = protocols
    MockWebSocket.instances.push(this)
  }

  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }
}

let contextValue: TerminalContextValue | null = null

const ContextCapture = () => {
  contextValue = useTerminal()
  return null
}

const getContext = (): TerminalContextValue => {
  if (!contextValue) throw new Error('Terminal context was not captured')
  return contextValue
}

describe('TerminalContext', () => {
  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    MockWebSocket.instances = []
    contextValue = null
    localStorage.removeItem('net_rtt_estimate')
    resetNetworkQualityForTests()
    window.history.replaceState({}, '', '/')
  })

  it('returns disconnected without attempting a WebSocket send', () => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]

    expect(getContext().sendInput('preserved')).toEqual({ ok: false, reason: 'disconnected' })
    expect(ws.send).not.toHaveBeenCalled()
  })

  it.each([false, true])('restores once on a complete tty marker with a compact or legacy list (%s)', async legacy => {
    const key = 'ttyd_last_tmux_session'
    const name = 'old + 新'
    sessionStorage.setItem(key, name)
    try {
      vi.useFakeTimers()
      vi.stubGlobal('WebSocket', MockWebSocket)
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(
        legacy ? { sessions: [{ name }], currentSession: 'other' } : { sessionExists: true, currentSession: 'other' },
      )).mockResolvedValueOnce(Response.json({ success: true }))
      render(<TerminalProvider><ContextCapture /></TerminalProvider>)
      const ws = MockWebSocket.instances[0]
      act(() => ws.open())
      const output = (s: string) => act(() => ws.onmessage?.({ data: new TextEncoder().encode('0' + s).buffer }))
      output('\x1b]7337;/dev/pts/1')
      expect(fetchMock).not.toHaveBeenCalled()
      // A split OSC gets its complete tty from xterm, even when the connection was slow.
      await act(async () => { await vi.advanceTimersByTimeAsync(3200) })
      act(() => getContext().setClientTty('/dev/pts/12'))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      output('\x1b]7337;/dev/pts/12\x07')
      act(() => getContext().setClientTty('/dev/pts/12'))
      await act(async () => {})
      const urls = fetchMock.mock.calls.map(([url]) => new URL(String(url), 'http://localhost'))
      expect(urls.map(url => url.pathname)).toEqual(['/api/tmux/list', '/api/tmux/switch'])
      expect(urls.map(url => url.searchParams.get('client_tty'))).toEqual(['/dev/pts/12', '/dev/pts/12'])
      expect(urls[0].searchParams.get('restore_session')).toBe(name)
      expect(urls[1].searchParams.get('session')).toBe(name)
    } finally { sessionStorage.removeItem(key) }
  })

  it.each([true, false])('uses the server’s direct-attach confirmation without a second lookup (exists=%s)', exists => {
    const key = 'ttyd_last_tmux_session'
    sessionStorage.setItem(key, 'saved')
    try {
      vi.stubGlobal('WebSocket', MockWebSocket)
      const fetchMock = vi.spyOn(globalThis, 'fetch')
      render(<TerminalProvider><ContextCapture /></TerminalProvider>)
      const ws = MockWebSocket.instances[0]
      expect(new URL(ws.url).searchParams.get('restore_session')).toBe('saved')
      act(() => ws.open())
      const output = (s: string) => act(() => ws.onmessage?.({ data: new TextEncoder().encode(s).buffer }))
      output('4' + JSON.stringify({ type: 'tmux-restore', exists }))
      output('0\x1b]7337;/dev/pts/42\x07')
      expect(sessionStorage.getItem(key)).toBe(exists ? 'saved' : null)
      expect(getContext().clientTty).toBe('/dev/pts/42')
      expect(fetchMock).not.toHaveBeenCalled()
    } finally { sessionStorage.removeItem(key) }
  })

  it.each([true, false])('ignores a retired connection’s late restore lookup (exists=%s)', async exists => {
    const key = 'ttyd_last_tmux_session'
    sessionStorage.setItem(key, 'keep')
    try {
      vi.stubGlobal('WebSocket', MockWebSocket)
      let reply!: (response: Response) => void
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(resolve => { reply = resolve }))
      render(<TerminalProvider><ContextCapture /></TerminalProvider>)
      const ws = MockWebSocket.instances[0]
      act(() => ws.open())
      act(() => ws.onmessage?.({ data: new TextEncoder().encode('0\x1b]7337;/dev/pts/42\x07').buffer }))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      act(() => getContext().reconnect())
      await act(async () => reply(Response.json({ sessionExists: exists, currentSession: 'other' })))
      expect(sessionStorage.getItem(key)).toBe('keep')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally { sessionStorage.removeItem(key) }
  })

  it('connects directly to the requested herdr pane', () => {
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)

    render(<TerminalProvider><ContextCapture /></TerminalProvider>)

    expect(MockWebSocket.instances[0].url).toMatch(/\/ws\?mux=herdr&pane=w4%3Ap1$/)
    expect(getContext().mux).toBe('herdr')
    expect(getContext().paneId).toBe('w4:p1')
  })

  it('pastes multiline Herdr text through the acknowledged pane paste API', async () => {
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)
    const text = '第一行\n第二行 😀'
    const byteLength = new TextEncoder().encode(text).byteLength
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ success: true, byteLength }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)

    await expect(getContext().submitText(text)).resolves.toEqual({ ok: true, byteLength })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/herdr/paste?pane=w4%3Ap1',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ text }),
      }),
    )
  })

  it('returns the Herdr paste error without reporting a false success', async () => {
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ error: 'paste_failed', message: 'pane input unavailable' }),
      { status: 502, headers: { 'Content-Type': 'application/json' } },
    ))
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)

    await expect(getContext().submitText('first\nsecond')).resolves.toEqual({
      ok: false,
      reason: 'sendFailed',
      message: 'pane input unavailable',
    })
  })

  it('keeps single-line Herdr input on the existing terminal paste path', async () => {
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const pasteResult: InputSendResult = { ok: true, byteLength: 11 }
    const pasteHandler = vi.fn(() => pasteResult)
    getContext().registerPasteHandler(pasteHandler)

    await expect(getContext().submitText('single line')).resolves.toEqual(pasteResult)
    expect(pasteHandler).toHaveBeenCalledWith('single line')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks the Herdr paste API to press Enter when submitting a prompt', async () => {
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ success: true, byteLength: 5, submitted: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)

    await expect(getContext().submitText('a\nb c', { submit: true })).resolves.toEqual({ ok: true, byteLength: 5 })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/herdr/paste?pane=w4%3Ap1',
      expect.objectContaining({ body: JSON.stringify({ text: 'a\nb c', submit: true }) }),
    )
  })

  it('pastes then sends Enter over the socket when submitting outside Herdr', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    const pasteHandler = vi.fn((): InputSendResult => ({ ok: true, byteLength: 9 }))
    getContext().registerPasteHandler(pasteHandler)

    const sentBytes = () => ws.send.mock.calls.map(([data]) => Array.from(data as Uint8Array))
    const pending = getContext().submitText('explain\nx', { submit: true })
    expect(pasteHandler).toHaveBeenCalledWith('explain\nx')
    expect(sentBytes()).not.toContainEqual([0x30, 0x0d])
    await vi.advanceTimersByTimeAsync(200)
    await expect(pending).resolves.toEqual({ ok: true, byteLength: 9 })
    expect(sentBytes()).toContainEqual([0x30, 0x0d])
  })

  it('keeps a delayed submit out of a replacement socket', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    act(() => MockWebSocket.instances[0].open())
    getContext().registerPasteHandler(() => ({ ok: true, byteLength: 2 }))
    const pending = getContext().submitText('ok', { submit: true })
    act(() => getContext().reconnect())
    const replacement = MockWebSocket.instances[MockWebSocket.instances.length - 1]
    act(() => replacement.open())
    await vi.advanceTimersByTimeAsync(200)
    expect(await pending).toEqual({ ok: false, reason: 'disconnected' })
    expect(replacement.send.mock.calls.some(([data]) => Array.from(data as Uint8Array).join() === '48,13')).toBe(false)
  })

  it('does not press Enter when the paste itself failed', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    getContext().registerPasteHandler(() => ({ ok: false, reason: 'unsafeMultiline' }))

    await expect(getContext().submitText('a\nb', { submit: true })).resolves.toEqual({ ok: false, reason: 'unsafeMultiline' })
    expect(ws.send.mock.calls.some(([data]) => Array.from(data as Uint8Array).join() === '48,13')).toBe(false)
  })

  it.each(['unchanged', 'switching', 'reconnected', 'unmounted', 'initially disconnected', 'tmux switch', 'tmux switch in progress'])(
    'delivers an uploaded path to its original connection or keeps it for manual insertion (%s)', async state => {
      window.history.replaceState({}, '', state.startsWith('tmux') ? '/' : '/#mux=herdr&pane=w4%3Ap1')
      vi.stubGlobal('WebSocket', MockWebSocket)
      const path = '/tmp/uploaded-file'
      let finish!: (response: Response) => void
      const request = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(resolve => { finish = resolve }))
      const retain = vi.fn()
      const view = render(<TerminalProvider onUnsentUpload={retain}><ContextCapture /></TerminalProvider>)
      const socket = MockWebSocket.instances[0]
      if (state !== 'initially disconnected') act(() => socket.open())
      let finishSwitch!: () => void
      const switching = state === 'tmux switch in progress'
        ? withTargetChange(() => new Promise<void>(resolve => { finishSwitch = resolve })) : undefined
      const upload = getContext().uploadFile(new File(['hello'], 'small.txt'))
      if (switching) {
        finishSwitch()
        await switching
      }
      if (state === 'tmux switch') await withTargetChange(async () => undefined)
      if (state === 'switching') act(() => getContext().switchTerminal('herdr', 'w4:p2'))
      if (state === 'reconnected') {
        act(() => getContext().reconnect())
        act(() => MockWebSocket.instances[MockWebSocket.instances.length - 1].open())
      }
      if (state === 'unmounted') view.unmount()
      if (state === 'initially disconnected') act(() => socket.open())
      finish(new Response(JSON.stringify({ path })))
      await upload
      expect(request).toHaveBeenCalledTimes(1)
      const inputs = MockWebSocket.instances.flatMap(ws => ws.send.mock.calls.map(([bytes]) => new TextDecoder().decode(bytes)))
      expect(inputs.includes('0' + path)).toBe(state === 'unchanged')
      expect(retain.mock.calls).toEqual(state === 'unchanged' ? [] : [[path]])
    },
  )

  it('does not weaken the multiline safety gate outside Herdr', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const pasteHandler = vi.fn((): InputSendResult => ({
      ok: false,
      reason: 'unsafeMultiline',
    }))
    getContext().registerPasteHandler(pasteHandler)

    await expect(getContext().submitText('first\nsecond')).resolves.toEqual({
      ok: false,
      reason: 'unsafeMultiline',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not gate a visible herdr page on unreliable document focus', () => {
    vi.mocked(document.hasFocus).mockReturnValue(false)
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)

    render(<TerminalProvider><ContextCapture /></TerminalProvider>)

    expect(MockWebSocket.instances).toHaveLength(1)
    expect(MockWebSocket.instances[0].url).toMatch(/\/ws\?mux=herdr&pane=w4%3Ap1$/)
  })

  it('coalesces rapid pane selections and connects only the latest target without reloading', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const initialSocket = MockWebSocket.instances[0]

    act(() => {
      for (let index = 1; index <= 100; index++) {
        getContext().switchTerminal('herdr', `w9:p${index}`)
      }
    })
    expect(MockWebSocket.instances).toHaveLength(1)

    act(() => { vi.advanceTimersByTime(70) })

    expect(initialSocket.close).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(MockWebSocket.instances[1].url).toMatch(/\/ws\?mux=herdr&pane=w9%3Ap100$/)
    expect(getContext().mux).toBe('herdr')
    expect(getContext().paneId).toBe('w9:p100')
    expect(window.location.search).toBe('?mux=herdr&pane=w9%3Ap100')
  })

  it('writes shareable fragment links when selecting a pane from the HTTP home page', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.stubGlobal('isSecureContext', false)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)

    act(() => getContext().switchTerminal('herdr', 'w9:p2'))
    act(() => vi.advanceTimersByTime(70))
    expect(window.location.search).toBe('')
    expect(window.location.hash).toBe('#mux=herdr&pane=w9%3Ap2')
    expect(MockWebSocket.instances[1].url).toMatch(/\/ws\?mux=herdr&pane=w9%3Ap2$/)
  })

  it('keeps a herdr controller on window blur while the page remains visible', () => {
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())

    act(() => window.dispatchEvent(new Event('blur')))
    expect(ws.close).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(getContext().connectionState).toBe('connected')
    expect(getContext().reconnectAttempt).toBe(0)
  })

  it('keeps a tmux connection alive on window blur', () => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())

    act(() => window.dispatchEvent(new Event('blur')))

    expect(ws.close).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(getContext().connectionState).toBe('connected')
  })

  it('cancels a pending herdr reconnect when the page becomes hidden', () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    visibility.mockReturnValue('visible')
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())

    act(() => ws.onclose?.({ reason: '' }))
    expect(getContext().reconnectAttempt).toBe(1)
    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    act(() => { vi.runAllTimers() })

    expect(MockWebSocket.instances).toHaveLength(1)
    expect(getContext().reconnectAttempt).toBe(0)
  })

  it('reacquires the current herdr pane exactly once when the page becomes visible', () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    visibility.mockReturnValue('visible')
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)

    act(() => {
      visibility.mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(MockWebSocket.instances).toHaveLength(1)

    act(() => {
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      document.dispatchEvent(new Event('visibilitychange'))
    })

    expect(MockWebSocket.instances).toHaveLength(2)
    expect(MockWebSocket.instances[1].url).toMatch(/\/ws\?mux=herdr&pane=w4%3Ap1$/)
  })

  it('defers pane changes while hidden and reacquires only the latest target', () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    visibility.mockReturnValue('visible')
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)

    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    act(() => {
      getContext().switchTerminal('herdr', 'w4:p2')
      getContext().switchTerminal('herdr', 'w4:p3')
      vi.advanceTimersByTime(70)
    })

    expect(MockWebSocket.instances).toHaveLength(1)
    expect(getContext().paneId).toBe('w4:p3')

    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))

    expect(MockWebSocket.instances).toHaveLength(2)
    expect(MockWebSocket.instances[1].url).toMatch(/\/ws\?mux=herdr&pane=w4%3Ap3$/)
  })

  it('sends one complete ttyd UTF-8 frame and reports its byte length', () => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    ws.send.mockClear()
    const text = 'START\n中文 😀\nEND'
    const payload = new TextEncoder().encode(text)

    expect(getContext().sendInput(text)).toEqual({ ok: true, byteLength: payload.byteLength })
    expect(ws.send).toHaveBeenCalledOnce()
    const frame = ws.send.mock.calls[0][0]
    const bytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength)
    expect(bytes[0]).toBe(0x30)
    expect(Array.from(bytes.slice(1))).toEqual(Array.from(payload))
  })

  it('reports a synchronous WebSocket send error', () => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    ws.send.mockImplementationOnce(() => { throw new Error('socket failed') })

    expect(getContext().sendInput('keep me')).toEqual({ ok: false, reason: 'sendFailed' })
  })

  it('sends the CSI-u Shift+Enter sequence', () => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    ws.send.mockClear()

    getContext().sendKey('SHIFT_ENTER')

    expect(ws.send).toHaveBeenCalledOnce()
    const frame = ws.send.mock.calls[0][0]
    const bytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength)
    expect(new TextDecoder().decode(bytes)).toBe(`0\x1b[13;2u`)
  })

  it('sends combo keys as ttyd input without changing existing shortcuts or pasted text', () => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    ws.send.mockClear()
    const capture: PasteResultCapture = { current: null }
    const unregister = getContext().registerKeyHandler(createTerminalKeyHandler({
      modes: { applicationCursorKeysMode: false },
      input: data => capture.current?.(getContext().sendInput(data)),
    }, capture))
    expect(getContext().sendKeystroke({ key: 'ArrowLeft', modifiers: { shift: true, ctrl: false, alt: false } })).toEqual({ ok: true, byteLength: 6 })
    getContext().sendKey('ARROW_LEFT')
    getContext().sendKey('CTRL_C')
    getContext().sendInput('中文 plain text')
    const frames = ws.send.mock.calls.map(([frame]) => new TextDecoder().decode(frame))
    expect(frames).toEqual(['0\x1b[1;2D', '0\x1b[D', '0\x03', '0中文 plain text'])
    unregister()
    expect(getContext().sendKeystroke({ key: 'Enter', modifiers: { shift: false, ctrl: false, alt: false } })).toEqual({ ok: false, reason: 'terminalUnavailable' })
  })

  it('blocks keystrokes while switching targets and does not replay them', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    act(() => MockWebSocket.instances[0].open())
    const handler = vi.fn(() => ({ ok: true as const, byteLength: 1 }))
    getContext().registerKeyHandler(handler)
    act(() => getContext().switchTerminal('herdr', 'w1:p1'))
    expect(getContext().sendKeystroke({ key: 'Enter', modifiers: { shift: false, ctrl: false, alt: false } })).toEqual({ ok: false, reason: 'disconnected' })
    expect(handler).not.toHaveBeenCalled()
  })
  it('backs off through twelve unstable opens and clears attempts only after ten stable seconds', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    for (let attempt = 1; attempt <= 12; attempt++) {
      const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]
      act(() => ws.open())
      act(() => ws.onclose?.({ reason: '' }))
      expect(getContext().reconnectAttempt).toBe(attempt)
      const count = MockWebSocket.instances.length
      const delay = [500, 1000, 2000, 3000, 5000][Math.min(attempt - 1, 4)]
      act(() => { vi.advanceTimersByTime(delay - 1) })
      expect(MockWebSocket.instances).toHaveLength(count)
      act(() => { vi.advanceTimersByTime(1) })
      expect(MockWebSocket.instances).toHaveLength(count + 1)
    }
    act(() => MockWebSocket.instances[MockWebSocket.instances.length - 1].open())
    act(() => { vi.advanceTimersByTime(9999) })
    expect(getContext().reconnectAttempt).toBe(12)
    act(() => { vi.advanceTimersByTime(1) })
    expect(getContext().reconnectAttempt).toBe(0)
  })


  it('schedules one reconnect in StrictMode', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<StrictMode><TerminalProvider><ContextCapture /></TerminalProvider></StrictMode>)
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]
    const count = MockWebSocket.instances.length
    act(() => ws.open())
    act(() => ws.onclose?.({ reason: '' }))
    act(() => { vi.advanceTimersByTime(500) })
    expect(MockWebSocket.instances).toHaveLength(count + 1)
    expect(getContext().reconnectAttempt).toBe(1)
  })


  it('advertises features without changing auth and size fields', () => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    expect(JSON.parse(new TextDecoder().decode(ws.send.mock.calls[0][0]))).toEqual({
      AuthToken: '', columns: 80, rows: 24, features: ['heartbeat', 'deflate', 'rtt'],
    })
  })

  it.each(['tty', 'resume'])('handles %s selection and a resize while the warm socket is opening', selected => {
    vi.stubGlobal('WebSocket', MockWebSocket)
    window.history.replaceState({}, '', '/?mux=herdr&pane=t1')
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    const token = 'a'.repeat(32)
    act(() => {
      ws.open()
      getContext().resize(52, 46)
      ws.onmessage?.({ data: new TextEncoder().encode(`4{"type":"hello","features":["attach-cache"],"resume":"${token}"}`).buffer })
      const frame = new Uint8Array(2 + 20 + 2048)
      frame.set([55, 254])
      ws.onmessage?.({ data: frame.buffer })
      getContext().reconnect()
    })
    const warm = MockWebSocket.instances[1]
    expect(warm.protocols).toEqual([`tty.herdr.resume.${token}.1`, 'tty'])
    expect(warm.url).toMatch(/pane=t1&size=52x46$/)
    expect(warm.url).not.toContain(token)
    warm.protocol = selected === 'tty' ? 'tty' : `tty.herdr.resume.${token}.1`
    act(() => { getContext().resize(54, 48); warm.open() })
    expect(warm.send).toHaveBeenCalledTimes(1)
    const sent = new TextDecoder().decode(warm.send.mock.calls[0][0])
    if (selected === 'tty') {
      const init = JSON.parse(sent)
      expect(init.blocks).toEqual(['0'.repeat(40)])
      expect([init.columns, init.rows]).toEqual([54, 48])
    } else {
      expect(sent).toBe('1{"columns":54,"rows":48}')
    }
  })

  it('measures the link round trip with one ping in flight at a time', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    const sent = () => ws.send.mock.calls.map(([data]) => new TextDecoder().decode(data))
    act(() => ws.open())
    act(() => ws.onmessage?.({ data: new TextEncoder().encode('4{"type":"hello","features":["deflate","rtt"]}').buffer }))
    expect(sent().filter(text => text.includes('"ping"'))).toEqual(['4{"type":"ping","id":1}'])
    act(() => { vi.advanceTimersByTime(5000) })
    expect(sent().filter(text => text.includes('"ping"'))).toHaveLength(1)
    expect(getNetworkQuality()).toEqual({ rtt: 5000, degraded: true })
    act(() => { vi.advanceTimersByTime(1000) })
    act(() => ws.onmessage?.({ data: new TextEncoder().encode('4{"type":"pong","id":1}').buffer }))
    expect(getNetworkQuality().rtt).toBeGreaterThan(5000)
    act(() => { vi.advanceTimersByTime(4000) })
    expect(sent().filter(text => text.includes('"ping"'))).toEqual(['4{"type":"ping","id":1}', '4{"type":"ping","id":2}'])
  })

  it('does not probe a server that did not accept rtt', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    act(() => ws.onmessage?.({ data: new TextEncoder().encode('4{"type":"hello","features":["deflate"]}').buffer }))
    act(() => { vi.advanceTimersByTime(20000) })
    expect(ws.send.mock.calls.some(([data]) => new TextDecoder().decode(data).includes('"ping"'))).toBe(false)
  })

  it('gives a slow link more time to open and to stay silent', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    for (let i = 0; i < 10; i++) recordRttSample(6000)
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const first = MockWebSocket.instances[0]
    act(() => { vi.advanceTimersByTime(10000) })
    expect(first.close).not.toHaveBeenCalled()
    act(() => first.open())
    act(() => first.onmessage?.({ data: new TextEncoder().encode('4{"type":"hello","features":["heartbeat"]}').buffer }))
    act(() => { vi.advanceTimersByTime(20000) })
    expect(first.close).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(30000) })
    expect(first.close).toHaveBeenCalledOnce()
  })

  it('detects heartbeat silence without waiting for close and extends the deadline for any message', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    act(() => ws.onmessage?.({ data: new TextEncoder().encode('4{"type":"hello","features":["heartbeat"]}').buffer }))
    act(() => { vi.advanceTimersByTime(14000) })
    act(() => ws.onmessage?.({ data: new TextEncoder().encode('0still alive').buffer }))
    act(() => { vi.advanceTimersByTime(14000) })
    expect(ws.close).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1000) })
    expect(ws.close).toHaveBeenCalledOnce()
    expect(getContext().connectionState).toBe('disconnected')
    act(() => { vi.advanceTimersByTime(500) })
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it.each(['/', '/?mux=herdr&pane=w4%3Ap1'])('does not time out an unnegotiated open connection: %s', path => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    window.history.replaceState({}, '', path)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    act(() => { vi.advanceTimersByTime(60000) })
    expect(ws.close).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('uses ten, fifteen, then twenty second connection timeouts and retries immediately', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    for (const [index, timeout] of [10000, 15000, 20000, 20000].entries()) {
      const ws = MockWebSocket.instances[index]
      act(() => { vi.advanceTimersByTime(timeout - 1) })
      expect(ws.close).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(ws.close).toHaveBeenCalledOnce()
      act(() => { vi.advanceTimersByTime(1) })
      expect(MockWebSocket.instances).toHaveLength(index + 2)
    }
  })

  it('subtracts time already spent connecting from the next backoff', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => { vi.advanceTimersByTime(200) })
    act(() => ws.onclose?.({ reason: 'handshake failed' }))
    act(() => { vi.advanceTimersByTime(299) })
    expect(MockWebSocket.instances).toHaveLength(1)
    act(() => { vi.advanceTimersByTime(1) })
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(getContext().reconnectAttempt).toBe(1)
  })

  it('retries immediately when a never-opened attempt has already exceeded its backoff', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => { vi.advanceTimersByTime(2000) })
    act(() => ws.onclose?.({ reason: 'handshake failed' }))
    act(() => { vi.advanceTimersByTime(1) })
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('waits the full backoff after open even when the handshake was slow', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => { vi.advanceTimersByTime(2000) })
    act(() => ws.open())
    act(() => ws.onclose?.({ reason: '' }))
    act(() => { vi.advanceTimersByTime(499) })
    expect(MockWebSocket.instances).toHaveLength(1)
    act(() => { vi.advanceTimersByTime(1) })
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('reconnects immediately on online and cancels the old retry timer', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    act(() => MockWebSocket.instances[0].open())
    act(() => window.dispatchEvent(new Event('online')))
    expect(MockWebSocket.instances).toHaveLength(1)
    act(() => MockWebSocket.instances[0].onclose?.({ reason: '' }))
    act(() => window.dispatchEvent(new Event('online')))
    expect(MockWebSocket.instances).toHaveLength(2)
    act(() => { vi.advanceTimersByTime(500) })
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('pauses tmux retries while hidden and reconnects once on visibility', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    act(() => MockWebSocket.instances[0].open())
    visibility.mockReturnValue('hidden')
    act(() => MockWebSocket.instances[0].onclose?.({ reason: '' }))
    act(() => { vi.advanceTimersByTime(60000) })
    expect(MockWebSocket.instances).toHaveLength(1)
    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('does not resume a hidden herdr pane on online', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    window.history.replaceState({}, '', '/?mux=herdr&pane=w4%3Ap1')
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    act(() => MockWebSocket.instances[0].open())
    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    act(() => window.dispatchEvent(new Event('online')))
    act(() => { vi.advanceTimersByTime(60000) })
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('switches to a live Herdr pane when the requested pane no longer exists', async () => {
    sessionStorage.setItem('core.lastSpace', 'w1')
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    window.history.replaceState({}, '', '/?mux=herdr&pane=w1%3Ap18')
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => Promise.resolve(new Response(
      String(input) === '/api/herdr/list'
        ? JSON.stringify({ panes: [{ pane_id: 'w2:p1', workspace_id: 'w2' }, { pane_id: 'w1:p3', workspace_id: 'w1' }] })
        : '{}',
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )))
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)

    act(() => MockWebSocket.instances[0].onclose?.({ reason: 'terminal session control failed: terminal target w1:p18 not found' }))

    await vi.waitFor(() => expect(getContext().paneId).toBe('w1:p3'))
    expect(MockWebSocket.instances[MockWebSocket.instances.length - 1].url).toMatch(/\/ws\?mux=herdr&pane=w1%3Ap3$/)
    expect(window.location.search).toBe('?mux=herdr&pane=w1%3Ap3')
  })

  it('stops retrying a finished pane with no fallback, and can connect to a new selection', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"panes":[]}'))
    window.history.replaceState({}, '', '/?mux=herdr&pane=t3c')
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    await act(async () => MockWebSocket.instances[0].onclose?.({ reason: '', code: 4404 }))
    act(() => {
      window.dispatchEvent(new Event('online'))
      document.dispatchEvent(new Event('visibilitychange'))
      vi.advanceTimersByTime(60000)
    })
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(getContext().disconnectReason).toBe('Herdr terminal is no longer available')
    act(() => { getContext().switchTerminal('herdr', 't4'); vi.advanceTimersByTime(100) })
    expect(MockWebSocket.instances[1].url).toMatch(/pane=t4$/)
  })

  it('honors retry false even for a close reason other than takeover', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    act(() => ws.onmessage?.({ data: new TextEncoder().encode('4{"type":"closed","reason":"ended","retry":false}').buffer }))
    act(() => ws.onclose?.({ reason: '' }))
    act(() => { vi.advanceTimersByTime(60000) })
    expect(MockWebSocket.instances).toHaveLength(1)
  })


  it('delivers an idle echo immediately and flushes a burst in order before disconnect', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    const result: string[] = []
    getContext().subscribeOutput(chunk => result.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)))
    const output = (s: string) => act(() => ws.onmessage?.({ data: new TextEncoder().encode('0' + s).buffer }))
    output('A')
    expect(result).toEqual(['A'])
    output('B')
    output('C')
    expect(result).toEqual(['A'])
    act(() => vi.advanceTimersToNextFrame())
    expect(result.join('')).toBe('ABC')
    output('D')
    act(() => ws.onclose?.({ reason: '' }))
    expect(result.join('')).toBe('ABCD')
    act(() => vi.advanceTimersToNextFrame())
    expect(result.join('')).toBe('ABCD')
  })

  it('decodes compressed output, preserves raw notices and detects the compressed tty marker', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    const received: string[] = []
    getContext().subscribeOutput(chunk => received.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)))
    act(() => ws.open())
    act(() => ws.onmessage?.({ data: new TextEncoder().encode('4{"type":"hello","features":["deflate"]}').buffer }))
    for (const [index, frame] of flateFrames.entries()) {
      const payload = Uint8Array.from(atob(frame), char => char.charCodeAt(0))
      const data = new Uint8Array(payload.length + 1)
      data[0] = 0x35
      data.set(payload, 1)
      act(() => ws.onmessage?.({ data: data.buffer }))
      if (index === 0) act(() => ws.onmessage?.({ data: new TextEncoder().encode('0NOTICE').buffer }))
    }
    act(() => { vi.advanceTimersByTime(20) })
    expect(received.join('')).toBe('hello\nNOTICE中文 😀\n\x1b]7337;/dev/pts/42\x1b\\')
    expect(getContext().clientTty).toBe('/dev/pts/42')
  })

  it('reconnects when the negotiated deflate stream is corrupt', () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(<TerminalProvider><ContextCapture /></TerminalProvider>)
    const ws = MockWebSocket.instances[0]
    act(() => ws.open())
    act(() => ws.onmessage?.({ data: new TextEncoder().encode('4{"type":"hello","features":["deflate"]}').buffer }))
    act(() => ws.onmessage?.({ data: new Uint8Array([0x35, 0x07]).buffer }))
    expect(ws.close).toHaveBeenCalledOnce()
    act(() => { vi.advanceTimersByTime(500) })
    expect(MockWebSocket.instances).toHaveLength(2)
  })






})
