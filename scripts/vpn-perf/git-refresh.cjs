// Real Git panel commits in a generated repository, inside lab.sh only.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)

async function main() {
  const fixture = process.env.VPN_FIXTURE
  assert.equal(fs.realpathSync(fixture), fs.realpathSync('.'))
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.equal(execFileSync('ip', ['-o', 'link', 'show'], { encoding: 'utf8' }).trim().split('\n').length, 1)
  const git = (...args) => execFileSync('git', ['-C', fixture, ...args], { encoding: 'utf8' }).trim()
  git('config', 'user.name', 'Bench')
  git('config', 'user.email', 'bench@example.invalid')
  git('commit', '--allow-empty', '-qm', 'fixture')
  const host = '192.0.2.1'
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  const post = async (url, body) => {
    const res = await fetch('http://127.0.0.1:8474' + url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.ok(res.ok, await res.text())
  }
  for (const port of [7701, 7702]) {
    await post('/proxies', { name: String(port), listen: host + ':' + (port + 10), upstream: '127.0.0.1:' + port })
    for (const stream of ['upstream', 'downstream']) {
      await post('/proxies/' + port + '/toxics', { type: 'latency', stream, attributes: { latency: 150 } })
    }
  }
  const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-webgl', '--no-proxy-server'] })
  const samples = []
  try {
    for (let round = 0; round < 4; round++) {
      for (const port of round % 2 ? [7702, 7701] : [7701, 7702]) {
        const message = 'bench-' + port + '-' + round
        fs.writeFileSync(path.join(fixture, 'sample.txt'), message)
        const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
        try {
          await page.goto('http://' + host + ':' + (port + 10))
          await page.locator('[title="Connected"]').waitFor()
          const input = page.locator('.xterm-helper-textarea')
          await input.fill('cd "$VPN_FIXTURE" && printf "FIXTURE_%s\\n" READY')
          await input.press('Enter')
          await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('FIXTURE_READY'))
          await page.getByRole('button', { name: 'Git', exact: true }).click()
          const commit = page.getByRole('button', { name: 'Commit All 1 file', exact: true })
          await commit.waitFor()
          await page.getByPlaceholder(/^Message/).fill(message)
          const since = await page.evaluate(() => performance.now())
          await commit.click()
          await page.getByText('No changes', { exact: true }).waitFor()
          await page.getByText('Commits', { exact: true }).click()
          await page.getByText(message, { exact: true }).waitFor()
          // Chromium may omit the DevTools requestfinished event for streamed
          // fetch bodies. Read completion times from the document's own clock.
          const timing = await page.waitForFunction(since => {
            const paths = ['/stage', '/commit', '/status', '/log']
            const result = {}
            for (const entry of performance.getEntriesByType('resource')) {
              const path = paths.find(k => new URL(entry.name).pathname === '/api/git' + k)
              if (path && entry.startTime >= since && entry.responseEnd) {
                result[path] = { start: entry.startTime, end: entry.responseEnd }
              }
            }
            return paths.every(path => result[path]) && result
          }, since, { timeout: 10000 })
          const times = await timing.jsonValue()
          await timing.dispose()
          assert.equal(git('log', '-1', '--format=%s'), message)
          assert.equal(git('status', '--porcelain'), '')
          assert.ok(times['/commit'].start >= times['/stage'].start)
          samples.push({ port, round, times, ms: Math.max(times['/status'].end, times['/log'].end) - times['/commit'].end })
          fs.writeFileSync(path.join(process.env.VPN_RESULTS, 'refresh.json'), JSON.stringify(samples, null, 2))
        } finally { await page.close() }
      }
    }
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
