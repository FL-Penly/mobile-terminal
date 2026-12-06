import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { GitPanel } from '../GitPanel'

const terminal = vi.hoisted(() => ({ mux: 'tmux', paneId: null as string | null, clientTty: null }))
vi.mock('../../contexts/TerminalContext', () => ({ useTerminal: () => terminal }))

afterEach(() => {
  cleanup()
  terminal.mux = 'tmux'
  terminal.paneId = null
  vi.unstubAllGlobals()
})

it('reviews each path in first-seen order and prefers its staged version', async () => {
  const row = (file: string) => ({ file, status: 'M' })
  let review: unknown
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const route = url.split('?')[0]
    if (route === '/api/git/status') return Response.json({
      branch: 'main', hunkEncoding: 'gzip',
      unstaged: ['c', 'both', 'a'].map(row), staged: ['b', 'both'].map(row),
    })
    if (route === '/api/git/log') return Response.json([])
    if (route === '/api/git/batch-file-diff' && typeof init.body === 'string') {
      review = JSON.parse(init.body)
      return Response.json({})
    }
    throw new Error('Unexpected request ' + url)
  }))
  render(<GitPanel isOpen onClose={() => {}} />)
  const button = await screen.findByRole('button', { name: 'Review All' })
  await act(async () => { fireEvent.click(button) })
  expect(review).toEqual({ files: [
    { file: 'c', staged: false }, { file: 'both', staged: true },
    { file: 'a', staged: false }, { file: 'b', staged: true },
  ], view: 'patch' })
})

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

it('keeps unchanged file rows mounted and sends actions to the current pane and index', async () => {
  terminal.mux = 'herdr'
  terminal.paneId = 'first'
  const requests: { url: URL; body: unknown }[] = []
  const shared = { file: 'src/both.ts', status: 'M' }
  let addedEarlierFile = false
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url, 'http://localhost')
    requests.push({ url: parsed, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null })
    if (parsed.pathname === '/api/git/status') {
      const added = addedEarlierFile ? [{ file: 'a.ts', status: 'A' }] : []
      return Response.json({ branch: 'main', staged: [...added, shared], unstaged: [shared] })
    }
    if (parsed.pathname === '/api/git/log') return Response.json([])
    if (parsed.pathname === '/api/git/file-diff') return Response.json({ ...shared, filename: shared.file, hunks: [] })
    if (parsed.pathname === '/api/git/stage') return Response.json({ success: true })
    throw new Error('Unexpected request ' + parsed.pathname)
  }))

  const view = render(<GitPanel isOpen onClose={() => {}} />)
  const [staged, unstaged] = await screen.findAllByText('both.ts')
  await act(async () => { fireEvent.click(staged) })
  addedEarlierFile = true
  await act(async () => { fireEvent.click(screen.getByTitle('Refresh')) })
  expect(screen.getByText('a.ts')).toBeInTheDocument()
  const nextRows = screen.getAllByText('both.ts')
  expect(nextRows[0]).toBe(staged)
  expect(nextRows[1]).toBe(unstaged)

  terminal.paneId = 'second'
  await act(async () => { view.rerender(<GitPanel isOpen onClose={() => {}} />) })
  await act(async () => { fireEvent.click(screen.getAllByText('both.ts')[1]) })
  const diffs = requests.filter(r => r.url.pathname === '/api/git/file-diff')
  expect(diffs.map(({ url }) => [url.searchParams.get('pane'), url.searchParams.get('staged'), url.searchParams.get('file')]))
    .toEqual([['first', 'true', shared.file], ['second', 'false', shared.file]])
  await act(async () => { fireEvent.click(screen.getByTitle('Stage Changes')) })
  const stage = requests.find(r => r.url.pathname === '/api/git/stage')
  expect(stage?.url.searchParams.get('pane')).toBe('second')
  expect(stage?.body).toEqual({ files: [shared.file] })
  expect(requests.filter(r => r.url.pathname === '/api/git/file-diff')).toHaveLength(2)
})

it('rejects a late refresh after switching panes and revalidates only the new pane', async () => {
  terminal.mux = 'herdr'
  terminal.paneId = 'A'
  const late: (() => void)[] = []
  let hold = false
  const status = (file: string) => ({ branch: 'main', staged: [], unstaged: [{ file, status: 'M' }] })
  const calls: [string, string, string | null][] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url, 'http://localhost')
    const pane = parsed.searchParams.get('pane')!
    const tag = new Headers(init.headers).get('If-None-Match')
    const route = parsed.pathname.endsWith('/log') ? 'log' : 'status'
    calls.push([pane, route, tag])
    if (hold && pane === 'A') await new Promise<void>(resolve => late.push(resolve))
    if (tag && pane === 'B') return new Response(null, { status: 304 })
    const body = route === 'log' ? [] : status(pane + '.txt')
    return Response.json(body, { headers: { etag: '"' + pane + '-' + route + '"' } })
  }))

  const view = render(<GitPanel isOpen onClose={() => {}} />)
  await screen.findByText('A.txt')
  fireEvent.change(screen.getByPlaceholderText(/^Message/), { target: { value: 'draft' } })
  hold = true
  fireEvent.click(screen.getByTitle('Refresh'))
  expect(late).toHaveLength(2)
  terminal.paneId = 'B'
  view.rerender(<GitPanel isOpen onClose={() => {}} />)
  const row = await screen.findByText('B.txt')
  expect(screen.getByDisplayValue('draft')).toBeInTheDocument()
  await act(async () => { late.forEach(finish => finish()) })
  await act(async () => { fireEvent.click(screen.getByTitle('Refresh')) })
  expect(screen.queryByText('A.txt')).toBeNull()
  expect(screen.getByText('B.txt')).toBe(row)
  expect(calls.filter(([p]) => p === 'B')).toEqual([
    ['B', 'status', null], ['B', 'log', null],
    ['B', 'status', '"B-status"'], ['B', 'log', '"B-log"'],
  ])
})
