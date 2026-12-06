import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { GitPanel } from '../GitPanel'

vi.mock('../../contexts/TerminalContext', () => ({
  useTerminal: () => ({ mux: 'tmux', paneId: null, clientTty: null }),
}))

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('keeps the selected diff text when a hunk action refreshes the table', async () => {
  const literal = '<note>&amp; " 🧪\t中文 e\u0301 \u202Eabc\u202C\rtext'
  const original = [`-${literal}`, '+', ' trailing space ']
  let lines = original
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const route = url.split('?')[0]
    if (route === '/api/git/status') return Response.json({ branch: 'main', staged: [], unstaged: [{ file: 'a.txt', status: 'M' }] })
    if (route === '/api/git/log') return Response.json([])
    if (route === '/api/git/stage-hunk') return new Response(null, { status: 409 })
    if (route === '/api/git/file-diff') return Response.json({
      filename: 'a.txt', status: 'M', hunks: [{ header: '@@', lines: { old: 2, new: 3, text: lines.join('\n') } }],
    })
    throw new Error('Unexpected request ' + url)
  }))
  await act(async () => { render(<GitPanel isOpen onClose={() => {}} />) })
  await act(async () => { fireEvent.click(screen.getByText('a.txt')) })
  const table = screen.getByRole<HTMLTableElement>('table')
  const cells = (row: number) => Array.from(table.rows[row].cells, cell => cell.textContent)
  expect(cells(1)).toEqual(['2', '', '-', literal])
  expect(cells(2)).toEqual(['', '3', '+', ''])
  expect(cells(3)).toEqual(['3', '4', ' ', 'trailing space '])
  expect(table.querySelector('note')).toBeNull()

  const node = table.rows[1].cells[3].firstChild!
  const selection = window.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(node)
  selection.removeAllRanges()
  selection.addRange(range)
  const refresh = async () => {
    await act(async () => { fireEvent.click(within(table).getByRole('button', { name: 'Stage' })) })
    expect(selection.anchorNode).toBe(node)
    expect(selection.toString()).toBe(literal)
  }
  await refresh()
  lines = [original[0], '-changed', '+appended', '+another']
  await refresh()
  expect(cells(2)).toEqual(['3', '', '-', 'changed'])
  expect(cells(4)).toEqual(['', '4', '+', 'another'])
  lines = [original[0]]
  await refresh()
  expect(table.rows).toHaveLength(2)
})
