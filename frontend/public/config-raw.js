// A legacy full POST must retain opaque fields, including numbers that would
// lose precision in a JS number. Inspect the validated JSON's member boundaries
// and splice only the values owned by the user's action.
function entries(text) {
  let depth = 0
  let start = 0
  const result = []
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[[\]{},]/g)) {
    const symbol = token[0], offset = token.index
    if (symbol === '{' || symbol === '[') {
      if (++depth === 1) start = offset + 1
    } else if (symbol === '}' || symbol === ']') {
      if (--depth === 0 && text.slice(start, offset).trim()) result.push([start, offset])
    } else if (depth === 1 && symbol === ',') {
      result.push([start, offset])
      start = offset + 1
    }
  }
  return result
}

function fields(text) {
  const result = new Map()
  const key = /\s*("(?:[^"\\]|\\.)*")\s*:/y
  for (const [start, end] of entries(text)) {
    key.lastIndex = start
    const member = key.exec(text)
    if (member) result.set(JSON.parse(member[1]), [key.lastIndex, end])
  }
  return result
}

export function rawFieldParts(text, name) {
  const members = fields(text)
  const span = members.get(name)
  if (span) return { before: text.slice(0, span[0]), after: text.slice(span[1]) }
  const close = text.lastIndexOf('}')
  return {
    before: text.slice(0, close) + (members.size ? ',' : '') + JSON.stringify(name) + ':',
    after: text.slice(close),
  }
}

function replaceField(text, key, value) {
  const { before, after } = rawFieldParts(text, key)
  return before + value + after
}

export function legacyGroupSelection(text, id, source) {
  const data = JSON.parse(text)
  if (!data || typeof data !== 'object' || Array.isArray(data) || !id) throw new Error('Invalid configuration')
  const root = fields(text)
  const span = root.get('presetGroups')
  const groups = span ? text.slice(...span).trim() : ''
  let selected
  let ordinal = 0
  if (groups.startsWith('[')) {
    for (const [index, range] of entries(groups).entries()) {
      const group = groups.slice(...range).trim()
      if (!group.startsWith('{')) continue
      const members = fields(group)
      const idRange = members.get('id')
      const stored = idRange ? JSON.parse(group.slice(...idRange)) : null
      const generated = 'group-' + ((source === 'board' ? index : ordinal) + 1)
      const normalized = (typeof stored === 'string' && stored.trim()) || generated
      ordinal++
      if (normalized !== id) continue
      if (selected !== undefined) throw new Error('Ambiguous template group; reload before selecting')
      const presets = members.get('presets')
      const raw = presets ? group.slice(...presets).trim() : ''
      selected = raw.startsWith('[') ? raw : '[]'
    }
  }
  if (!ordinal && id === 'default') {
    const presets = root.get('presets')
    const raw = presets ? text.slice(...presets).trim() : ''
    selected = raw.startsWith('[') ? raw : '[]'
  }
  if (selected === undefined) throw new Error('Template group changed; reload before selecting')
  return replaceField(replaceField(text, 'activePresetGroupId', JSON.stringify(id)), 'presets', selected)
}
