import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ConnectionOverlay } from '../ConnectionOverlay'

const state = vi.hoisted(() => ({
  connectionState: 'reconnecting', reconnect: vi.fn(), reconnectAttempt: 3,
  disconnectReason: null as string | null, mux: 'herdr',
}))
vi.mock('../../contexts/TerminalContext', () => ({ useTerminal: () => state }))

describe('ConnectionOverlay', () => {
  it('shows the attempt without a fixed retry limit or terminal failure branch', () => {
    const { rerender } = render(<ConnectionOverlay onOpenSessions={vi.fn()} />)
    expect(screen.getByText('Attempt 3')).toBeInTheDocument()
    expect(screen.queryByText(/of 10/)).not.toBeInTheDocument()
    state.connectionState = 'disconnected'
    state.reconnectAttempt = 12
    rerender(<ConnectionOverlay onOpenSessions={vi.fn()} />)
    expect(screen.getByText('Disconnected')).toBeInTheDocument()
    expect(screen.queryByText('Connection Failed')).not.toBeInTheDocument()
  })
  it('offers the terminal picker for a finished pane and leaves its Enter key alone', () => {
    state.connectionState = 'disconnected'
    state.disconnectReason = 'Herdr terminal is no longer available'
    const open = vi.fn()
    render(<ConnectionOverlay onOpenSessions={open} />)
    const choose = screen.getByRole('button', { name: '选择其他终端' })
    fireEvent.keyDown(choose, { key: 'Enter' })
    fireEvent.click(choose)
    expect(open).toHaveBeenCalledOnce()
    expect(state.reconnect).not.toHaveBeenCalled()
    expect(screen.queryByText(/Reconnect/)).toBeNull()
  })

})
