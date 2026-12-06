import React, { useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect } from 'react'
import { useTerminal } from '../contexts/TerminalContext'
import { useGitRead } from '../hooks/useGitRead'
import { gitTargetKey, withTerminalTarget } from '../utils/terminal-api'
import { sendJsonUpload } from '../utils/json-upload'
import { currentTargetRevision } from '../utils/terminal-target-change'
import { fetchGitDiff } from '../utils/git-diff'
import { requestSignal } from '../utils/network-quality'

interface StatusFile {
  file: string
  status: string
}

interface GitStatus {
  hunkEncoding?: string
  staged: StatusFile[]
  unstaged: StatusFile[]
  branch: string
}

interface DiffLine {
  type: 'add' | 'del' | 'ctx'
  old_num?: number
  new_num?: number
  content: string
}

interface DiffHunk {
  header: string
  lines: DiffLine[] | { old: number; new: number; text: string }
}

interface FileDiff {
  filename: string
  status: string
  additions: number
  deletions: number
  binary?: boolean
  hunks: DiffHunk[]
}

interface DiffResult {
  files: FileDiff[]
  summary: {
    totalFiles: number
    totalAdditions: number
    totalDeletions: number
  }
}

interface GitLogEntry {
  hash: string
  message: string
  author: string
  date: string
  context: string
}

interface GitPanelProps {
  isOpen: boolean
  onClose: () => void
}

const STATUS_BADGE: Record<string, { bg: string; text: string }> = {
  M: { bg: 'bg-[#e3b341]', text: 'text-[#e3b341]' },
  A: { bg: 'bg-accent-green', text: 'text-accent-green' },
  D: { bg: 'bg-accent-red', text: 'text-accent-red' },
  R: { bg: 'bg-[#58a6ff]', text: 'text-[#58a6ff]' },
  C: { bg: 'bg-[#58a6ff]', text: 'text-[#58a6ff]' },
  U: { bg: 'bg-accent-green', text: 'text-accent-green' },
}

const LINE_BG: Record<string, string> = {
  add: 'bg-[rgba(63,185,80,0.12)]',
  del: 'bg-[rgba(248,81,73,0.12)]',
  ctx: '',
}

const LINE_GUTTER: Record<string, string> = {
  add: 'text-accent-green',
  del: 'text-accent-red',
  ctx: 'text-[#484f58]',
}

const LINE_PREFIX: Record<string, string> = {
  add: '+',
  del: '-',
  ctx: ' ',
}

async function gitFetch<T>(url: string, options?: RequestInit): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: requestSignal(10000), ...options })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

async function gitPost(url: string, body: object): Promise<{ success?: boolean } | null> {
  return gitFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function startDiffRead(active: React.MutableRefObject<AbortController | null>): AbortSignal {
  active.current?.abort()
  active.current = new AbortController()
  return active.current.signal
}

function expandLines(lines: DiffHunk['lines']): DiffLine[] {
  if (Array.isArray(lines)) return lines
  let old = lines.old
  let next = lines.new
  return lines.text.split('\n').map(row => {
    const content = row.slice(1)
    if (row[0] === '+') return { type: 'add', new_num: next++, content }
    if (row[0] === '-') return { type: 'del', old_num: old++, content }
    return { type: 'ctx', old_num: old++, new_num: next++, content }
  })
}

function buildHunkPatch(filename: string, hunk: DiffHunk, status: string | undefined, reverse: boolean): string {
  const oldHeader = status === 'A' ? '--- /dev/null' : `--- a/${filename}`
  const newHeader = status === 'D' ? '+++ /dev/null' : `+++ b/${filename}`
  let header = hunk.header
  let body = Array.isArray(hunk.lines)
    ? hunk.lines.map(line => LINE_PREFIX[line.type] + line.content).join('\n')
    : hunk.lines.text
  if (reverse) {
    header = header.replace(/@@ -(\S+) \+(\S+) @@/, '@@ -$2 +$1 @@')
    body = body.replace(/(^|\n)([+-])/g, (_, boundary: string, prefix: string) =>
      boundary + (prefix === '+' ? '-' : '+'))
  }
  return [oldHeader, newHeader, header, body, ''].join('\n')
}

export const GitPanel: React.FC<GitPanelProps & { session?: string | null }> = ({ isOpen, onClose, session }) => {
  const { mux, paneId, clientTty } = useTerminal()
  const [draft, setDraft] = useState('')
  // The draft belongs to the open editor. Files, confirmations and in-flight
  // reads belong to the selected terminal and must retire together.
  const target = gitTargetKey(mux, paneId, clientTty, session)
  return <GitPanelContent key={target} isOpen={isOpen} onClose={onClose} commitMsg={draft} setCommitMsg={setDraft} />
}

const GitPanelContent: React.FC<GitPanelProps & { commitMsg: string; setCommitMsg: React.Dispatch<React.SetStateAction<string>> }> = ({
  isOpen, onClose, commitMsg, setCommitMsg,
}) => {
  const { mux, paneId, clientTty } = useTerminal()
  const gitUrl = useCallback(
    (url: string) => withTerminalTarget(url, mux, paneId, clientTty),
    [clientTty, mux, paneId],
  )
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [log, setLog] = useState<GitLogEntry[]>([])
  const [actionInProgress, setActionInProgress] = useState(false)
  const [expandedFile, setExpandedFile] = useState<string | null>(null)
  const [fileDiff, setFileDiff] = useState<FileDiff | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [stagedCollapsed, setStagedCollapsed] = useState(false)
  const [changesCollapsed, setChangesCollapsed] = useState(false)
  const [commitsCollapsed, setCommitsCollapsed] = useState(true)
  const [discardConfirm, setDiscardConfirm] = useState<StatusFile | null>(null)
  const [reviewMode, setReviewMode] = useState(false)
  const [reviewDiffs, setReviewDiffs] = useState<Map<string, FileDiff>>(new Map())
  const [reviewLoading, setReviewLoading] = useState(false)
  const [collapsedReviewFiles, setCollapsedReviewFiles] = useState<Set<string>>(new Set())
  const [selectedCommit, setSelectedCommit] = useState<GitLogEntry | null>(null)
  const [commitDiff, setCommitDiff] = useState<DiffResult | null>(null)
  const [commitDiffError, setCommitDiffError] = useState(false)
  const [hunkDiscardConfirm, setHunkDiscardConfirm] = useState<{ filename: string; hunk: DiffHunk } | null>(null)

  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const expansionRevision = useRef(0)
  const expandedRead = useRef<AbortController | null>(null)
  const reviewRead = useRef<AbortController | null>(null)
  useEffect(() => () => {
    expansionRevision.current += 1
    expandedRead.current?.abort()
    reviewRead.current?.abort()
  }, [isOpen, gitUrl])

  const fetchStatus = useGitRead<GitStatus>(gitUrl('/api/git/status'), isOpen, setStatus)
  const fetchLog = useGitRead<GitLogEntry[]>(gitUrl('/api/git/log?count=30'), isOpen, setLog)

  useEffect(() => {
    if (!isOpen) return
    fetchStatus()
    fetchLog()
  }, [isOpen, fetchStatus, fetchLog])

  useEffect(() => {
    if (!isOpen) {
      setCommitMsg('')
      setExpandedFile(null)
      setFileDiff(null)
      setDiscardConfirm(null)
      setReviewMode(false)
      setReviewDiffs(new Map())
      setCollapsedReviewFiles(new Set())
      setSelectedCommit(null)
      setCommitDiff(null)
      setCommitDiffError(false)
      setHunkDiscardConfirm(null)
    }
  }, [isOpen])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isOpen) return
      if (e.key === 'Escape') {
        if (hunkDiscardConfirm) {
          setHunkDiscardConfirm(null)
        } else if (discardConfirm) {
          setDiscardConfirm(null)
        } else if (reviewMode) {
          reviewRead.current?.abort()
          setReviewMode(false)
          setSelectedCommit(null)
          setCommitDiff(null)
          setCommitDiffError(false)
        } else if (expandedFile) {
          expandedRead.current?.abort()
          expansionRevision.current += 1
          setExpandedFile(null)
          setFileDiff(null)
        } else {
          onClose()
        }
        e.preventDefault()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose, expandedFile, discardConfirm, reviewMode, hunkDiscardConfirm])

  const toggleFileDiff = async (file: string, staged: boolean) => {
    const revision = ++expansionRevision.current
    const key = `${staged ? 's' : 'u'}:${file}`
    if (expandedFile === key) {
      expandedRead.current?.abort()
      setExpandedFile(null)
      setFileDiff(null)
      return
    }
    setExpandedFile(key)
    setDiffLoading(true)
    const signal = startDiffRead(expandedRead)
    const data = await fetchGitDiff<FileDiff>(
      gitUrl(`/api/git/file-diff?file=${encodeURIComponent(file)}&staged=${staged}&view=patch`), signal,
    )
    if (revision === expansionRevision.current) {
      setFileDiff(data)
      setDiffLoading(false)
    }
  }

  const withAction = async (fn: () => Promise<void>) => {
    if (actionInProgress) return
    setActionInProgress(true)
    await fn()
    await fetchStatus()
    setActionInProgress(false)
  }

  const handleStage = (files: string[]) => withAction(() => gitPost(gitUrl('/api/git/stage'), { files }).then(() => {}))
  const handleStageAll = () => withAction(() => gitPost(gitUrl('/api/git/stage'), { all: true }).then(() => {}))
  const handleUnstage = (files: string[]) => withAction(() => gitPost(gitUrl('/api/git/unstage'), { files }).then(() => {}))
  const handleUnstageAll = () => withAction(() => gitPost(gitUrl('/api/git/unstage'), { all: true }).then(() => {}))

  const executeDiscard = () => {
    if (!discardConfirm) return
    const file = discardConfirm.file
    setDiscardConfirm(null)
    withAction(() => gitPost(gitUrl('/api/git/discard'), { files: [file] }).then(() => {}))
  }

  const handleHunkAction = async (filename: string, hunk: DiffHunk, action: 'stage' | 'unstage' | 'discard', fileStatus?: string) => {
    if (actionInProgress) return
    const url = gitUrl(action === 'stage' ? '/api/git/stage-hunk'
      : action === 'unstage' ? '/api/git/stage-hunk'
      : '/api/git/discard-hunk')

    const body = { patch: buildHunkPatch(filename, hunk, fileStatus, action === 'unstage') }

    const revision = expansionRevision.current
    const reviewSignal = reviewRead.current?.signal
    setActionInProgress(true)
    try {
      await sendJsonUpload(url, JSON.stringify(body), 'POST', { 'Content-Type': 'application/json' },
        status?.hunkEncoding === 'gzip', 10000)
    } catch (error) {
      console.error('[GitPanel] Hunk upload failed:', error)
    }

    const refreshExpanded = async () => {
      if (!expandedFile || revision !== expansionRevision.current) return
      const file = expandedFile.substring(2)
      const staged = expandedFile[0] === 's'
      const signal = startDiffRead(expandedRead)
      const updated = await fetchGitDiff<FileDiff>(
        gitUrl(`/api/git/file-diff?file=${encodeURIComponent(file)}&staged=${staged}&view=patch`), signal,
      )
      if (revision === expansionRevision.current) setFileDiff(updated)
    }
    const refreshReview = async () => {
      const nextStatus = await fetchStatus()
      if (nextStatus && reviewMode && !selectedCommit && !reviewSignal?.aborted) await loadReviewDiffs(nextStatus)
    }
    await Promise.all([refreshExpanded(), refreshReview()])
    setActionInProgress(false)
  }

  const handleCommit = async () => {
    if (actionInProgress || !commitMsg.trim()) return
    const hasStaged = (status?.staged.length ?? 0) > 0
    const hasUnstaged = (status?.unstaged.length ?? 0) > 0
    if (!hasStaged && !hasUnstaged) return

    const revision = currentTargetRevision()
    if (revision === null) return
    setActionInProgress(true)
    if (!hasStaged && hasUnstaged) {
      const staged = await gitPost(gitUrl('/api/git/stage'), { all: true })
      if (!staged?.success || !mounted.current || revision !== currentTargetRevision()) {
        setActionInProgress(false)
        return
      }
    }
    const result = await gitPost(gitUrl('/api/git/commit'), { message: commitMsg.trim() })
    if (result?.success && mounted.current && revision === currentTargetRevision()) {
      setCommitMsg(draft => draft === commitMsg ? '' : draft)
      await Promise.all([fetchStatus(), fetchLog()])
    }
    setActionInProgress(false)
  }

  const loadReviewDiffs = useCallback(async (snapshot: GitStatus | null) => {
    if (!snapshot) return
    setReviewLoading(true)
    const allFiles = [...snapshot.unstaged, ...snapshot.staged]
    const staged = new Set(snapshot.staged.map(entry => entry.file))
    const uniqueFiles = [...new Map(allFiles.map(f => [f.file, f])).values()]
    const batchEntries = uniqueFiles.map(f => ({
      file: f.file,
      staged: staged.has(f.file),
    }))

    const signal = startDiffRead(reviewRead)
    const result = await fetchGitDiff<Record<string, FileDiff>>(gitUrl('/api/git/batch-file-diff'), signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: batchEntries, view: 'patch' }),
    })

    if (signal.aborted) return
    const diffs = new Map<string, FileDiff>()
    if (result) {
      for (const [file, diff] of Object.entries(result)) {
        diffs.set(file, diff)
      }
    }
    setReviewDiffs(diffs)
    setReviewLoading(false)
  }, [gitUrl])

  const enterReviewMode = async () => {
    setSelectedCommit(null)
    setCommitDiff(null)
    setCommitDiffError(false)
    setCollapsedReviewFiles(new Set(allFiles.map(file => file.file)))
    setReviewMode(true)
    await loadReviewDiffs(status)
  }

  const enterCommitReview = async (entry: GitLogEntry) => {
    setSelectedCommit(entry)
    setCommitDiff(null)
    setCommitDiffError(false)
    setCollapsedReviewFiles(new Set())
    setReviewLoading(true)
    setReviewMode(true)
    const params = new URLSearchParams({ hash: entry.hash, context: entry.context, view: 'patch' })
    const signal = startDiffRead(reviewRead)
    const data = await fetchGitDiff<DiffResult>(gitUrl(`/api/git/commit-diff?${params.toString()}`), signal)
    if (signal.aborted) return
    if (data) {
      setCommitDiff(data)
      setCollapsedReviewFiles(new Set(data.files.map(file => file.filename)))
    } else {
      setCommitDiffError(true)
    }
    setReviewLoading(false)
  }

  const closeReviewMode = () => {
    reviewRead.current?.abort()
    setReviewMode(false)
    setSelectedCommit(null)
    setCommitDiff(null)
    setCommitDiffError(false)
    setCollapsedReviewFiles(new Set())
    setHunkDiscardConfirm(null)
  }

  const allFiles = useMemo(() => {
    if (!status) return []
    return [...new Map([...status.unstaged, ...status.staged].map(f => [f.file, f])).values()]
  }, [status])

  const reviewFiles = useMemo<StatusFile[]>(() => {
    if (selectedCommit) {
      return (commitDiff?.files ?? []).map(file => ({ file: file.filename, status: file.status }))
    }
    return allFiles
  }, [selectedCommit, commitDiff, allFiles])

  const stagedReviewFiles = useMemo(
    () => new Set(reviewMode ? status?.staged.map(entry => entry.file) : []),
    [reviewMode, status],
  )

  const activeReviewDiffs = useMemo(() => {
    if (!selectedCommit) return reviewDiffs
    return new Map((commitDiff?.files ?? []).map(file => [file.filename, file]))
  }, [selectedCommit, commitDiff, reviewDiffs])

  const toggleReviewFile = (filePath: string) => {
    setCollapsedReviewFiles(previous => {
      const next = new Set(previous)
      if (next.has(filePath)) {
        next.delete(filePath)
      } else {
        next.add(filePath)
      }
      return next
    })
  }

  const allReviewFilesCollapsed = reviewFiles.length > 0 && collapsedReviewFiles.size === reviewFiles.length
  const toggleAllReviewFiles = () => {
    setCollapsedReviewFiles(
      allReviewFilesCollapsed
        ? new Set()
        : new Set(reviewFiles.map(file => file.file))
    )
  }

  const fileActions: FileActions = {
    toggle: toggleFileDiff,
    stage: handleStage,
    unstage: handleUnstage,
    discard: setDiscardConfirm,
    applyHunk: handleHunkAction,
    discardHunk: setHunkDiscardConfirm,
  }
  const actionsRef = useRef(fileActions)
  // A row can stay mounted across pane and status changes. Dispatch the action
  // against the handlers from the latest committed panel.
  useLayoutEffect(() => { actionsRef.current = fileActions })

  if (!isOpen) return null

  const staged = status?.staged ?? []
  const unstaged = status?.unstaged ?? []
  const hasStaged = staged.length > 0
  const hasUnstaged = unstaged.length > 0
  const canCommit = !actionInProgress && !!commitMsg.trim() && (hasStaged || hasUnstaged)
  const totalChanged = allFiles.length
  const reviewTotal = reviewFiles.length

  const commitLabel = hasStaged
    ? `Commit ${staged.length} file${staged.length > 1 ? 's' : ''}`
    : hasUnstaged
      ? `Commit All ${unstaged.length} file${unstaged.length > 1 ? 's' : ''}`
      : 'Commit'

  const renderFileList = (files: StatusFile[], staged: boolean) => {
    const selected = expandedFile?.startsWith(staged ? 's:' : 'u:') ? expandedFile.slice(2) : null
    return (
      <StatusFileList
        files={files}
        staged={staged}
        selected={selected}
        diff={selected === null ? null : fileDiff}
        loading={selected !== null && diffLoading}
        busy={actionInProgress}
        actions={actionsRef}
      />
    )
  }

  if (reviewMode) {
    return (
      <div className="fixed inset-0 z-50 bg-black/70 flex items-end justify-center">
        <div className="w-full h-[95vh] bg-bg-primary rounded-t-2xl flex flex-col overflow-hidden shadow-2xl">
          <div className="shrink-0 px-4 py-2.5 border-b border-border-subtle flex items-center justify-between bg-bg-secondary">
            <div className="flex items-center gap-2.5">
              <span className="text-[11px] font-semibold text-text-secondary tracking-widest uppercase">
                {selectedCommit ? `Commit ${selectedCommit.hash}` : 'Review Changes'}
              </span>
              <span className="text-[10px] bg-accent-blue/20 text-accent-blue px-1.5 py-0.5 rounded-full font-medium">{reviewTotal}</span>
            </div>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={toggleAllReviewFiles}
                disabled={reviewFiles.length === 0}
                className="px-2 py-1 text-[10px] font-medium text-text-secondary hover:text-text-primary hover:bg-[#30363d] rounded disabled:opacity-30 transition-colors"
              >
                {allReviewFilesCollapsed ? 'Expand All' : 'Collapse All'}
              </button>
              <IconBtn onClick={closeReviewMode} title="Back">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.708.708L7.293 8l-3.647 3.646.708.708L8 8.707z"/></svg>
              </IconBtn>
            </div>
          </div>

          {selectedCommit && (
            <div className="shrink-0 px-3 py-2 border-b border-border-subtle bg-bg-primary">
              <div className="text-[12px] text-text-primary font-medium break-words">{selectedCommit.message}</div>
              <div className="mt-0.5 text-[10px] text-text-muted">{selectedCommit.author} · {selectedCommit.date}</div>
            </div>
          )}

          <div className="flex-1 overflow-y-auto">
            {reviewLoading ? (
              <div className="px-4 py-8 text-center text-text-muted text-sm">Loading diffs...</div>
            ) : commitDiffError ? (
              <div className="px-4 py-8 text-center text-accent-red text-sm">Failed to load commit diff.</div>
            ) : reviewFiles.length === 0 ? (
              <div className="px-4 py-8 text-center text-text-muted text-sm">No changed files in this commit.</div>
            ) : (
              reviewFiles.map(f => {
                const diff = activeReviewDiffs.get(f.file)
                const isCollapsed = collapsedReviewFiles.has(f.file)
                return (
                  <div key={f.file} id={`review-file-${f.file.replace(/[^a-zA-Z0-9]/g, '-')}`}>
                    <button
                      type="button"
                      onClick={() => toggleReviewFile(f.file)}
                      className="sticky top-0 z-10 w-full px-3 py-1.5 bg-[#161b22] hover:bg-[#1c2128] border-b border-[#21262d] flex items-center gap-2 text-left transition-colors"
                      aria-expanded={!isCollapsed}
                    >
                      <span className="text-[10px] text-text-muted w-3 shrink-0">{isCollapsed ? '▸' : '▾'}</span>
                      <span className={`text-[12px] font-medium ${STATUS_BADGE[f.status]?.text ?? 'text-text-secondary'}`}>
                        {f.file.split('/').pop()}
                      </span>
                      <span className="text-[11px] text-text-muted truncate flex-1">{f.file}</span>
                      {diff && (
                        <span className="text-[10px] text-text-muted">
                          <span className="text-accent-green">+{diff.additions}</span>{' '}
                          <span className="text-accent-red">-{diff.deletions}</span>
                        </span>
                      )}
                    </button>
                    {!isCollapsed && (
                      <InlineDiff
                        diff={diff ?? null}
                        loading={false}
                        filename={f.file}
                        staged={stagedReviewFiles.has(f.file)}
                        fileStatus={f.status}
                        onHunkAction={handleHunkAction}
                        onHunkDiscardConfirm={(filename, hunk) => setHunkDiscardConfirm({ filename, hunk })}
                        actionInProgress={actionInProgress}
                        readOnly={selectedCommit !== null}
                      />
                    )}
                  </div>
                )
              })
            )}
          </div>
        </div>

        {!selectedCommit && hunkDiscardConfirm && (
          <ConfirmDialog
            message="Are you sure you want to discard this hunk?"
            detail="This action is irreversible."
            confirmLabel="Discard"
            onConfirm={() => {
              const { filename, hunk } = hunkDiscardConfirm
              setHunkDiscardConfirm(null)
              handleHunkAction(filename, hunk, 'discard')
            }}
            onCancel={() => setHunkDiscardConfirm(null)}
          />
        )}
      </div>
    )
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 flex items-end justify-center"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="w-full h-[90vh] bg-bg-primary rounded-t-2xl flex flex-col overflow-hidden shadow-2xl">
        <div className="shrink-0 px-4 py-2.5 border-b border-border-subtle flex items-center justify-between bg-bg-secondary">
          <div className="flex items-center gap-2.5">
            <span className="text-[11px] font-semibold text-text-secondary tracking-widest uppercase">Source Control</span>
            {(hasStaged || hasUnstaged) && (
              <span className="text-[10px] bg-accent-blue/20 text-accent-blue px-1.5 py-0.5 rounded-full font-medium">
                {staged.length + unstaged.length}
              </span>
            )}
          </div>
          <div className="flex items-center gap-0.5">
            {totalChanged > 0 && (
              <button
                onClick={enterReviewMode}
                className="px-2 py-1 text-[10px] font-medium text-accent-blue bg-accent-blue/10 border border-accent-blue/30 rounded-md hover:bg-accent-blue/20 transition-colors mr-1"
              >
                Review All
              </button>
            )}
            <IconBtn onClick={() => { fetchStatus(); fetchLog() }} title="Refresh">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M13.45 2.55a8 8 0 0 0-11.8.7l-.9-.9A1 1 0 0 0 0 3v3.5a.5.5 0 0 0 .5.5H4a1 1 0 0 0 .7-1.7l-1-.95a5.5 5.5 0 0 1 8.28-.83 5.5 5.5 0 0 1 0 7.78 5.5 5.5 0 0 1-7.78 0 .75.75 0 1 0-1.06 1.06 7 7 0 0 0 9.9 0 7 7 0 0 0 .41-9.81z"/></svg>
            </IconBtn>
            <IconBtn onClick={onClose} title="Close">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.708.708L7.293 8l-3.647 3.646.708.708L8 8.707z"/></svg>
            </IconBtn>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto">
          <div className="px-3 pt-3 pb-1">
            <textarea
              value={commitMsg}
              onChange={(e) => setCommitMsg(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  handleCommit()
                }
              }}
              placeholder={`Message (${navigator.platform?.includes('Mac') ? '⌘' : 'Ctrl'}+Enter to commit on "${status?.branch ?? '...'}")`}
              rows={1}
              className="w-full px-3 py-2 bg-bg-tertiary border border-border-subtle rounded-md text-[13px] text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent-blue/60 resize-none leading-5"
              style={{ minHeight: '36px' }}
              onInput={(e) => {
                const t = e.currentTarget
                t.style.height = 'auto'
                t.style.height = Math.min(t.scrollHeight, 120) + 'px'
              }}
            />
            <button
              onClick={handleCommit}
              disabled={!canCommit}
              className="mt-2 w-full py-2 rounded-md text-[13px] font-medium bg-accent-blue text-white hover:bg-[#4c9aff] active:bg-[#3d8bef] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            >
              {commitLabel}
            </button>
          </div>

          <Section
            title="Staged Changes"
            count={staged.length}
            collapsed={stagedCollapsed}
            onToggle={() => setStagedCollapsed(p => !p)}
            actions={staged.length > 0 ? (
              <IconBtn onClick={handleUnstageAll} title="Unstage All" disabled={actionInProgress}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M3.5 8a.5.5 0 0 1 .5-.5h8a.5.5 0 0 1 0 1H4a.5.5 0 0 1-.5-.5z"/></svg>
              </IconBtn>
            ) : undefined}
          >
            {staged.length === 0 ? (
              <EmptyHint>No staged files</EmptyHint>
            ) : (
              renderFileList(staged, true)
            )}
          </Section>

          <Section
            title="Changes"
            count={unstaged.length}
            collapsed={changesCollapsed}
            onToggle={() => setChangesCollapsed(p => !p)}
            actions={unstaged.length > 0 ? (
              <div className="flex items-center" onClick={(e) => e.stopPropagation()}>
                <IconBtn onClick={handleStageAll} title="Stage All" disabled={actionInProgress}>
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 3.5a.5.5 0 0 1 .5.5v3.5H12a.5.5 0 0 1 0 1H8.5V12a.5.5 0 0 1-1 0V8.5H4a.5.5 0 0 1 0-1h3.5V4a.5.5 0 0 1 .5-.5z"/></svg>
                </IconBtn>
              </div>
            ) : undefined}
          >
            {unstaged.length === 0 ? (
              <EmptyHint>No changes</EmptyHint>
            ) : (
              renderFileList(unstaged, false)
            )}
          </Section>

          <Section
            title="Commits"
            count={log.length}
            collapsed={commitsCollapsed}
            onToggle={() => setCommitsCollapsed(p => !p)}
          >
            {log.length === 0 ? (
              <EmptyHint>No commits</EmptyHint>
            ) : (
              log.map((entry) => (
                <button
                  key={entry.hash}
                  type="button"
                  onClick={() => enterCommitReview(entry)}
                  className="w-full px-3 py-1.5 hover:bg-[#1c2128] active:bg-[#21262d] flex items-baseline gap-2 text-left transition-colors"
                  title={`View changes in ${entry.hash}`}
                >
                  <span className="text-[11px] font-mono text-accent-purple shrink-0">{entry.hash}</span>
                  <span className="text-[12px] text-text-primary truncate flex-1">{entry.message}</span>
                  <span className="text-[10px] text-text-muted shrink-0 whitespace-nowrap">{entry.date}</span>
                </button>
              ))
            )}
          </Section>
        </div>
      </div>

      {discardConfirm && (
        <ConfirmDialog
          message={
            discardConfirm.status === 'U'
              ? 'Are you sure you want to delete this untracked file?'
              : 'Are you sure you want to discard changes in this file?'
          }
          detail={discardConfirm.file}
          subtext={discardConfirm.status !== 'U' ? 'This action is irreversible.' : undefined}
          confirmLabel={discardConfirm.status === 'U' ? 'Delete' : 'Discard'}
          onConfirm={executeDiscard}
          onCancel={() => setDiscardConfirm(null)}
        />
      )}

      {hunkDiscardConfirm && (
        <ConfirmDialog
          message="Are you sure you want to discard this hunk?"
          detail="This action is irreversible."
          confirmLabel="Discard"
          onConfirm={() => {
            const { filename, hunk } = hunkDiscardConfirm
            setHunkDiscardConfirm(null)
            handleHunkAction(filename, hunk, 'discard')
          }}
          onCancel={() => setHunkDiscardConfirm(null)}
        />
      )}
    </div>
  )
}

const IconBtn: React.FC<{
  onClick: (e: React.MouseEvent) => void
  title: string
  disabled?: boolean
  children: React.ReactNode
}> = ({ onClick, title, disabled, children }) => (
  <button
    onClick={onClick}
    disabled={disabled}
    title={title}
    className="w-6 h-6 flex items-center justify-center rounded hover:bg-[#30363d] text-text-secondary hover:text-text-primary disabled:opacity-30 transition-colors"
  >
    {children}
  </button>
)

const EmptyHint: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="px-4 py-2.5 text-[12px] text-text-muted italic">{children}</div>
)

const Section: React.FC<{
  title: string
  count: number
  collapsed: boolean
  onToggle: () => void
  actions?: React.ReactNode
  children: React.ReactNode
}> = React.memo(({ title, count, collapsed, onToggle, actions, children }) => (
  <div className="border-t border-border-subtle">
    <div
      className="flex items-center justify-between px-3 py-1 bg-[#161b22] cursor-pointer hover:bg-[#1c2128] select-none"
      onClick={onToggle}
    >
      <div className="flex items-center gap-1.5">
        <span className="text-[10px] text-text-muted w-3">{collapsed ? '▸' : '▾'}</span>
        <span className="text-[11px] font-semibold text-text-secondary">{title}</span>
        {count > 0 && (
          <span className="text-[10px] bg-[#30363d] text-text-secondary px-1.5 rounded-full font-medium min-w-[18px] text-center">
            {count}
          </span>
        )}
      </div>
      {!collapsed && actions && (
        <div onClick={(e) => e.stopPropagation()}>
          {actions}
        </div>
      )}
    </div>
    {!collapsed && children}
  </div>
))

interface FileActions {
  toggle: (file: string, staged: boolean) => void
  stage: (files: string[]) => void
  unstage: (files: string[]) => void
  discard: (file: StatusFile) => void
  applyHunk: (filename: string, hunk: DiffHunk, action: 'stage' | 'unstage' | 'discard', fileStatus?: string) => Promise<void>
  discardHunk: (value: { filename: string; hunk: DiffHunk }) => void
}

interface StatusListProps {
  files: StatusFile[]
  staged: boolean
  selected: string | null
  diff: FileDiff | null
  loading: boolean
  busy: boolean
  actions: React.MutableRefObject<FileActions>
}

const StatusFileList: React.FC<StatusListProps> = React.memo(({ files, staged, selected, diff, loading, busy, actions }) => (
  <>
    {files.map(file => (
      <FileRow
        key={file.file}
        path={file.file}
        status={file.status}
        staged={staged}
        expanded={selected === file.file}
        diff={selected === file.file ? diff : null}
        loading={selected === file.file && loading}
        busy={busy}
        actions={actions}
      />
    ))}
  </>
))

const FileRow: React.FC<{
  path: string
  status: string
  expanded: boolean
  staged: boolean
  diff: FileDiff | null
  loading: boolean
  busy: boolean
  actions: React.MutableRefObject<FileActions>
}> = React.memo(({ path, status, expanded, staged, diff, loading, busy, actions }) => {
  const slash = path.lastIndexOf('/') + 1
  const filename = path.slice(slash)
  const dir = path.slice(0, slash)
  const badge = STATUS_BADGE[status] ?? { bg: 'bg-[#484f58]', text: 'text-[#484f58]' }

  return (
    <div>
      <div
        className={`flex items-center gap-1.5 pl-6 pr-2 py-[5px] cursor-pointer ${
          expanded ? 'bg-[#1c2128]' : 'hover:bg-[#1c2128]'
        }`}
        onClick={() => actions.current.toggle(path, staged)}
      >
        <span className={`text-[12px] ${badge.text} shrink-0`}>{filename}</span>
        {dir && <span className="text-[11px] text-text-muted truncate">{dir}</span>}
        <div className="flex-1" />
        {staged ? (
          <IconBtn onClick={e => { e.stopPropagation(); actions.current.unstage([path]) }} title="Unstage" disabled={busy}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M3.5 8a.5.5 0 0 1 .5-.5h8a.5.5 0 0 1 0 1H4a.5.5 0 0 1-.5-.5z"/></svg>
          </IconBtn>
        ) : (
          <div className="flex items-center" onClick={e => e.stopPropagation()}>
            <IconBtn onClick={() => actions.current.discard({ file: path, status })} title="Discard Changes" disabled={busy}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M4.4 2.9A6 6 0 0 1 14 8a.75.75 0 0 0 1.5 0 7.5 7.5 0 0 0-13-5.1V1.75a.75.75 0 0 0-1.5 0V5.5a.5.5 0 0 0 .5.5h3.75a.75.75 0 0 0 0-1.5H3.6a6 6 0 0 1 .8-1.6zM.5 8a.75.75 0 0 0-1.5 0 7.5 7.5 0 0 0 13 5.1v1.15a.75.75 0 0 0 1.5 0V10.5a.5.5 0 0 0-.5-.5H9.25a.75.75 0 0 0 0 1.5h1.65a6 6 0 0 1-.8 1.6A6 6 0 0 1 .5 8z"/></svg>
            </IconBtn>
            <IconBtn onClick={() => actions.current.stage([path])} title="Stage Changes" disabled={busy}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 3.5a.5.5 0 0 1 .5.5v3.5H12a.5.5 0 0 1 0 1H8.5V12a.5.5 0 0 1-1 0V8.5H4a.5.5 0 0 1 0-1h3.5V4a.5.5 0 0 1 .5-.5z"/></svg>
            </IconBtn>
          </div>
        )}
        <span className={`text-[10px] ${badge.text} font-semibold w-4 text-center shrink-0`}>
          {status}
        </span>
      </div>
      {expanded && (
        <InlineDiff
          diff={diff}
          loading={loading}
          filename={path}
          staged={staged}
          fileStatus={status}
          onHunkAction={(...args) => actions.current.applyHunk(...args)}
          onHunkDiscardConfirm={(filename, hunk) => actions.current.discardHunk({ filename, hunk })}
          actionInProgress={busy}
        />
      )}
    </div>
  )
})

const InlineDiff: React.FC<{
  diff: FileDiff | null
  loading: boolean
  filename: string
  staged: boolean
  fileStatus?: string
  onHunkAction: (filename: string, hunk: DiffHunk, action: 'stage' | 'unstage' | 'discard', fileStatus?: string) => Promise<void>
  onHunkDiscardConfirm: (filename: string, hunk: DiffHunk) => void
  actionInProgress: boolean
  readOnly?: boolean
}> = React.memo(({ diff, loading, filename, staged, fileStatus, onHunkAction, onHunkDiscardConfirm, actionInProgress, readOnly = false }) => (
  <div className="bg-[#0d1117] overflow-x-auto max-h-[300px] overflow-y-auto border-y border-[#21262d]">
    {loading ? (
      <div className="px-4 py-3 text-[11px] text-text-muted">Loading diff...</div>
    ) : !diff || diff.hunks.length === 0 ? (
      <div className="px-4 py-3 text-[11px] text-text-muted">{diff?.binary ? 'Binary file' : 'No diff available'}</div>
    ) : (
      <table className="w-full text-[11px] font-mono border-separate border-spacing-0 leading-[18px]">
        {diff.hunks.map((hunk, hi) => (
          <React.Fragment key={hi}>
            <tbody>
              <tr>
                <td colSpan={4} className="px-2 py-0.5 text-[#6e7681] bg-[#161b22] text-[10px] select-none">
                  <div className="flex items-center justify-between">
                    <span className="truncate">{hunk.header}</span>
                    {!diff.binary && !readOnly && (
                      <div className="flex items-center gap-1 shrink-0 ml-2">
                        {staged ? (
                          <HunkBtn
                            label="Unstage"
                            onClick={() => onHunkAction(filename, hunk, 'unstage', fileStatus)}
                            disabled={actionInProgress}
                            className="text-[#58a6ff]"
                          />
                        ) : (
                          <>
                            <HunkBtn
                              label="Discard"
                              onClick={() => onHunkDiscardConfirm(filename, hunk)}
                              disabled={actionInProgress}
                              className="text-accent-red"
                            />
                            <HunkBtn
                              label="Stage"
                              onClick={() => onHunkAction(filename, hunk, 'stage', fileStatus)}
                              disabled={actionInProgress}
                              className="text-accent-green"
                            />
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </td>
              </tr>
            </tbody>
            <DiffLines lines={hunk.lines} />
          </React.Fragment>
        ))}
      </table>
    )}
  </div>
))

// Editing the commit message or a hunk action changes the panel controls.
// The line cells depend only on the diff returned by Git.
function makeDiffRow(type: DiffLine['type']): HTMLTableRowElement {
  const row = document.createElement('tr')
  row.className = `${LINE_BG[type]} ${LINE_GUTTER[type]}`
  row.insertCell().className = 'pl-2 pr-1 text-right select-none w-[1%] whitespace-nowrap diff-line-number text-[10px]'
  row.insertCell().className = 'px-1 text-right select-none w-[1%] whitespace-nowrap diff-line-number text-[10px]'
  const marker = row.insertCell()
  marker.className = 'px-0.5 select-none w-[1%]'
  marker.textContent = LINE_PREFIX[type]
  row.insertCell().className = 'px-1 whitespace-pre text-[#e6edf3]'
  return row
}

const rowTemplates: Partial<Record<DiffLine['type'], HTMLTableRowElement>> = {}

function setCellText(cell: HTMLTableCellElement, value: string) {
  // Keep the text node when updating a cell selected in the browser.
  const text = cell.firstChild
  if (text) {
    if (text.nodeValue !== value) text.nodeValue = value
  } else if (value) cell.textContent = value
}

const DiffLines = React.memo(({ lines }: { lines: DiffHunk['lines'] }) => {
  const section = useRef<HTMLTableSectionElement>(null)
  useLayoutEffect(() => {
    const body = section.current
    if (!body) return
    const added = document.createDocumentFragment()
    let current = body.firstElementChild as HTMLTableRowElement | null
    for (const line of expandLines(lines)) {
      const template = rowTemplates[line.type] ??= makeDiffRow(line.type)
      const row = current ?? template.cloneNode(true) as HTMLTableRowElement
      if (current) {
        current = row.nextElementSibling as HTMLTableRowElement | null
        // Refresh a changed hunk in place so browser find and selection keep
        // their original nodes, including when the same diff is fetched again.
        if (row.className !== template.className) {
          row.className = template.className
          setCellText(row.cells[2], LINE_PREFIX[line.type])
        }
      } else {
        added.appendChild(row)
      }
      setCellText(row.cells[0], String(line.old_num ?? ''))
      setCellText(row.cells[1], String(line.new_num ?? ''))
      setCellText(row.cells[3], line.content)
    }
    while (current) {
      const next = current.nextElementSibling as HTMLTableRowElement | null
      current.remove()
      current = next
    }
    body.appendChild(added)
  }, [lines])
  return <tbody ref={section} />
})

const HunkBtn: React.FC<{
  label: string
  onClick: () => void
  disabled: boolean
  className?: string
}> = ({ label, onClick, disabled, className = '' }) => (
  <button
    onClick={(e) => { e.stopPropagation(); onClick() }}
    disabled={disabled}
    className={`px-1.5 py-0.5 text-[9px] font-medium rounded hover:bg-[#30363d] disabled:opacity-30 transition-colors ${className}`}
  >
    {label}
  </button>
)

const ConfirmDialog: React.FC<{
  message: string
  detail: string
  subtext?: string
  confirmLabel: string
  onConfirm: () => void
  onCancel: () => void
}> = ({ message, detail, subtext, confirmLabel, onConfirm, onCancel }) => (
  <div className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center px-4" onClick={onCancel}>
    <div className="bg-bg-secondary border border-border-subtle rounded-xl shadow-2xl max-w-sm w-full p-4" onClick={(e) => e.stopPropagation()}>
      <p className="text-[13px] text-text-primary leading-5">{message}</p>
      <p className="text-[12px] text-text-muted mt-1 font-mono truncate">{detail}</p>
      {subtext && <p className="text-[11px] text-text-muted mt-2">{subtext}</p>}
      <div className="flex items-center justify-end gap-2 mt-4">
        <button
          onClick={onCancel}
          className="px-3 py-1.5 text-[12px] rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-tertiary transition-colors"
        >
          Cancel
        </button>
        <button
          onClick={onConfirm}
          className="px-3 py-1.5 text-[12px] rounded-md bg-accent-red text-white hover:bg-accent-red/80 font-medium transition-colors"
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  </div>
)
