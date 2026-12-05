// Bind each encoded representation to its source so a partial rebuild can
// always fall back to compressing the current HTML.
import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { brotliCompressSync } from 'node:zlib'
import { minify } from 'terser'
import zopfli from '@gfx/zopfli'

const dist = new URL('./dist/', import.meta.url)

async function writeAsset(name, contents) {
  const temporary = new URL(name + '.tmp', dist)
  await writeFile(temporary, contents)
  await rename(temporary, new URL(name, dist))
}

// These two standalone pages are copied from public/ without Vite processing.
for (const name of ['goal-board.html', 'prompt-board.html']) {
  let html = await readFile(new URL('./public/' + name, import.meta.url), 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)
  if (script) {
    const { code } = await minify(script[1])
    html = html.replace(script[0], () => `<script>${code}</script>`)
  }
  if (name === 'goal-board.html') {
    const css = await readFile(new URL('goal-board-mobile.css', dist), 'utf8')
    html = html.replace('<link rel="stylesheet" href="/goal-board-mobile.css" />', () => `<style>${css}</style>`)
  }
  await writeAsset(name, html)
}

for (const name of ['index.html', 'goal-board.html', 'prompt-board.html']) {
  const raw = await readFile(new URL(name, dist))
  for (const [suffix, encoded] of [
    ['br', brotliCompressSync(raw)],
    ['gz', await zopfli.gzipAsync(raw, { numiterations: 5 })],
  ]) {
    const file = name + '.' + suffix
    const checksum = createHash('sha256').update(raw).update(encoded).digest('hex')
    await writeAsset(file, encoded)
    await writeAsset(file + '.sha256', checksum)
  }
}
