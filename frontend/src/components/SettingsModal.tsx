import React, { useState } from 'react'
import { legacyGroupSelection, rawFieldParts } from '../../public/config-raw.js'
import { requestSignal, requestTimeout } from '../utils/network-quality'

export interface UserCommand {
  label: string
  cmd: string
  autoEnter: boolean
}

export interface UserPreset {
  label: string
  text: string
}

export interface UserPresetGroup {
  id: string
  label: string
  presets: UserPreset[]
}

export interface UserConfig {
  commands: UserCommand[]
  presets: UserPreset[]
  presetGroups: UserPresetGroup[]
  activePresetGroupId: string
}

const DEFAULT_GROUP_ID = 'default'

const defaultPresetGroup = (presets: UserPreset[] = []): UserPresetGroup => ({
  id: DEFAULT_GROUP_ID,
  label: '默认',
  presets,
})

export const DEFAULT_CONFIG: UserConfig = {
  commands: [
    { label: 'claude', cmd: 'claude --dangerously-skip-permissions', autoEnter: true },
  ],
  presets: [],
  presetGroups: [defaultPresetGroup()],
  activePresetGroupId: DEFAULT_GROUP_ID,
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
)

const readString = (record: Record<string, unknown>, key: string, fallback = ''): string => {
  const value = record[key]
  return typeof value === 'string' ? value : fallback
}

const readBoolean = (record: Record<string, unknown>, key: string, fallback: boolean): boolean => {
  const value = record[key]
  return typeof value === 'boolean' ? value : fallback
}

const readPresets = (value: unknown): UserPreset[] => (
  Array.isArray(value)
    ? value
      .filter(isRecord)
      .map(item => ({
        label: readString(item, 'label'),
        text: readString(item, 'text'),
      }))
      .filter(item => item.label || item.text)
    : []
)

const readCommands = (value: unknown): UserCommand[] => (
  Array.isArray(value)
    ? value
      .filter(isRecord)
      .map(item => ({
        label: readString(item, 'label'),
        cmd: readString(item, 'cmd'),
        autoEnter: readBoolean(item, 'autoEnter', true),
      }))
      .filter(item => item.label || item.cmd)
    : []
)

const readPresetGroups = (value: unknown): UserPresetGroup[] => (
  Array.isArray(value)
    ? value
      .filter(isRecord)
      .map((item, idx) => {
        const id = readString(item, 'id', `group-${idx + 1}`).trim() || `group-${idx + 1}`
        const label = readString(item, 'label', id).trim() || id
        return {
          id,
          label,
          presets: readPresets(item.presets),
        }
      })
    : []
)

export const getActivePresetGroup = (config: UserConfig): UserPresetGroup => (
  config.presetGroups.find(group => group.id === config.activePresetGroupId)
    ?? config.presetGroups[0]
    ?? defaultPresetGroup()
)

export const normalizeUserConfig = (value: unknown): UserConfig => {
  if (!isRecord(value)) return DEFAULT_CONFIG

  const hasCommands = Array.isArray(value.commands)
  const commands = readCommands(value.commands)
  const loadedGroups = readPresetGroups(value.presetGroups)
  const presetGroups = loadedGroups.length > 0 ? loadedGroups : [defaultPresetGroup(readPresets(value.presets))]
  const activeFromConfig = readString(value, 'activePresetGroupId', presetGroups[0]?.id ?? DEFAULT_GROUP_ID)
  const activePresetGroupId = presetGroups.some(group => group.id === activeFromConfig)
    ? activeFromConfig
    : presetGroups[0]?.id ?? DEFAULT_GROUP_ID
  const activePresets = presetGroups.find(group => group.id === activePresetGroupId)?.presets ?? []

  return {
    commands: hasCommands ? commands : DEFAULT_CONFIG.commands,
    presets: activePresets,
    presetGroups,
    activePresetGroupId,
  }
}

const serializeUserConfig = (config: UserConfig): UserConfig => {
  const normalized = normalizeUserConfig(config)
  return {
    ...normalized,
    presets: getActivePresetGroup(normalized).presets,
  }
}

// Only a live document retains the validated response. Each load still checks
// the server, including after a pane switch or an external edit to the file.
type CommandListener = (commands: UserCommand[]) => void

interface CommandPreview {
  commands?: UserCommand[]
  listeners: Set<CommandListener>
}

interface ConfigDownload {
  etag: string | null
  config: Promise<UserConfig>
  preview: CommandPreview
  savedCommands?: UserCommand[]
}

let lastConfig: ConfigDownload | undefined
let acceptsGzip = false
const groupPatch = 'application/vnd.vibeterm.active-group+json'
let acceptsGroupPatch = false
const groupSources = new WeakMap<UserPresetGroup[], { revision: string | null }>()

function recordGroupSource(config: UserConfig, raw: unknown, revision: string | null) {
  if (!acceptsGroupPatch) return
  const ids = new Set<string>()
  const stable = Array.isArray(raw) && raw.length > 0 && raw.every(group => {
    if (!isRecord(group) || typeof group.id !== 'string' || !group.id || group.id.trim() !== group.id
      || ids.has(group.id) || !Array.isArray(group.presets)) return false
    ids.add(group.id)
    return true
  })
  if (stable || revision) groupSources.set(config.presetGroups, { revision: stable ? null : revision })
}

const commandsPatch = 'application/vnd.vibeterm.commands+json'
let acceptsCommandsPatch = false

// When a server loses PATCH support, even a complete JSON.parse/stringify
// round trip could change opaque extension numbers or nested template fields.
// The source is already valid JSON. Retain the bytes around the last top-level
// commands value so a legacy POST can replace that one value.
const legacyBodies = new WeakMap<UserPresetGroup[], { config: UserConfig; before: string; after: string }>()

async function readConfigBody(res: Response, progress: () => void, preview: CommandPreview, full: boolean, onText?: (text: string) => void): Promise<UserConfig> {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []
  const length = res.headers.get('vibeterm-commands-prefix')
  const size = length ? Number(length) : -1
  let prefix = Number.isInteger(size) && size > 0 && size <= 65536 ? new Uint8Array(size) : null
  let offset = 0
  const publish = (commands: UserCommand[]) => {
    preview.commands = commands
    for (const listener of preview.listeners) listener(commands)
  }
  if (size === 0) publish(DEFAULT_CONFIG.commands)
  while (true) {
    progress()
    const { value, done } = await reader.read()
    if (done) break
    chunks.push(decoder.decode(value, { stream: true }))
    if (prefix) {
      const part = value.subarray(0, prefix.length - offset)
      prefix.set(part, offset)
      offset += part.length
      if (offset === prefix.length) {
        try {
          const first: unknown = JSON.parse(new TextDecoder().decode(prefix) + '}')
          if (isRecord(first) && 'commands' in first) {
            publish(Array.isArray(first.commands) ? readCommands(first.commands) : DEFAULT_CONFIG.commands)
          }
        } catch { /* Invalid optional prefix: the complete JSON remains authoritative. */ }
        prefix = null
      }
    }
  }
  chunks.push(decoder.decode())
  const text = chunks.join('')
  const data: unknown = JSON.parse(text)
  if (!isRecord(data)) throw new Error('Invalid user configuration')
  const config = normalizeUserConfig(data)
  onText?.(text)
  recordGroupSource(config, data.presetGroups, res.headers.get('vibeterm-group-revision'))
  if (full) legacyBodies.set(config.presetGroups, { config, ...rawFieldParts(text, 'commands') })
  return config
}

export async function loadUserConfig(onCommands?: CommandListener, full = false, onText?: (text: string) => void): Promise<UserConfig> {
  const previous = full ? undefined : lastConfig
  const controller = new AbortController()
  const timeout = requestTimeout(3000)
  const abort = () => controller.abort()
  let timer = setTimeout(abort, timeout)
  let download: ConfigDownload | undefined
  try {
    const res = await fetch(full ? '/api/user-config' : '/api/user-config?view=grouped', {
      signal: controller.signal,
      cache: 'no-store',
      headers: previous?.etag ? { 'If-None-Match': previous.etag } : undefined,
    })
    acceptsGroupPatch = res.headers.get('vibeterm-group-patch') === groupPatch
    acceptsCommandsPatch = res.headers.get('accept-patch') === commandsPatch
    acceptsGzip = (res.headers.get('accept-encoding') ?? '').split(',').some(value => value.trim() === 'gzip')
    if (res.status === 304 && previous) {
      // A pane switch can validate a download whose templates are still arriving.
      clearTimeout(timer)
      download = previous
    } else {
      if (!res.ok || !res.headers.get('content-type')?.includes('application/json') || !res.body) {
        throw new Error(`Config load failed: HTTP ${res.status}`)
      }
      const preview: CommandPreview = { listeners: new Set() }
      const config = readConfigBody(res, () => {
        clearTimeout(timer)
        timer = setTimeout(abort, timeout)
      }, preview, full, onText)
      download = { etag: res.headers.get('etag'), config, preview }
      if (!full) lastConfig = download.etag ? download : undefined
    }
    if (onCommands && acceptsCommandsPatch) {
      if (download.savedCommands) onCommands(download.savedCommands)
      else if (download.preview.commands) onCommands(download.preview.commands)
      else download.preview.listeners.add(onCommands)
    }
    const config = await download.config
    return download.savedCommands ? { ...config, commands: download.savedCommands } : config
  } catch (error) {
    if (download && download.config === lastConfig?.config) lastConfig = undefined
    throw error
  } finally {
    clearTimeout(timer)
    if (onCommands) download?.preview.listeners.delete(onCommands)
  }
}

export type ConfigEdit = UserConfig | Pick<UserConfig, 'commands'>

export function hasPresetSettings(config: ConfigEdit): config is UserConfig {
  return 'presetGroups' in config
}

export function samePresetSettings(a: UserConfig, b: UserConfig): boolean {
  return a.presetGroups === b.presetGroups && a.presets === b.presets && a.activePresetGroupId === b.activePresetGroupId
}

export class GroupSelectionConflict extends Error {}

export function canPatchGroup(config: UserConfig, previous?: UserConfig): boolean {
  if (!previous || !groupSources.has(config.presetGroups) || previous.presetGroups !== config.presetGroups
    || previous.commands !== config.commands) return false
  const selected = config.presetGroups.find(group => group.id === config.activePresetGroupId)
  return Boolean(selected && selected.presets === config.presets && Object.keys(config).length === Object.keys(previous).length
    && Object.entries(config).every(([key, value]) => key === 'activePresetGroupId' || key === 'presets'
      || Object.is(value, (previous as unknown as Record<string, unknown>)[key])))
}

async function sendConfig(json: string, method: 'PATCH' | 'POST', media: string, base?: string | null): Promise<Response> {
  let body: string | Blob = json
  const headers: Record<string, string> = { 'Content-Type': media }
  if (base) headers['vibeterm-config-base'] = base
  const plain = new Blob([json])
  if (acceptsGzip && plain.size >= 4096 && typeof CompressionStream === 'function') {
    try {
      const compressed = await new Response(plain.stream().pipeThrough(new CompressionStream('gzip'))).blob()
      if (compressed.size < plain.size) {
        body = compressed
        headers['Content-Encoding'] = 'gzip'
      }
    } catch {
      // Some embedded browsers expose CompressionStream without a usable Blob stream.
      acceptsGzip = false
    }
  }
  // Fetch does not expose upload progress. Allow for the bytes actually sent
  // on a slow uplink; keep the short deadline for small edits.
  const bytes = typeof body === 'string' ? plain.size : body.size
  const uploadMs = bytes >= 4096 ? Math.ceil(bytes / 8192 * 1000) : 0
  return fetch('/api/user-config', {
    method, headers, body, signal: requestSignal(3000 + uploadMs),
  })
}

export async function saveUserConfig(config: ConfigEdit, previous?: UserConfig): Promise<UserConfig | void> {
  const full = 'presetGroups' in config
  if (!full && !acceptsCommandsPatch) {
    // On retry after a service downgrade, merge the edit into a fresh read
    // from that service. An in-flight body may predate its templates.
    const latest = await loadUserConfig(undefined, true)
    const merged = { ...latest, commands: config.commands }
    await saveUserConfig(merged)
    return merged
  }
  const commandsOnly = !full || (acceptsCommandsPatch && previous && previous.commands !== config.commands
    && samePresetSettings(previous, config))
  const groupOnly = full && canPatchGroup(config, previous)
  const legacy = full ? legacyBodies.get(config.presetGroups) : undefined
  let json: string
  if (commandsOnly) json = JSON.stringify({ commands: config.commands })
  else if (groupOnly) {
    const revision = groupSources.get(config.presetGroups)?.revision
    json = JSON.stringify({ activePresetGroupId: config.activePresetGroupId, ...(revision ? {
      groupRevision: revision, groupIndex: config.presetGroups.findIndex(group => group.id === config.activePresetGroupId),
    } : {}) })
  } else if (legacy && samePresetSettings(legacy.config, config)) {
    json = legacy.before + JSON.stringify(config.commands) + legacy.after
  } else json = JSON.stringify(serializeUserConfig(config))
  const download = commandsOnly ? lastConfig : undefined
  const res = groupOnly && !acceptsGroupPatch ? null : await sendConfig(json, commandsOnly || groupOnly ? 'PATCH' : 'POST',
    commandsOnly ? commandsPatch : groupOnly ? groupPatch : 'application/json', download?.etag)
  if (full && groupOnly && (!res || res.status === 405 || res.status === 415)) {
    let source = ''
    const fresh = await loadUserConfig(undefined, true, text => { source = text })
    if (groupSources.get(config.presetGroups)?.revision && JSON.stringify(fresh.presetGroups) !== JSON.stringify(config.presetGroups)) {
      throw new GroupSelectionConflict()
    }
    const merged = legacyGroupSelection(source, config.activePresetGroupId, 'terminal')
    const saved = await sendConfig(merged, 'POST', 'application/json')
    if (!saved.ok) throw new Error(`Config save failed: HTTP ${saved.status}`)
    const snapshot = normalizeUserConfig(JSON.parse(merged))
    legacyBodies.set(snapshot.presetGroups, { config: snapshot, ...rawFieldParts(merged, 'commands') })
    groupSources.set(snapshot.presetGroups, groupSources.get(config.presetGroups) ?? { revision: null })
    return snapshot
  }
  if (!res) throw new Error('Config save unavailable')
  if (groupOnly && res.status === 409) throw new GroupSelectionConflict()
  if (!res.ok) {
    if (commandsOnly && (res.status === 405 || res.status === 415)) {
      // An older service can replace the one that advertised PATCH. It
      // explicitly rejected this method/encoding, so no edit has been applied.
      acceptsCommandsPatch = false
      acceptsGzip = false
      if (full) return saveUserConfig({ commands: config.commands })
    }
    if (res.status === 400 || res.status === 415) acceptsGzip = false
    throw new Error(`Config save failed: HTTP ${res.status}`)
  }
  if (download && download === lastConfig) {
    // Only a server that patched this exact revision can advance its cached
    // templates. The body may still be streaming from the preceding pane.
    const etag = res.headers.get('vibeterm-config-etag')
    if (etag) lastConfig = { ...download, etag, savedCommands: readCommands(config.commands) }
  }
  if (full && !groupOnly && !commandsOnly) {
    recordGroupSource(config, config.presetGroups, res.headers.get('vibeterm-group-revision'))
  }
}

interface SettingsModalProps {
  isOpen: boolean
  onClose: () => void
}

export const SettingsModal: React.FC<SettingsModalProps> = ({ isOpen, onClose }) => {
  const [predictiveEcho, setPredictiveEcho] = useState(() => localStorage.getItem('terminal_predictive_echo') === 'on')

  const [copyOnSelect, setCopyOnSelect] = useState(() => localStorage.getItem('terminal_copy_on_select') !== 'off')

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm animate-in fade-in duration-200">
      <div
        className="bg-bg-secondary w-full max-w-sm mx-4 rounded-xl shadow-2xl border border-border-subtle flex flex-col max-h-[80vh]"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between p-4 border-b border-border-subtle">
          <h2 className="text-lg font-semibold text-text-primary">Settings</h2>
          <button onClick={onClose} className="p-2 text-text-secondary hover:text-text-primary transition-colors">✕</button>
        </div>

        <div className="overflow-y-auto p-4 space-y-6">
          <section>
            <h3 className="text-sm font-medium text-text-muted uppercase tracking-wider mb-3">Mouse</h3>
            <label className="flex items-center justify-between gap-3 bg-bg-tertiary p-3 rounded-lg">
              <span className="flex flex-col">
                <span className="text-sm text-text-primary">选中后自动复制</span>
                <span className="text-xs text-text-muted">鼠标松开时复制终端选区，不影响程序的鼠标操作</span>
              </span>
              <input
                type="checkbox"
                className="h-4 w-4 accent-accent-green"
                checked={copyOnSelect}
                onChange={event => {
                  const next = event.target.checked
                  setCopyOnSelect(next)
                  localStorage.setItem('terminal_copy_on_select', next ? 'on' : 'off')
                }}
              />
            </label>
          </section>
          <section>
            <h3 className="text-sm font-medium text-text-muted uppercase tracking-wider mb-3">Performance</h3>
            <div className="flex items-center justify-between bg-bg-tertiary p-3 rounded-lg">
              <div className="flex flex-col">
                <span className="text-sm text-text-primary">Predictive Echo</span>
                <span className="text-xs text-text-muted">Show keystrokes before server confirms</span>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <input
                  type="checkbox"
                  className="sr-only peer"
                  checked={predictiveEcho}
                  onChange={() => {
                    const next = !predictiveEcho
                    setPredictiveEcho(next)
                    localStorage.setItem('terminal_predictive_echo', next ? 'on' : 'off')
                    window.dispatchEvent(new CustomEvent('predictive-echo-changed', { detail: next }))
                  }}
                />
                <div className="w-11 h-6 bg-gray-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-accent-green"></div>
              </label>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
