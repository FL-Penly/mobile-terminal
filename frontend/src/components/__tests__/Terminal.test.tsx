import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Terminal } from '../Terminal'

const state = vi.hoisted(() => ({
  csi: new Map<string, (params: number[]) => boolean>(),
  sendInput: vi.fn((text: string) => ({ ok: true, byteLength: text.length })),
  scrollLines: vi.fn<(count: number) => void>(),
  resize: vi.fn<(cols: number, rows: number) => void>(),
  buffer: 'normal',
  modes: { tuiActive: true, herdrScrollback: false, lensChat: false },
}))
const disposable = () => ({ dispose: () => undefined })
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    unicode = { activeVersion: '' }
    buffer = { active: { get type() { return state.buffer } }, onBufferChange: disposable }
    options = { fontSize: 12 }
    scrollLines = state.scrollLines
    parser = {
      registerOscHandler: disposable,
      registerCsiHandler: (id: { prefix: string; final: string }, handler: (params: number[]) => boolean) => {
        state.csi.set(id.prefix + id.final, handler)
        return disposable()
      },
    }
    textarea = document.createElement('textarea')
    open(container: HTMLElement) {
      this.textarea.className = 'xterm-helper-textarea'
      // xterm clears its helper textarea on blur; this is the IME regression risk.
      this.textarea.addEventListener('blur', () => { this.textarea.value = '' })
      const screen = document.createElement('div')
      screen.className = 'xterm-screen'
      container.append(screen, this.textarea)
    }
    loadAddon() {}
    onSelectionChange() { return disposable() }
    getSelection() { return '' }
    onData() { return disposable() }
    onWriteParsed() { return disposable() }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.textarea.addEventListener('keydown', handler)
    }
    dispose() {}
  },
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class { onContextLoss() {} } }))
vi.mock('@xterm/addon-clipboard', () => ({ ClipboardAddon: class {} }))
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class {} }))
vi.mock('xterm-zerolag-input', () => ({ ZerolagInputAddon: class { clear() {} } }))
const noop = () => undefined
const register = () => noop
const terminal = {
  subscribeOutput: register, sendInput: state.sendInput, registerPasteHandler: register,
  registerKeyHandler: register, sendControl: noop, resize: state.resize, setClientTty: noop,
  mux: 'herdr', paneId: 'p1',
}
vi.mock('../../contexts/TerminalContext', () => ({ useTerminal: () => terminal }))
vi.mock('../../contexts/ServerEventsContext', () => ({ useTerminalModes: () => state.modes }))

const tap = (container: HTMLElement) => {
  const touch = { clientX: 10, clientY: 10 }
  fireEvent.touchStart(container, { touches: [touch] })
  return fireEvent.touchEnd(container, { touches: [], changedTouches: [touch] })
}

describe('mobile terminal keyboard focus', () => {
  beforeEach(() => {
    localStorage.clear()
    state.csi.clear()
    vi.useFakeTimers()
  })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('consumes the opening double tap and preserves the first composing character through full-frame output', () => {
    const view = render(<Terminal />)
    const textarea = view.container.querySelector('textarea')!
    const container = textarea.parentElement!
    expect(textarea).toHaveAttribute('inputmode', 'none')
    tap(container)
    expect(tap(container)).toBe(false) // canceled: no synthesized mouse click/double click
    expect(textarea).toHaveFocus()
    expect(textarea).not.toHaveAttribute('inputmode')
    fireEvent.compositionStart(textarea)
    textarea.value = '你'
    state.csi.get('?h')?.([1049])
    state.csi.get('?h')?.([47])
    expect(textarea).toHaveFocus()
    expect(textarea.value).toBe('你')
    fireEvent.compositionEnd(textarea, { data: '你' })
    // The next double tap still deliberately closes the keyboard.
    tap(container)
    expect(tap(container)).toBe(false)
    expect(textarea).toHaveAttribute('inputmode', 'none')
    expect(textarea).not.toHaveFocus()
  })
})

// The application must not delay clicks, force selection, or synthesize PTY mouse
// bytes. xterm's real protocol handler receives the original events unchanged.
describe('desktop mouse ownership', () => {
  afterEach(cleanup)
  it('leaves mouse and wheel events to xterm even in an active herdr TUI', () => {
    state.sendInput.mockClear()
    const view = render(<Terminal />)
    const screen = view.container.querySelector('.xterm-screen')!
    state.csi.get('?h')?.([1002, 1006])
    const received: Event[] = []
    for (const type of ['mousedown', 'mousemove', 'mouseup', 'wheel']) {
      screen.addEventListener(type, event => received.push(event))
    }
    const events = [
      new MouseEvent('mousedown', { bubbles: true, cancelable: true, buttons: 1 }),
      new MouseEvent('mousemove', { bubbles: true, cancelable: true, buttons: 1, clientX: 40 }),
      new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: 40 }),
      new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 }),
    ]
    for (const event of events) screen.dispatchEvent(event)
    expect(received).toEqual(events)
    expect(events.every(event => !event.defaultPrevented)).toBe(true)
    expect(state.sendInput).not.toHaveBeenCalled()
  })
})

describe('touch wheel input', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    localStorage.clear()
    state.csi.clear()
    state.buffer = 'normal'
    terminal.mux = 'herdr'
    state.modes.tuiActive = true
    state.modes.herdrScrollback = false
  })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  function mountScreen(height = 300) {
    const view = render(<Terminal />)
    const screen = view.container.querySelector<HTMLElement>('.xterm-screen')!
    const geometry = vi.spyOn(screen, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 800, height))
    vi.advanceTimersByTime(0)
    state.resize.mockClear()
    const start = (y: number) => fireEvent.touchStart(screen, { touches: [{ clientX: 40, clientY: y }] })
    const move = (y: number, x = 40) => fireEvent.touchMove(screen, { touches: [{ clientX: x, clientY: y }] })
    return { screen, geometry, start, move }
  }

  it('sends each move immediately with its current cell, before later keys or resizes', () => {
    const { screen, geometry, start, move } = mountScreen()
    state.csi.get('?h')!([1000, 1006])
    start(140)
    expect(move(115)).toBe(false)
    expect(state.sendInput.mock.calls).toEqual([['\x1b[<65;4;8M'.repeat(2)]])
    move(120) // reverse by 5px, cancelling the 5px left over from the first move
    expect(state.sendInput).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(screen.parentElement!.querySelector('textarea')!, { key: 'Enter', shiftKey: true })
    fireEvent.resize(window)
    vi.advanceTimersByTime(60)
    geometry.mockReturnValue(new DOMRect(10, 20, 400, 300))
    move(145)
    move(150)
    expect(state.sendInput.mock.calls).toEqual([
      ['\x1b[<65;4;8M'.repeat(2)], ['\x1b[13;2u'], ['\x1b[<64;7;11M'.repeat(2)], ['\x1b[<64;7;11M'],
    ])
    expect(geometry).toHaveBeenCalledTimes(4)
    expect(state.resize.mock.invocationCallOrder[0]).toBeGreaterThan(state.sendInput.mock.invocationCallOrder[1])
    expect(state.resize.mock.invocationCallOrder[0]).toBeLessThan(state.sendInput.mock.invocationCallOrder[2])
  })

  it('keeps the fractional subtraction remainder across a cell boundary', () => {
    const { start, move } = mountScreen(302)
    state.csi.get('?h')!([1002, 1006])
    const step = (302 / 24) * 0.8
    start(3 * step)
    move(0)
    expect(state.sendInput.mock.calls).toEqual([['\x1b[<65;4;1M'.repeat(2)]])
    move(-0.01)
    expect(state.sendInput).toHaveBeenLastCalledWith('\x1b[<65;4;1M')
  })

  it('uses X10 in a tracked tmux alternate screen, clamps cells and observes mouse mode changes', () => {
    terminal.mux = 'tmux'
    state.buffer = 'alternate'
    const { start, move } = mountScreen()
    state.csi.get('?h')!([1003])
    start(350)
    move(315, -25)
    expect(state.sendInput).toHaveBeenLastCalledWith('\x1b[Ma!8'.repeat(3))
    state.csi.get('?h')!([1006])
    move(340, 900)
    expect(state.sendInput).toHaveBeenLastCalledWith('\x1b[<64;80;24M'.repeat(2))
    state.csi.get('?l')!([1003, 1006])
    expect(move(150)).toBe(true)
    expect(state.sendInput).toHaveBeenCalledTimes(2)
  })

  it.each(['tuiActive', 'herdrScrollback'] as const)('scrolls Herdr locally one row at a time for %s without mouse reporting', mode => {
    state.modes.tuiActive = false
    state.modes[mode] = true
    const { start, move } = mountScreen()
    start(100)
    move(65)
    move(92)
    expect(state.scrollLines.mock.calls).toEqual([[1], [1], [1], [-1], [-1]])
    expect(state.sendInput).not.toHaveBeenCalled()
  })

  it.each(['herdr', 'tmux'])('leaves ordinary %s scrolling to xterm', mux => {
    terminal.mux = mux
    state.modes.tuiActive = false
    const { start, move, geometry } = mountScreen()
    start(140)
    expect(move(100)).toBe(true)
    expect(geometry).not.toHaveBeenCalled()
    expect(state.sendInput).not.toHaveBeenCalled()
    expect(state.scrollLines).not.toHaveBeenCalled()
  })

  it('discards a hidden or degenerate move without replaying its distance when the screen returns', () => {
    const { start, move, geometry } = mountScreen()
    state.csi.get('?h')!([1000, 1006])
    start(200)
    for (const [width, height, y] of [[0, 300, 180], [800, 0, 160], [800, 0.000001, 100]]) {
      geometry.mockReturnValue(new DOMRect(10, 20, width, height))
      move(y)
    }
    expect(state.sendInput).not.toHaveBeenCalled()
    geometry.mockReturnValue(new DOMRect(10, 20, 800, 300))
    move(78)
    expect(state.sendInput.mock.calls).toEqual([['\x1b[<65;4;5M'.repeat(2)]])
  })

  it('keeps a two-finger pinch in the zoom path and resumes wheel input on a new gesture', () => {
    const { screen, start, move, geometry } = mountScreen()
    state.csi.get('?h')!([1000, 1006])
    const touches = (x: number) => [{ clientX: 0, clientY: 90 }, { clientX: x, clientY: 90 }]
    fireEvent.touchStart(screen, { touches: touches(40) })
    expect(fireEvent.touchMove(screen, { touches: touches(60) })).toBe(false)
    fireEvent.touchEnd(screen, { touches: [], changedTouches: touches(60) })
    vi.advanceTimersByTime(500)
    expect(localStorage.getItem('terminal_font_size')).toBe('18')
    expect(geometry).not.toHaveBeenCalled()
    expect(state.sendInput).not.toHaveBeenCalled()
    start(100)
    move(88)
    expect(state.sendInput.mock.calls).toEqual([['\x1b[<65;4;6M']])
  })
})
