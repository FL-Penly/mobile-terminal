import { useCallback, useEffect, useRef, useState } from 'react'
import { DEFAULT_CONFIG, GroupSelectionConflict, canPatchGroup, hasPresetSettings, loadUserConfig, samePresetSettings, saveUserConfig, type ConfigEdit, type UserCommand, type UserConfig } from '../components/SettingsModal'

// A replacement toolbar must see edits which were queued before the pane switch.
let pendingWrites: Promise<void> | undefined

export const useUserConfig = () => {
  const [config, setConfig] = useState<UserConfig>(DEFAULT_CONFIG)
  const [ready, setReady] = useState(false)
  const [commandsReady, setCommandsReady] = useState(false)
  const [loadStatus, setLoadStatus] = useState('正在加载模板…')
  const [saveStatus, setSaveStatus] = useState('')
  const readyRef = useRef(false)
  const confirmed = useRef<UserConfig>()
  const desired = useRef<ConfigEdit | null>(null)
  const earlyEdits = useRef<UserCommand[]>()
  const saving = useRef(false)
  const mounted = useRef(false)
  const reload = useRef<() => void>(() => undefined)

  const save = useCallback(() => {
    if (saving.current || !desired.current) return
    saving.current = true
    const flush = async () => {
      try {
        while (desired.current) {
          const next = desired.current
          if (mounted.current) setSaveStatus('正在保存模板…')
          const previous = confirmed.current
          const full = 'presetGroups' in next
          if (full && previous && !samePresetSettings(previous, next) && !canPatchGroup(next, previous)) confirmed.current = undefined
          const refreshed = await saveUserConfig(next, previous)
          if (refreshed) {
            // A fallback POST adopted the replacement server's templates.
            // Rebase newer command-only edits onto that confirmed snapshot.
            const newer = desired.current === next ? null : desired.current
            if (!newer || !hasPresetSettings(newer)
              || (confirmed.current && samePresetSettings(confirmed.current, newer))) {
              const visible = newer ? { ...refreshed, commands: newer.commands } : refreshed
              if (newer) desired.current = visible
              if (mounted.current) setConfig(visible)
            }
            confirmed.current = refreshed
            if (mounted.current && !readyRef.current) {
              readyRef.current = true
              setReady(true)
              setCommandsReady(true)
              setLoadStatus('')
            }
          } else if (full) confirmed.current = next
          else if (confirmed.current) confirmed.current = { ...confirmed.current, commands: next.commands }
          if (desired.current === next) desired.current = null
        }
        if (mounted.current) setSaveStatus('')
      } catch (error) {
        console.error('[UserConfig] Save failed:', error)
        if (mounted.current) setSaveStatus(error instanceof GroupSelectionConflict ? '模板分组已更改，请刷新后重新选择' : '模板保存失败，本页编辑已保留，请重试')
      } finally { saving.current = false }
    }
    const writes = flush()
    pendingWrites = writes
    void writes.then(() => { if (pendingWrites === writes) pendingWrites = undefined })
  }, [])

  useEffect(() => {
    mounted.current = true
    let cancelled = false
    let pending = false
    let timer: number | undefined
    const load = async () => {
      if (cancelled || pending || readyRef.current) return
      window.clearTimeout(timer)
      pending = true
      try {
        if (pendingWrites) await pendingWrites
        if (cancelled) return
        // A retry can obtain newer commands from disk. Preserve a local edit
        // only if it is pending or was made after this read started.
        if (!desired.current) earlyEdits.current = undefined
        const loaded = await loadUserConfig(commands => {
          if (cancelled || readyRef.current) return
          setConfig(current => ({ ...current, commands: earlyEdits.current ?? commands }))
          setCommandsReady(true)
        })
        if (cancelled || readyRef.current) return
        const edited = earlyEdits.current
        const visible = edited ? { ...loaded, commands: edited } : loaded
        confirmed.current = desired.current ? loaded : visible
        earlyEdits.current = undefined
        readyRef.current = true
        setConfig(visible)
        setReady(true)
        setCommandsReady(true)
        setLoadStatus('')
      } catch (error) {
        if (cancelled || readyRef.current) return
        console.error('[UserConfig] Load failed:', error)
        setLoadStatus('模板加载失败，正在自动重试…')
        timer = window.setTimeout(() => { void load() }, 5000)
      } finally { pending = false }
    }
    const resume = () => { if (document.visibilityState !== 'hidden') void load() }
    reload.current = () => { void load() }
    void load()
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      cancelled = true
      mounted.current = false
      window.clearTimeout(timer)
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [])

  const update = useCallback((next: UserConfig) => {
    if (!readyRef.current) return
    setConfig(next)
    desired.current = next
    save()
  }, [save])
  const updateCommands = useCallback((commands: UserCommand[]) => {
    if (ready) {
      update({ ...config, commands })
    } else if (commandsReady) {
      earlyEdits.current = commands
      setConfig(current => ({ ...current, commands }))
      desired.current = { commands }
      save()
    }
  }, [commandsReady, config, ready, save, update])
  const retry = useCallback(() => {
    if (desired.current) save()
    if (!readyRef.current) reload.current()
  }, [save])
  return { config, ready, commandsReady, status: saveStatus || loadStatus, update, updateCommands, retry }
}
