import type { TranscriptBlock } from './transcript-api'

export type CopyFormat = 'raw' | 'strip' | 'markdown' | 'oneLine'

export const COPY_FORMATS: { id: CopyFormat; label: string }[] = [
  { id: 'raw', label: '原样' },
  { id: 'strip', label: '去掉前缀' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'oneLine', label: '合并成一行' },
]

// Shell prompts: "➜  repo git:(main) ", "user@host:~/dir$ ", "$ ", "% ", "❯ ".
const SHELL_PROMPT_RE = /^\s*(?:➜\s+\S+(?:\s+git:\([^)]*\))?\s+✗?\s*|\S+@\S+?[:\s]\S*\s*[$%#]\s|[$%❯›λ]\s+)/
// Agent UI decorations that sit before the content: Claude's ⏺ ⎿ ✻ and quote/box rules.
const DECORATION_RE = /^(\s*)(?:[⏺⎿✻●•│┃▌>]\s?)+/
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff]/
const CJK_PUNCTUATION_RE = /[\u3000-\u303f\uff00-\uffef]/

const isPromptLine = (line: string) => SHELL_PROMPT_RE.test(line)

export const stripLinePrefixes = (text: string): string => {
  const lines = text.split('\n').map(line => {
    if (isPromptLine(line)) return { prompt: true, text: line.replace(SHELL_PROMPT_RE, '') }
    // Keep the decoration's width so indentation under it survives the dedent below.
    const stripped = line.replace(DECORATION_RE, (match, indent: string) => indent + ' '.repeat(match.length - indent.length))
    return { prompt: false, text: stripped.replace(/\s+$/, '') }
  })
  let dedent = Infinity
  for (const line of lines) {
    if (!line.prompt && line.text) dedent = Math.min(dedent, line.text.length - line.text.trimStart().length)
  }
  return lines.map(line => (line.prompt ? line.text : line.text.slice(dedent))).join('\n')
}

const fenceFor = (text: string): string => {
  let longest = 2
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  return '`'.repeat(longest + 1)
}

export const toMarkdownCode = (text: string, lang = ''): string => {
  const fence = fenceFor(text)
  return `${fence}${lang}\n${text}\n${fence}`
}

// Chinese text and full-width punctuation rejoin without a space; other text gets one.
export const toOneLine = (text: string): string => {
  const parts: string[] = []
  let previous = ''
  for (const line of text.split('\n')) {
    const part = line.trim()
    if (!part) continue
    const first = part[0]
    const tight = (CJK_RE.test(previous) && CJK_RE.test(first))
      || CJK_PUNCTUATION_RE.test(previous) || CJK_PUNCTUATION_RE.test(first)
    if (previous && !tight) parts.push(' ')
    parts.push(part)
    previous = part[part.length - 1]
  }
  return parts.join('').replace(/[ \t]+/g, ' ')
}

export const formatTerminalText = (lines: string[], format: CopyFormat): string => {
  const raw = lines.join('\n')
  switch (format) {
    case 'raw': return raw
    case 'strip': return stripLinePrefixes(raw)
    case 'markdown': return toMarkdownCode(stripLinePrefixes(raw))
    case 'oneLine': return toOneLine(stripLinePrefixes(raw))
  }
}

const blockRaw = (block: TranscriptBlock): string => {
  switch (block.kind) {
    case 'user':
    case 'assistant':
    case 'code':
      return block.text
    case 'command':
      return block.output ? `$ ${block.command}\n${block.output}` : `$ ${block.command}`
    case 'tool':
      return block.summary ? `${block.name} ${block.summary}` : block.name
  }
}

const blockStripped = (block: TranscriptBlock): string => {
  if (block.kind !== 'command') return blockRaw(block)
  return block.output ? `${block.command}\n${block.output}` : block.command
}

const blockMarkdown = (block: TranscriptBlock): string => {
  switch (block.kind) {
    case 'user':
      return block.text.split('\n').map(line => `> ${line}`).join('\n')
    case 'assistant':
      return block.text
    case 'code':
      return toMarkdownCode(block.text, block.lang)
    case 'command':
      return toMarkdownCode(blockRaw(block), 'bash')
    case 'tool':
      return `\`${blockRaw(block)}\``
  }
}

export const formatBlocks = (blocks: TranscriptBlock[], format: CopyFormat): string => {
  switch (format) {
    case 'raw': return blocks.map(blockRaw).join('\n\n')
    case 'strip': return blocks.map(blockStripped).join('\n\n')
    case 'markdown': return blocks.map(blockMarkdown).join('\n\n')
    case 'oneLine': return toOneLine(blocks.map(blockStripped).join('\n'))
  }
}

export const countLines = (text: string): number => {
  if (!text) return 0
  let count = 1
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) count++
  return count
}

export const quoteForInput = (text: string): string =>
  `${text.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n')}\n\n`

export const askAgentPrompt = (text: string): string => `请解释或处理下面这段内容：\n\n${text}`
