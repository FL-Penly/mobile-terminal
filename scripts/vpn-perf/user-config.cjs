// Run through lab.sh. All writes target its generated HOME and a synthetic library.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)

const results = process.env.VPN_RESULTS
const file = path.join(process.env.HOME, '.vibeterm.json')
const host = '192.0.2.3'
const rows = []
const command = { label: 'LAB COMMAND', cmd: 'true', autoEnter: false }

function createFixture() {
  const groups = Array.from({ length: 11 }, (_, i) => ({
    id: 'g' + i, label: 'Group ' + i,
    presets: Array.from({ length: i ? 5 : 30 }, (_, j) => ({
      label: 'Template ' + j,
      text: Array.from({ length: 74 }, (_, k) =>
        '保留换行、中文及 emoji 🧪 / check record ' +
        crypto.createHash('sha256').update(`${i}/${j}/${k}`).digest('base64')).join('\n'),
    })),
  }))
  return { commands: [command], activePresetGroupId: 'g0', presets: groups[0].presets, presetGroups: groups }
}

// One uplink and one downlink shared by HTTP and WebSocket traffic. Only
// the client-facing proxy ports are shaped; core and server RPCs stay local.
function limitSharedLink() {
  const tc = (...args) => execFileSync('/usr/sbin/tc', args)
  execFileSync('ip', ['link', 'set', 'dev', 'lo', 'mtu', '1500'])
  tc('qdisc', 'add', 'dev', 'lo', 'root', 'handle', '1:', 'htb')
  for (const [direction, id] of [['dst_port', '1:1'], ['src_port', '1:2']]) {
    tc('class', 'add', 'dev', 'lo', 'parent', '1:', 'classid', id, 'htb', 'rate', '262144bit')
    tc('qdisc', 'add', 'dev', 'lo', 'parent', id, 'fq_codel')
    for (const port of ['7711', '7712']) {
      tc('filter', 'add', 'dev', 'lo', 'parent', '1:', 'protocol', 'ip', 'prio', '1',
        'flower', 'ip_proto', 'tcp', direction, port, 'classid', id)
    }
  }
}

async function proxy(port, profile) {
  const post = async (route, body) => {
    const r = await fetch('http://127.0.0.1:8474' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.ok(r.ok, await r.text())
  }
  await post('/proxies', { name: String(port), listen: host + ':' + (port + 10), upstream: '127.0.0.1:' + port })
  if (profile === 'LAN') return
  for (const stream of ['upstream', 'downstream']) {
    const limits = [['latency', { latency: 400 }]]
    if (profile === 'P2') limits.push(['bandwidth', { rate: 32 }])
    for (const [type, attributes] of limits) {
      await post('/proxies/' + port + '/toxics', { type, stream, attributes })
    }
  }
}

async function main() {
  const profile = process.argv[2] || 'P2'
  assert.ok(['LAN', 'P2', 'P2-shared'].includes(profile))
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.equal(fs.realpathSync(process.env.HOME), fs.realpathSync(path.join(results, 'home')))
  assert.equal(execFileSync('ip', ['-o', 'link', 'show'], { encoding: 'utf8' }).trim().split('\n').length, 1)
  assert.ok(!fs.existsSync(file))
  const fixture = createFixture()
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  if (profile === 'P2-shared') limitSharedLink()
  for (const port of [7701, 7702]) await proxy(port, profile)
  const pane = JSON.parse(execFileSync('hc', ['run', '--bg', 'sleep 600'])).address
  const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-webgl', '--no-proxy-server'] })
  try {
    for (const port of [7701, 7702, 7702, 7701]) {
      fs.writeFileSync(file, JSON.stringify(fixture))
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
      const requests = []
      const isConfig = url => new URL(url).pathname === '/api/user-config'
      const start = Date.now()
      page.on('request', req => {
        if (isConfig(req.url())) requests.push({ t: Date.now()-start, method: req.method(), requestEncoding: req.headers()['content-encoding'] })
      })
      page.on('requestfailed', req => { if (isConfig(req.url())) requests.push({ t: Date.now()-start, failed: req.failure().errorText }) })
      const row = { port, profile, requests }
      try {
        await page.goto('http://' + host + ':' + (port + 10))
        await page.locator('[title="Connected"]').waitFor()
        await page.getByRole('button', { name: 'Commands', exact: true }).click()
        const loaded = page.getByText(command.label, { exact: true })
        let expired = false
        try { await loaded.waitFor({ timeout: 30000 }) } catch (error) {
          if (profile === 'LAN' || port !== 7701 || !requests.some(r => r.failed)) throw error
          expired = true
        }
        if (expired) {
          row.readyMs = null
        } else {
          row.readyMs = Date.now()-start
          const refresh = page.waitForResponse(res => isConfig(res.url()))
          await page.evaluate(p => { window.location.hash = 'mux=herdr&pane=' + p }, pane)
          const response = await refresh
          row.reloadStatus = response.status()
          if (port === 7702) assert.equal(response.status(), 304)
          await page.getByRole('button', { name: 'Commands', exact: true }).click()
          await loaded.waitFor()
          await page.getByRole('button', { name: '+', exact: true }).click()
          await page.getByPlaceholder('Label', { exact: true }).fill('LAB ADDED')
          const saved = page.waitForResponse(res => isConfig(res.url()) && ['POST', 'PATCH'].includes(res.request().method()), { timeout: 60000 })
          const saveStart = Date.now()
          await page.getByRole('button', { name: 'Add', exact: true }).click()
          const reply = await saved
          await reply.finished()
          assert.equal(reply.status(), 200)
          row.saveMs = Date.now()-saveStart
          row.saveMethod = reply.request().method()
          row.saveBytes = reply.request().postDataBuffer().length
          if (port === 7702) assert.equal(row.saveMethod, 'PATCH')
          assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
            ...fixture, commands: [command, { label: 'LAB ADDED', cmd: 'LAB ADDED', autoEnter: true }],
          })
          if (process.argv[3] === 'after-save') {
            const nextRead = page.waitForResponse(res => isConfig(res.url()) && res.request().method() === 'GET')
            const switched = Date.now()
            await page.evaluate(() => { window.location.hash = '' })
            const next = await nextRead
            row.postSaveStatus = next.status()
            const length = next.headers()['content-length']
            row.postSaveBodyBytes = next.status() === 304 ? 0 : length === undefined ? null : Number(length)
            if (reply.headers()['vibeterm-config-etag']) assert.equal(next.status(), 304)
            await page.getByRole('button', { name: 'Commands', exact: true }).click()
            await page.getByText('LAB ADDED', { exact: true }).waitFor()
            row.postSaveCommandsMs = Date.now() - switched
            await page.getByRole('button', { name: 'Text input', exact: true }).click()
            await page.getByText(fixture.presetGroups[0].label, { exact: true }).waitFor()
            row.postSaveTemplatesMs = Date.now() - switched
          }
        }
        rows.push(row)
        fs.writeFileSync(path.join(results, 'config.json'), JSON.stringify(rows, null, 2))
      } finally { await page.close() }
    }
    if (profile === 'P2-shared') {
      const stats = execFileSync('/usr/sbin/tc', ['-s', 'class', 'show', 'dev', 'lo'], { encoding: 'utf8' })
      assert.equal([...stats.matchAll(/Sent ([1-9][0-9]*) bytes/g)].length, 2)
      fs.writeFileSync(path.join(results, 'link.txt'), stats)
    }
  } finally { await browser.close() }
}

module.exports = { host, createFixture, limitSharedLink, proxy }
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1 })
