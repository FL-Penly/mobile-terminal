// Run through lab.sh with two real services and an isolated tmux server.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync, spawn } = require('node:child_process')
const { once } = require('node:events')
const { createInterface } = require('node:readline')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { host, proxy } = require('./user-config.cjs')

const profile = process.argv[2] ?? 'P2'
const rounds = Number(process.argv[3] ?? 2)
const tmuxArgs = ['-L', 'mtbench']
const tmux = (...args) => execFileSync('tmux', [...tmuxArgs, ...args], { encoding: 'utf8' }).trim()
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const key = 'ttyd_last_tmux_session'
const home = 'restore-home'
const target = 'restore target + 测试'

async function selectDefault(name) {
  for (let i = 0; i < 100 && tmux('list-clients', '-F', '#{client_tty}'); i++) await wait(50)
  assert.equal(tmux('list-clients', '-F', '#{client_tty}'), '')
  const child = spawn('tmux', [...tmuxArgs, '-C', 'attach', '-t', '=' + name], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })
  const timer = setTimeout(() => child.kill(), 5000)
  try {
    for await (const line of lines) {
      if (line.startsWith('%session-changed')) {
        child.stdin.end('detach-client\n')
        break
      }
    }
    assert.equal((await exited)[0], 0)
    assert.equal(tmux('display-message', '-p', '#{session_name}'), name)
  } finally {
    clearTimeout(timer)
    lines.close()
    if (child.exitCode === null) child.kill()
  }
}

async function trial(browser, port, scenario) {
  const wanted = scenario === 'missing' ? 'restore-prefix' : target
  const first = scenario === 'already' ? target : home
  const expected = scenario === 'missing' ? home : target
  const marker = expected === home ? 'RESTORE-A!' : 'RESTORE-B!'
  await selectDefault(first)
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  try {
    const lookups = []
    let confirmation = null
    let firstOutput = false
    let confirmedBeforeOutput = false
    let switches = 0
    page.on('request', req => { if (new URL(req.url()).pathname === '/api/tmux/switch') switches++ })
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      if (!Buffer.isBuffer(payload)) return
      if (payload[0] === 48 || payload[0] === 53) firstOutput = true
      if (payload[0] !== 52) return
      const control = JSON.parse(payload.subarray(1).toString())
      if (control.type === 'tmux-restore') {
        confirmation = control.exists
        confirmedBeforeOutput = !firstOutput
      }
    }))
    page.on('response', res => {
      const url = new URL(res.url())
      if (url.pathname === '/api/tmux/list' && url.searchParams.has('client_tty')) lookups.push(res)
    })
    await page.addInitScript(({ key, wanted }) => {
      sessionStorage.setItem(key, wanted)
      window.seen = {}
      new MutationObserver(() => {
        const text = document.querySelector('.xterm-rows')?.textContent ?? ''
        for (const marker of ['RESTORE-A!', 'RESTORE-B!']) {
          if (text.includes(marker)) window.seen[marker] ??= performance.now()
        }
      }).observe(document, { subtree: true, childList: true, characterData: true })
    }, { key, wanted })
    await page.goto('http://' + host + ':' + (port + 10) + '/')
    assert.equal(await page.evaluate(() => isSecureContext), false)
    await page.waitForFunction(marker => window.seen[marker], marker)
    await page.waitForFunction(({ key, wanted, missing }) => sessionStorage.getItem(key) === (missing ? null : wanted), { key, wanted, missing: scenario === 'missing' })
    // The missing-session test observes completion through storage. For the
    // other cases wait for the visible current-session label before inspecting responses.
    await page.getByRole('button', { name: 'Open sessions sidebar' }).filter({ hasText: expected }).waitFor()
    assert.equal(tmux('list-clients', '-F', '#{client_session}'), expected)
    const seen = await page.evaluate(() => window.seen)
    if (port === 7702 && scenario === 'switch') assert.equal(seen['RESTORE-A!'], undefined)
    const reads = []
    for (const res of lookups) {
      const data = await res.json().catch(() => null)
      if (!data) { reads.push({ incomplete: true }); continue }
      const bytes = (await res.request().sizes()).responseBodySize
      reads.push({ bytes, current: data.currentSession, exists: data.sessionExists ?? data.sessions.some(s => s.name === wanted), count: data.sessions?.length })
    }
    if (port === 7702) {
      assert.equal(confirmation, scenario !== 'missing')
      assert.equal(confirmedBeforeOutput, true)
      assert.equal(switches, 0)
      assert.equal(lookups.length, 0)
    }
    return { port, scenario, targetReadableMs: seen[marker], seen, reads, switches, confirmation, confirmedBeforeOutput }
  } finally { await page.close() }
}

async function main() {
  assert.equal(process.env.RUST_TERMINAL_TMUX_SOCKET, 'mtbench')
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.deepEqual(JSON.parse(execFileSync('ip', ['-json', 'link', 'show'])).map(x => x.ifname), ['lo'])
  assert.ok(['LAN', 'P2'].includes(profile) && Number.isInteger(rounds) && rounds > 0 && rounds <= 10)
  for (let i = 0; i < 24; i++) tmux('new-session', '-d', '-s', 'restore-prefix-' + i, 'sleep 3600')
  tmux('new-session', '-d', '-s', home, "printf 'RESTORE-A!\\n'; exec sleep 3600")
  tmux('new-session', '-d', '-s', target, "printf 'RESTORE-B!\\n'; exec sleep 3600")
  // Measure page/PTY reconnect against an already-discovered server on both
  // sides. A server's first scan can precede creation of the fixture.
  for (const port of [7701, 7702]) {
    let ready = false
    for (let i = 0; i < 100; i++) {
      const data = await (await fetch('http://127.0.0.1:' + port + '/api/tmux/list')).json()
      if (data.sessions.some(s => s.name === target)) { ready = true; break }
      await wait(100)
    }
    assert.ok(ready)
  }
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  for (const port of [7701, 7702]) await proxy(port, profile)
  const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-webgl', '--no-proxy-server'] })
  const samples = []
  try {
    for (let i = 0; i < rounds; i++) {
      for (const scenario of ['switch', 'already', 'missing']) {
        for (const port of (i % 2 ? [7702, 7701] : [7701, 7702])) samples.push(await trial(browser, port, scenario))
      }
    }
  } finally {
    fs.writeFileSync(path.join(process.env.VPN_RESULTS, 'tmux-restore.json'), JSON.stringify({ profile, samples }, null, 2))
    await browser.close()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
