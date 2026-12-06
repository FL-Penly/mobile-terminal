// Bind each encoded representation to its source so a partial rebuild can
// always fall back to compressing the current HTML.
import { createHash } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { brotliCompressSync } from 'node:zlib'
import { minify } from 'terser'
import { build } from 'esbuild'
import { resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zopfli from '@gfx/zopfli'

const dist = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + sep) : new URL('./dist/', import.meta.url)

async function writeAsset(name, contents) {
  const temporary = new URL(name + '.tmp', dist)
  await writeFile(temporary, contents)
  await rename(temporary, new URL(name, dist))
}

// Vite bundles the module entry. Minify the plain startup script and the
// two standalone board scripts before computing the representation checksums.
for (const name of ['index.html', 'goal-board.html', 'prompt-board.html']) {
  const entry = name === 'index.html'
  let html = await readFile(new URL(name, dist), 'utf8')
  if (!entry) {
    const transport = await readFile(new URL('board-transfer.js', dist), 'utf8')
    if (name === 'prompt-board.html') {
      // Inline the dynamic fallback import. Raw public/ and Vite dev can
      // load it only when a previously advertised PATCH method disappears.
      const script = html.match(/<script>([\s\S]*?)<\/script>/)
      if (!script) throw new Error('Missing prompt board script')
      const bundled = await build({
        absWorkingDir: fileURLToPath(dist),
        stdin: { contents: script[1], resolveDir: fileURLToPath(dist) },
        bundle: true, write: false, format: 'iife', target: 'esnext',
      })
      html = html.replace(script[0], () => '<script>' + bundled.outputFiles[0].text + '</script>')
    }
    const scripts = '<script src="/board-transfer.js"></script>\n<script>'
    if (!html.includes(scripts)) throw new Error('Missing board transport in ' + name)
    html = html.replace(scripts, () => '<script>\n' + transport)
  }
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

// Vite copies this dev-server asset into dist; both production pages now contain it.
for (const devAsset of ['board-transfer.js', 'config-raw.js', 'config-raw.d.ts']) {
  await rm(new URL(devAsset, dist), { force: true })
}
