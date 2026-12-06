import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('./', import.meta.url))
const dist = join(root, 'dist')

// Node exposes rename but cannot exchange two populated directories. Use the
// native operation when available. An interrupted exchange needs no recovery.
function exchangeDirectories(output) {
  if (!['linux', 'darwin'].includes(process.platform)) return false
  const probe = spawnSync('python3', ['-c', `
import ctypes, os, sys
libc = ctypes.CDLL(None)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    result = libc.renamex_np(a, b, 2)  # RENAME_SWAP
else:
    result = libc.renameat2(-100, a, -100, b, 2)  # AT_FDCWD, RENAME_EXCHANGE
sys.exit(result != 0)
`, output, dist])
  return probe.status === 0
}

// On other filesystems each self-contained page is replaced with one rename.
// The server validates compressed sidecars against the HTML during publication.
function publishFiles(from, to) {
  mkdirSync(to, { recursive: true })
  const entries = readdirSync(from, { withFileTypes: true })
  entries.sort((a, b) => Number(a.name.endsWith('.html')) - Number(b.name.endsWith('.html')))
  for (const entry of entries) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) publishFiles(source, target)
    else renameSync(source, target)
  }
}

const stage = mkdtempSync(join(root, '.dist-build-'))
const output = join(stage, 'out')
try {
  const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: 'inherit' })
  run('vite', ['build', '--outDir', output])
  run('tailwindcss', ['-i', 'src/styles/goal-board.css', '-o', join(output, 'goal-board-mobile.css'),
    '--content', 'public/goal-board.html', '--minify'])
  run(process.execPath, ['precompress.mjs', output])

  const previous = lstatSync(dist, { throwIfNoEntry: false })
  if (previous?.isDirectory()) chmodSync(output, previous.mode & 0o7777)
  try {
    renameSync(output, dist)
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM'].includes(error.code)) throw error
    if (!lstatSync(dist).isDirectory() || existsSync(join(dist, '.git')) || !exchangeDirectories(output)) {
      publishFiles(output, dist)
    }
  }
} finally {
  rmSync(stage, { recursive: true, force: true })
}
