import { expect, it } from 'vitest'
import { legacyGroupSelection, rawFieldParts } from '../../../public/config-raw.js'

it('replaces only selection fields and copies the exact stored preset list', () => {
  const presets = '[ { "text":"quote: \\" } ],","extension":812345678901234567891 }, null ]'
  const original = '{ "unknown": {"commands":11,"activePresetGroupId":"old","literal":912345678901234567890}, "commands":[{"cmd":"b"}], "presetGroups": [ {"id":"a","presets":[]}, {"id":" b ","presets":' + presets + '} ], "presets":["old"], "activePresetGroupId":"a" }'
  const expected = original.replace('"presets":["old"]', '"presets":' + presets).replace('"activePresetGroupId":"a"', '"activePresetGroupId":"b"')
  expect(legacyGroupSelection(original, 'b', 'terminal')).toBe(expected.replace('"b" }', '"b"}'))
  expect(legacyGroupSelection(original, 'b', 'board')).toBe(legacyGroupSelection(original, 'b', 'terminal'))
})

it('supports legacy-only presets, missing fields, filtered ordinals and raw board indices', () => {
  expect(JSON.parse(legacyGroupSelection('{}', 'default', 'terminal'))).toEqual({ presets: [], activePresetGroupId: 'default' })
  const legacy = '{"presets":[{"extra":999999999999999999999}]}'
  expect(legacyGroupSelection(legacy, 'default', 'board')).toContain('[{"extra":999999999999999999999}]')
  const raw = '{"presetGroups":[null,{"presets":["first"]},{"presets":["second"]}]}'
  expect(JSON.parse(legacyGroupSelection(raw, 'group-2', 'board')).presets).toEqual(['first'])
  expect(JSON.parse(legacyGroupSelection(raw, 'group-2', 'terminal')).presets).toEqual(['second'])
  expect(() => legacyGroupSelection('{"presetGroups":[{"id":"b"},{"id":" b "}]}', 'b', 'board')).toThrow('Ambiguous')
  expect(() => legacyGroupSelection(raw, 'missing', 'terminal')).toThrow('changed')
})

it('retains escaped and duplicate keys while replacing the effective top-level value', () => {
  const raw = '{"commands":["shadow"],"nested":{"commands":false},"c\\u006fmmands":[{"cmd":"], \\""}], "last":123456789123456789123}'
  const { before, after } = rawFieldParts(raw, 'commands')
  expect(before + '[]' + after).toBe('{"commands":["shadow"],"nested":{"commands":false},"c\\u006fmmands":[], "last":123456789123456789123}')
})
