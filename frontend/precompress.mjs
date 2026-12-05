// The checksum binds both representations. A server serving a directory while
// it is being rebuilt can fall back to gzip until the pair is complete.
import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { brotliCompressSync } from 'node:zlib'

const dist = new URL('./dist/', import.meta.url)
const raw = await readFile(new URL('index.html', dist))
const br = brotliCompressSync(raw)
const checksum = createHash('sha256').update(raw).update(br).digest('hex')
for (const [name, contents] of [['index.html.br', br], ['index.html.br.sha256', checksum]]) {
  const temporary = new URL(name + '.tmp', dist)
  await writeFile(temporary, contents)
  await rename(temporary, new URL(name, dist))
}
