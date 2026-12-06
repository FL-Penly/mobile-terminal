import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const decoder = `
function decodeRanges(encoded: string): number[][] {
  const bytes = atob(encoded);
  const ranges: number[][] = [];
  let offset = 0;
  let end = -1;
  const next = () => {
    let value = 0;
    let shift = 0;
    let digit;
    do {
      digit = bytes.charCodeAt(offset++);
      value += (digit & 127) * 2 ** shift;
      shift += 7;
    } while (digit & 128);
    return value;
  };
  while (offset < bytes.length) {
    const start = end + 1 + next();
    end = start + next();
    ranges.push([start, end]);
  }
  return ranges;
}
`

function encodeRanges(literal) {
  // Accept only a numeric data literal from the locked provider source.
  if (!/^[\s\dA-Fa-fx,\[\]]+$/.test(literal)) return null
  const json = literal.replace(/0x[\da-f]+/gi, value => String(Number(value))).replace(/,\s*\]/g, ']')
  let ranges
  try { ranges = JSON.parse(json) } catch { return null }
  const bytes = []
  let previous = -1
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2) return null
    const [start, end] = range
    if (!Number.isInteger(start) || !Number.isInteger(end) || start <= previous || end < start || end > 0x10ffff) return null
    for (let value of [start - previous - 1, end - start]) {
      while (value >= 128) {
        bytes.push((value & 127) | 128)
        value >>>= 7
      }
      bytes.push(value)
    }
    previous = end
  }
  return Buffer.from(bytes).toString('base64')
}

export function packUnicodeRanges(packages) {
  const paths = new Map([
    [join(realpathSync(join(packages, 'xterm')), 'src/common/input/UnicodeV6.ts'), 2],
    [join(realpathSync(join(packages, 'addon-unicode11')), 'src/UnicodeV11.ts'), 4],
  ])
  return {
    name: 'pack-xterm-unicode-ranges',
    setup(build) {
      build.onLoad({ filter: /UnicodeV(?:6|11)\.ts$/ }, async ({ path }) => {
        if (!paths.has(path)) return
        const source = await readFile(path, 'utf8')
        if (/\bdecodeRanges\b/.test(source)) return
        let count = 0
        const contents = source.replace(/const ((?:BMP|HIGH)_(?:COMBINING|WIDE)) = (\[[\s\S]*?\]);/g, (original, name, literal) => {
          const data = encodeRanges(literal)
          if (data === null) return original
          count++
          return `const ${name} = decodeRanges("${data}");`
        })
        // An upstream representation change should retain the package implementation.
        if (count !== paths.get(path) || !contents.includes('const BMP_COMBINING = decodeRanges(')) return
        return { contents: contents.replace('const BMP_COMBINING', decoder + '\nconst BMP_COMBINING'), loader: 'ts' }
      })
    },
  }
}
