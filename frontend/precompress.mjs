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

// Vite bundles the module entry. Minify the plain startup script and the
// two standalone board scripts before computing the representation checksums.
for (const name of ['index.html', 'goal-board.html', 'prompt-board.html']) {
  const entry = name === 'index.html'
  const source = entry ? new URL(name, dist) : new URL('./public/' + name, import.meta.url)
  let html = await readFile(source, 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)
  if (script) {
    const { code } = await minify(script[1])
    html = html.replace(script[0], () => `<script>${code}</script>`)
  }
  if (name === 'goal-board.html') {
    const css = await readFile(new URL('goal-board-mobile.css', dist), 'utf8')
    html = html.replace('<link rel="stylesheet" href="/goal-board-mobile.css" />', () => `<style>${css}</style>`)
  }
  const raw = Buffer.from(html)
  await writeAsset(name, raw)
  const options = entry ? { numiterations: 15, blocksplittingmax: 0 } : { numiterations: 5 }
  for (const [suffix, encoded] of [
    ['br', brotliCompressSync(raw)],
    ['gz', await zopfli.gzipAsync(raw, options)],
  ]) {
    const file = name + '.' + suffix
    const checksum = createHash('sha256').update(raw).update(encoded).digest('hex')
    await writeAsset(file, encoded)
    await writeAsset(file + '.sha256', checksum)
  }
}
