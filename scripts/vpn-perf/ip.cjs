// Run with lab.sh inside its private network, core and filesystem.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)

const [profile = 'P2', links = 'query', count = '3', cpu = '1'] = process.argv.slice(2)
const cpuRate = Number(cpu)
assert.ok(Number.isFinite(cpuRate) && cpuRate >= 1)
const rounds = Number(count)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0)
const profiles = { LAN: [0, 0], P0: [25, 0], P1: [150, 128], P2: [400, 32] }
assert.ok(Object.hasOwn(profiles, profile))
assert.ok(['query', 'fragment', 'fragment-candidate'].includes(links))
assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
assert.equal(execFileSync('ip', ['-o', 'link', 'show'], { encoding: 'utf8' }).trim().split('\n').length, 1)
const host = '192.0.2.1'
const results = process.env.VPN_RESULTS
const samples = []

async function post(route, body) {
  const response = await fetch('http://127.0.0.1:8474' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) throw Error(await response.text())
}

async function shape(port) {
  const [latency, rate] = profiles[profile]
  const name = 'ip' + port
  await post('/proxies', { name, listen: host + ':' + (port + 10), upstream: '127.0.0.1:' + port })
  for (const stream of ['upstream', 'downstream']) {
    if (latency) await post('/proxies/' + name + '/toxics', { type: 'latency', stream, attributes: { latency, jitter: 0 } })
    if (rate) await post('/proxies/' + name + '/toxics', { type: 'bandwidth', stream, attributes: { rate } })
  }
}

const hc = (...args) => JSON.parse(execFileSync('hc', args, { encoding: 'utf8' }))
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const mobile = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }

async function emulateCpu(page) {
  if (cpuRate === 1) return
  const session = await page.context().newCDPSession(page)
  await session.send('Emulation.setCPUThrottlingRate', { rate: cpuRate })
}

async function visit(page, round, port, action, pane, key) {
  const fragment = links === 'fragment' || (links === 'fragment-candidate' && port === 7702)
  const prefix = fragment ? '#mux=herdr&pane=' : '?mux=herdr&pane='
  const url = 'http://' + host + ':' + (port + 10) + '/' + (pane ? prefix + pane.address : '')
  const start = Date.now()
  const response = action === 'reload' ? await page.reload() : await page.goto(url)
  await page.waitForFunction(label => {
    const screen = document.querySelector('.xterm-rows')?.textContent.trim()
    return label ? screen?.includes('LAB READY ' + label) : Boolean(screen && !screen.includes('LAB READY'))
  }, pane?.label ?? '')
  const readable = Date.now() - start
  const input = page.locator('.xterm-helper-textarea')
  let expected
  if (pane) {
    await input.press(key)
    expected = 'ACK-' + key + '!'
  } else {
    await input.fill("printf 'REPLY_%s\\n' 'from-shell'")
    await input.press('Enter')
    expected = 'REPLY_from-shell'
  }
  await page.waitForFunction(needle => document.querySelector('.xterm-rows')?.textContent.includes(needle), expected, { polling: 10 })
  const usable = Date.now() - start
  if (pane) assert.match(fs.readFileSync(pane.journal, 'utf8'), new RegExp('^' + key + ' ', 'm'))
  const timing = await page.evaluate(() => {
    if (isSecureContext || 'serviceWorker' in navigator) throw Error('Expected non-secure HTTP')
    return window.vibetermStartup()
  })
  if (response) assert.equal(response.headers()['content-encoding'], 'gzip')
  else assert.ok(fragment && (action === 'other-pane' || action === 'pane-to-shell'))
  samples.push({ round, port, action, readable, usable, documentRequest: Boolean(response), timing })
  fs.writeFileSync(path.join(results, 'ip.json'), JSON.stringify(samples, null, 2))
}

async function trial(browser, round, port) {
  const panes = []
  const context = await browser.newContext(mobile)
  const errors = []
  context.on('page', page => page.on('pageerror', error => errors.push(String(error))))
  try {
    for (let i = 0; i < 2; i++) {
      const journal = path.join(results, `pane-${round}-${port}-${i}.log`)
      const script = path.join(__dirname, 'workload.py')
      const label = `r${round}p${port}i${i}`
      const { address } = hc('run', '--bg', `python3 ${shellQuote(script)} ${shellQuote(journal)} --history 2200 --label ${label}`)
      panes.push({ address, journal, label })
    }
    const page = await context.newPage()
    await emulateCpu(page)
    await visit(page, round, port, 'cold', panes[0], 'a')
    await visit(page, round, port, 'reload', panes[0], 'b')
    await visit(page, round, port, 'other-pane', panes[1], 'c')
    await visit(page, round, port, 'pane-to-shell')
    const fresh = await browser.newPage(mobile)
    try {
      await emulateCpu(fresh)
      fresh.on('pageerror', error => errors.push(String(error)))
      await visit(fresh, round, port, 'cold-shell')
    } finally { await fresh.close() }
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
    for (const pane of panes) hc('kill', pane.address)
  }
}

async function main() {
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  await shape(7701)
  await shape(7702)
  const browser = await chromium.launch({
    executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-webgl', '--no-proxy-server'],
  })
  try {
    for (let round = 0; round < rounds; round++) {
      for (const port of round % 2 ? [7702, 7701] : [7701, 7702]) await trial(browser, round, port)
    }
  } finally { await browser.close() }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
