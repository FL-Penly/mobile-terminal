// Run under lab.sh with a real foreground application that acknowledges a key.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { host, proxy } = require('./user-config.cjs')

const profile = process.argv[2] ?? 'LAN'
const rounds = Number(process.argv[3] ?? 8)
const session = 'attach test '
const results = process.env.VPN_RESULTS
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const tmux = (...args) => execFileSync('tmux', ['-L', 'mtbench', ...args], { encoding: 'utf8' })
const keys = 'abcdefghijklmnopqrstuvwxyz'

async function sample(browser, port, index) {
  for (let i = 0; i < 100 && tmux('list-clients', '-F', '#{client_tty}'); i++) await wait(20)
  assert.equal(tmux('list-clients', '-F', '#{client_tty}'), '')
  const key = keys[index % keys.length]
  const marker = 'REMOTE-' + Buffer.from(key).toString('hex') + '!'
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  try {
    await page.exposeFunction('pressTestKey', () => page.keyboard.press(key))
    await page.addInitScript(({ session, marker }) => {
      sessionStorage.setItem('ttyd_last_tmux_session', session)
      const times = window.attachSample = {}
      document.addEventListener('keydown', event => {
        if (event.isTrusted) times.key = performance.now()
      }, { capture: true })
      new MutationObserver(() => {
        const text = document.querySelector('.xterm-rows')?.textContent ?? ''
        if (!times.body && text.includes('ATTACH-READY')) {
          times.body = performance.now()
          document.querySelector('.xterm-helper-textarea').focus()
          window.pressTestKey().catch(error => { times.error = String(error) })
        }
        if (times.key && !times.ack && text.includes(marker)) times.ack = performance.now()
      }).observe(document, { childList: true, subtree: true, characterData: true })
    }, { session, marker })
    await page.goto('http://' + host + ':' + (port + 10), { waitUntil: 'commit' })
    await page.waitForFunction(() => window.attachSample.ack || window.attachSample.error)
    const timing = await page.evaluate(() => ({ ...window.attachSample, secure: window.isSecureContext }))
    assert.equal(timing.secure, false)
    assert.equal(timing.error, undefined)
    assert.ok(timing.body <= timing.key && timing.key <= timing.ack)
    assert.equal(tmux('list-clients', '-F', '#{client_session}'), session + '\n')
    return { port, readableMs: timing.body, firstKeyAcknowledgedMs: timing.ack, keyToAckMs: timing.ack - timing.key }
  } finally {
    await page.close()
  }
}

async function main() {
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.equal(process.env.RUST_TERMINAL_TMUX_SOCKET, 'mtbench')
  assert.deepEqual(JSON.parse(execFileSync('ip', ['-json', 'link', 'show'])).map(i => i.ifname), ['lo'])
  assert.ok(['LAN', 'P2'].includes(profile) && Number.isInteger(rounds) && rounds > 0 && rounds <= 100)
  const program = path.join(results, 'echo-key.py')
  fs.writeFileSync(program, [
    'import os, tty',
    'tty.setraw(0)',
    'os.write(1, b"\\x1b[2J\\x1b[HATTACH-READY")',
    'while key := os.read(0, 1):',
    '    os.write(1, b"\\x1b[2;1H\\x1b[2KREMOTE-" + key.hex().encode() + b"!")',
  ].join('\n'))
  tmux('new-session', '-d', '-s', session, 'python3', program)
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  for (const port of [7701, 7702]) {
    let discovered = false
    for (let i = 0; i < 120; i++) {
      const reply = await (await fetch('http://127.0.0.1:' + port + '/api/tmux/list')).json()
      if (reply.sessions.some(row => row.name === session)) { discovered = true; break }
      await wait(100)
    }
    assert.ok(discovered)
    await proxy(port, profile)
  }

  const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-webgl', '--no-proxy-server'] })
  const samples = []
  let index = 0
  try {
    for (let pair = -1; pair < rounds; pair++) {
      for (const port of (pair % 2 ? [7702, 7701] : [7701, 7702])) {
        const row = await sample(browser, port, index++)
        if (pair >= 0) samples.push({ pair, ...row })
      }
    }
  } finally {
    fs.writeFileSync(path.join(results, 'tmux-attach.json'), JSON.stringify({ profile, samples }, null, 2))
    await browser.close()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
