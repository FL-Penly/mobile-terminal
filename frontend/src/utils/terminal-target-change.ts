// A tmux client can switch panes without replacing the terminal WebSocket.
// Keep asynchronous callbacks bound to the UI selection that started them.
let revision = 0
let pending = 0

export const currentTargetRevision = (): number | null => pending === 0 ? revision : null

export async function withTargetChange<T>(change: () => Promise<T>): Promise<T> {
  revision++
  pending++
  try {
    return await change()
  } finally {
    pending--
  }
}
