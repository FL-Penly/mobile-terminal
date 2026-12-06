// Run through lab.sh with a private core, network and Git repository.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { host, proxy } = require('./user-config.cjs')

const [profile = 'P2', countArg = '1200', roundsArg = '3'] = process.argv.slice(2)
const count = Number(countArg)
const rounds = Number(roundsArg)
const samples = []
const dir = 'src/shared/mobile/components/terminal/renderer/utils'
const file = i => dir + '/format-panel-' + String(i).padStart(5, '0') + '.ts'

async function openPanel(browser, port) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  page.setDefaultTimeout(60000)
  await page.goto('http://' + host + ':' + (port + 10))
  assert.equal(await page.evaluate(() => isSecureContext), false)
  await page.getByTitle('Connected', { exact: true }).waitFor()
  const input = page.locator('.xterm-helper-textarea')
  await input.fill('cd "$VPN_FIXTURE" && printf "REVIEW_%s\\n" READY')
  await input.press('Enter')
  await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('REVIEW_READY'))
  await page.getByRole('button', { name: 'Git', exact: true }).click()
  await page.getByText(path.basename(file(count - 1)), { exact: true }).waitFor({ state: 'attached' })
  return page
}

async function review(page, port) {
  await page.bringToFront()
  await page.evaluate(() => {
    window.reviewPaint = new Promise(resolve => {
      document.addEventListener('click', () => {
        const start = performance.now()
        const observer = new MutationObserver(() => {
          if (!document.querySelector('[id^="review-file-"]')) return
          observer.disconnect()
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)))
        })
        observer.observe(document.body, { childList: true, subtree: true })
      }, { capture: true, once: true })
    })
  })
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/git/batch-file-diff')
  await page.getByRole('button', { name: 'Review All', exact: true }).click()
  const res = await response
  assert.equal(res.status(), 200)
  const rows = page.locator('[id^="review-file-"]')
  await rows.first().waitFor()
  const readyMs = await page.evaluate(() => window.reviewPaint)
  assert.equal(await rows.count(), count)
  const result = await res.body()
  const parsed = JSON.parse(result)
  assert.equal(Object.keys(parsed).length, count)
  for (let i = 0; i < count; i++) assert.equal(parsed[file(i)].additions, 1)
  const request = res.request()
  const encoding = (await request.headerValue('content-encoding')) ?? 'identity'
  const bytes = Number(await request.headerValue('content-length'))
  assert.ok(bytes > 0)
  await rows.first().locator('button').first().click()
  await rows.first().getByText(/^review fixture \d+$/).waitFor()
  await page.getByTitle('Back', { exact: true }).click()
  return { port, readyMs, bytes, encoding, sha256: createHash('sha256').update(result).digest('hex') }
}

async function main() {
  assert.ok(['P2', 'LAN'].includes(profile))
  assert.ok(Number.isInteger(count) && count >= 2 && count <= 2000)
  assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 20)
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.equal(fs.realpathSync(process.env.VPN_FIXTURE), fs.realpathSync('.'))
  assert.deepEqual(JSON.parse(execFileSync('ip', ['-json', 'link', 'show'])).map(x => x.ifname), ['lo'])
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(dir + '/.keep', '')
  execFileSync('git', ['add', dir + '/.keep'])
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'track fixture directory'])
  for (let i = 0; i < count; i++) fs.writeFileSync(file(i), 'review fixture ' + i + '\n')
  execFileSync('git', ['add', '--', file(0)])
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  for (const port of [7701, 7702]) await proxy(port, profile)
  const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--no-proxy-server', '--disable-webgl'] })
  try {
    const pages = new Map()
    for (const port of [7701, 7702]) pages.set(port, await openPanel(browser, port))
    for (let i = 0; i < rounds; i++) {
      for (const port of (i % 2 ? [7702, 7701] : [7701, 7702])) {
        const row = await review(pages.get(port), port)
        if (samples.length) assert.equal(row.sha256, samples[0].sha256)
        samples.push(row)
      }
    }
  } finally {
    await browser.close()
    fs.writeFileSync(path.join(process.env.VPN_RESULTS, 'review.json'), JSON.stringify({ profile, count, rounds, samples }, null, 2))
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
