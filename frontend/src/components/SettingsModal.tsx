import React, { useState } from 'react'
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
let lastConfig: { etag: string; config: UserConfig } | undefined
let acceptsGzip = false
const commandsPatch = 'application/vnd.vibeterm.commands+json'
let acceptsCommandsPatch = false

export async function loadUserConfig(): Promise<UserConfig> {
  const previous = lastConfig
  const controller = new AbortController()
  const timeout = requestTimeout(3000)
  const abort = () => controller.abort()
  let timer = setTimeout(abort, timeout)
  try {
    const res = await fetch('/api/user-config?view=grouped', {
      signal: controller.signal,
      cache: 'no-store',
      headers: previous ? { 'If-None-Match': previous.etag } : undefined,
    })
    acceptsCommandsPatch = res.headers.get('accept-patch') === commandsPatch
    acceptsGzip = (res.headers.get('accept-encoding') ?? '').split(',').some(value => value.trim() === 'gzip')
    if (res.status === 304 && previous) return previous.config
    if (!res.ok || !res.headers.get('content-type')?.includes('application/json') || !res.body) {
      throw new Error(`Config load failed: HTTP ${res.status}`)
    }
    // A large prompt library can take many seconds on a mobile link. Time
    // out a stalled transfer while permitting one that is still making progress.
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const chunks: string[] = []
    while (true) {
      clearTimeout(timer)
      timer = setTimeout(abort, timeout)
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    const data: unknown = JSON.parse(chunks.join(''))
    if (!isRecord(data)) throw new Error('Invalid user configuration')
    const config = normalizeUserConfig(data)
    const etag = res.headers.get('etag')
    lastConfig = etag ? { etag, config } : undefined
    return config
  } finally {
    clearTimeout(timer)
  }
}

export async function saveUserConfig(config: UserConfig, previous?: UserConfig): Promise<void> {
  const commandsOnly = acceptsCommandsPatch && previous && previous.commands !== config.commands
    && previous.presetGroups === config.presetGroups && previous.presets === config.presets
    && previous.activePresetGroupId === config.activePresetGroupId
  const json = JSON.stringify(commandsOnly ? { commands: config.commands } : serializeUserConfig(config))
  let body: string | Blob = json
  const headers: Record<string, string> = { 'Content-Type': commandsOnly ? commandsPatch : 'application/json' }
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
  const res = await fetch('/api/user-config', {
    method: commandsOnly ? 'PATCH' : 'POST', headers, body, signal: requestSignal(3000 + uploadMs),
  })
  if (!res.ok) {
    if (commandsOnly && (res.status === 405 || res.status === 415)) {
      // An older service can replace the one that advertised PATCH. It
      // explicitly rejected this method/encoding, so no edit has been applied.
      acceptsCommandsPatch = false
      acceptsGzip = false
      return saveUserConfig(config)
    }
    if (res.status === 400 || res.status === 415) acceptsGzip = false
    throw new Error(`Config save failed: HTTP ${res.status}`)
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
