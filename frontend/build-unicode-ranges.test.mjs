// @vitest-environment node
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { packUnicodeRanges } from './build-unicode-ranges.mjs'

it('packs linked xterm providers without changing any Unicode cell widths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xterm-ranges-'))
  try {
    const packages = join(dir, '@xterm')
    await symlink(resolve('node_modules/@xterm'), packages, 'dir')
    for (const [source, name] of [
      ['xterm/src/common/input/UnicodeV6.ts', 'UnicodeV6'],
      ['addon-unicode11/src/UnicodeV11.ts', 'UnicodeV11'],
    ]) {
      const options = {
        entryPoints: [join(packages, source)], bundle: true, write: false,
        alias: { common: join(packages, 'xterm/src/common'), vs: join(packages, 'xterm/src/vs') },
        format: 'iife', globalName: 'providers',
        tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
      }
      const widths = async (packed) => {
        const { outputFiles } = await build({ ...options, plugins: packed ? [packUnicodeRanges(packages)] : [] })
        const code = outputFiles[0].text
        if (packed) expect(code).toContain('function decodeRanges(')
        const provider = runInNewContext(code + '\nnew providers.' + name + '()', { atob })
        const table = new Uint8Array(0x110000)
        for (let i = 0; i < table.length; i++) table[i] = provider.wcwidth(i)
        return table
      }
      const original = await widths(false)
      const packed = await widths(true)
      expect(packed.findIndex((width, codepoint) => width !== original[codepoint])).toBe(-1)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
