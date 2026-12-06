// Run through lab.sh. Scroll a real Vim pane with Chromium's native touch input.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { host, proxy } = require('./user-config.cjs')

const profile = process.argv[2] ?? 'P2'
const mux = process.argv[3] ?? 'herdr'
const pairs = Number(process.argv[4] ?? 2)
const gestures = [
  [.85, .72, .58, .44, .30, .17],
  [.72, .70, .68, .66, .64, .62, .60, .58, .56],
  [.30, .38, .46, .54, .62, .70, .78],
]
const hc = (...args) => execFileSync('hc', args, { encoding: 'utf8' })
const results = process.env.VPN_RESULTS

async function position(page, filename) {
  fs.rmSync(filename, { force: true })
  await page.keyboard.type('gq')
  for (let i = 0; i < 200; i++) {
    if (fs.existsSync(filename)) {
      const data = fs.readFileSync(filename, 'utf8').trim()
      if (/^\d+\n\d+\n\d+$/.test(data)) return data.split('\n').map(Number)
    }
    await page.waitForTimeout(25)
  }
  throw Error('Vim did not report its viewport')
}

async function trial(browser, port) {
  const snapshot = '/tmp/vim-touch-position'
  const command = 'exec vim -N -u /tmp/vim-touch-rc -i NONE -n /tmp/vim-touch-lines'
  const tmux = (...args) => execFileSync('tmux', ['-L', 'mtbench', ...args])
  const pane = mux === 'herdr' ? JSON.parse(hc('run', '--bg', command)).address : null
  if (!pane) tmux('new-session', '-d', '-s', 'touch-vim', command, ';', 'set-option', '-s', 'exit-empty', 'off')
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  try {
    const frames = []
    page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
      if (Buffer.isBuffer(payload) && payload[0] === 48 && payload[1] === 27) frames.push(payload.subarray(1))
    }))
    const target = pane ? 'mux=herdr&pane=' + encodeURIComponent(pane) : 'mux=tmux'
    await page.goto('http://' + host + ':' + (port + 10) + '/?' + target)
    assert.equal(await page.evaluate(() => isSecureContext), false)
    await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('ROW-200!'))
    await page.locator('.xterm-helper-textarea').focus()
    const initial = await position(page, snapshot)
    assert.equal(initial[0], 200)
    const cd = await page.context().newCDPSession(page)
    const rect = await page.locator('.xterm-screen').boundingBox()
    const point = y => ({ x: Math.round(rect.x + rect.width * .4), y: Math.round(rect.y + rect.height * y), id: 1 })
    const samples = []
    for (const [start, ...steps] of gestures) {
      const frameStart = frames.length
      await page.evaluate(() => {
        const rows = document.querySelector('.xterm-rows')
        const times = new Map()
        let started, lastMove, firstChanged
        const original = rows.firstElementChild?.textContent
        const moved = () => { lastMove = performance.now() }
        function mark() {
          const row = rows.firstElementChild?.textContent.match(/ROW-(\d+)!/)
          if (row) {
            const now = performance.now()
            if (firstChanged === undefined && rows.firstElementChild.textContent !== original) firstChanged = now
            if (!times.has(Number(row[1]))) times.set(Number(row[1]), now)
          }
        }
        const observer = new MutationObserver(mark)
        rows.parentElement.addEventListener('touchstart', () => {
          started = performance.now()
          document.addEventListener('touchmove', moved, true)
          observer.observe(rows, { subtree: true, childList: true, characterData: true })
        }, { capture: true, once: true })
        window.readWheelTime = top => {
          if (!times.has(top)) return null
          observer.disconnect()
          document.removeEventListener('touchmove', moved, true)
          return { visibleMs: times.get(top) - started, firstChangedMs: firstChanged - started, lastMoveToVisibleMs: times.get(top) - lastMove }
        }
      })
      await cd.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(start)] })
      for (const y of steps) await cd.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(y)] })
      await cd.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      const pos = await position(page, snapshot)
      const times = await (await page.waitForFunction(top => window.readWheelTime(top), pos[0])).jsonValue()
      const moved = frames.slice(frameStart)
      const bytes = Buffer.concat(moved)
      assert.ok(moved.length > 0)
      assert.match(bytes.toString(), /^(?:\x1b\[<6[45];\d+;\d+M)+$/)
      samples.push({ position: pos, frames: moved.length, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), ...times })
    }
    assert.ok(samples[0].position[0] > initial[0])
    assert.ok(samples[1].position[0] > samples[0].position[0])
    assert.ok(samples[2].position[0] < samples[1].position[0])
    return { port, initial, samples }
  } finally {
    await page.close()
    if (pane) hc('kill', pane)
    else tmux('kill-session', '-t', 'touch-vim')
  }
}

async function main() {
  assert.ok(['P2', 'LAN'].includes(profile))
  assert.ok(['herdr', 'tmux'].includes(mux))
  assert.ok(Number.isInteger(pairs) && pairs >= 1 && pairs <= 20)
  assert.equal(process.env.RUST_TERMINAL_TMUX_SOCKET, 'mtbench')
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.deepEqual(JSON.parse(execFileSync('ip', ['-json', 'link', 'show'])).map(x => x.ifname), ['lo'])
  fs.writeFileSync('/tmp/vim-touch-lines', Array.from({ length: 600 }, (_, i) => 'ROW-' + (i + 1) + '!').join('\n') + '\n')
  fs.writeFileSync('/tmp/vim-touch-rc', [
    'set nocompatible mouse=a ttymouse=sgr noswapfile noundofile nowrap noruler laststatus=0',
    'nnoremap gq <Cmd>call writefile([string(line("w0")),string(line(".")),string(line("w$"))], "/tmp/vim-touch-position")<CR>',
    'autocmd VimEnter * normal! 200Gzt',
  ].join('\n') + '\n')
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  for (const port of [7701, 7702]) await proxy(port, profile)
  const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-webgl', '--no-proxy-server'] })
  const rows = []
  try {
    const order = Array.from({ length: pairs }, (_, i) => i % 2 ? [7702, 7701] : [7701, 7702]).flat()
    for (const port of order) {
      const row = await trial(browser, port)
      for (const [i, sample] of row.samples.entries()) {
        if (!rows.length) continue
        assert.equal(sample.sha256, rows[0].samples[i].sha256)
        assert.deepEqual(sample.position, rows[0].samples[i].position)
      }
      rows.push(row)
    }
  } finally {
    await browser.close()
    fs.writeFileSync(path.join(results, 'touch-wheel.json'), JSON.stringify({ profile, mux, rows }, null, 2))
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
