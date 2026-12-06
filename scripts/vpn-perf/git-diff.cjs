// Run in a fresh lab.sh namespace. Arguments: 7701|7702 LAN|P2 medium|large|wide [--check-cancel]
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { host, proxy } = require('./user-config.cjs')

const [portArg, profile = 'P2', size = 'medium', option] = process.argv.slice(2)
const port = Number(portArg)
const results = { port, profile, size, actions: [], requests: [] }
const file = path.join(process.env.VPN_RESULTS, 'git-diff.json')
const save = () => fs.writeFileSync(file, JSON.stringify(results, null, 2))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
const digest = data => createHash('sha256').update(data).digest('hex')
const rows = (n, line) => Array.from({ length: n }, (_, i) => line(i)).join('\n') + '\n'

function makeFixture() {
  const oldText = rows(72, i => 'unchanged α 🧪 ' + i)
  const stagedText = oldText.replace('unchanged α 🧪 2\n', 'EDIT-FIRST ®\n')
  const changedText = stagedText.replace('unchanged α 🧪 62\n', 'EDIT-SECOND 😀\n')
  const n = size === 'medium' ? 3500 : 5800
  function bulkLine(version, index) {
    if (size === 'medium') return `fixture ${version} line ${index} 中文`
    const value = version + index
    const hash = createHash(size === 'wide' ? 'sha512' : 'sha256').update(value).digest('base64')
    const suffix = size === 'wide' ? createHash('sha256').update(index + 'extra' + version).digest('base64') : ''
    return version + ' ' + hash + suffix
  }
  function write(version, alpha, label) {
    fs.writeFileSync('alpha.txt', alpha)
    fs.writeFileSync('bulk.txt', rows(n, i => bulkLine(version, i)))
    fs.writeFileSync('third.txt', rows(350, i => 'build status ' + label + ' ' + i))
  }
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  write('old', oldText, 'before')
  git('add', '.')
  git('commit', '-qm', 'generated fixture')
  write('new', changedText, 'now')
  return { oldText, stagedText, changedText, n, last: bulkLine('new', n - 1), lastCommitted: bulkLine('old', n - 1) }
}

async function trackDownloads(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const active = new Map()
  cdp.on('Network.requestWillBeSent', event => {
    const url = new URL(event.request.url)
    if (!/^\/api\/git\/(file-diff|batch-file-diff|commit-diff)$/.test(url.pathname)) return
    const sample = { path: url.pathname, start: Date.now(), chunks: 0 }
    active.set(event.requestId, sample)
    results.requests.push(sample)
  })
  cdp.on('Network.responseReceived', event => {
    const sample = active.get(event.requestId)
    if (!sample) return
    const encoding = Object.entries(event.response.headers).find(([name]) => name.toLowerCase() === 'content-encoding')
    sample.encoding = encoding?.[1] ?? 'identity'
  })
  cdp.on('Network.dataReceived', event => {
    const sample = active.get(event.requestId)
    if (!sample) return
    sample.chunks++
    sample.lastDataMs = Date.now() - sample.start
  })
  cdp.on('Network.loadingFailed', event => {
    const sample = active.get(event.requestId)
    if (sample) Object.assign(sample, { error: event.errorText, failedMs: Date.now() - sample.start })
  })
}

async function checkHunks(page, fixture) {
  const file = page.getByText('alpha.txt', { exact: true })
  await file.click()
  await page.getByText('EDIT-SECOND 😀', { exact: true }).waitFor({ state: 'attached' })
  const stage = page.locator('tbody').getByRole('button', { name: 'Stage', exact: true })
  assert.equal(await stage.count(), 2)
  const apply = async button => {
    const request = page.waitForResponse(r => new URL(r.url()).pathname === '/api/git/stage-hunk')
    await button.click()
    assert.equal((await request).status(), 200)
  }
  await apply(stage.first())
  assert.equal(git('show', ':alpha.txt'), fixture.stagedText)
  assert.equal(fs.readFileSync('alpha.txt', 'utf8'), fixture.changedText)
  await file.nth(1).waitFor()
  await file.first().click()
  await apply(page.locator('tbody').getByRole('button', { name: 'Unstage', exact: true }))
  assert.equal(git('show', ':alpha.txt'), fixture.oldText)
  assert.equal(fs.readFileSync('alpha.txt', 'utf8'), fixture.changedText)
  results.hunks = { original: digest(fixture.oldText), staged: digest(fixture.stagedText), disk: digest(fixture.changedText) }
}

async function readReview(page, fixture, committed) {
  const start = Date.now()
  if (committed) {
    await page.getByText('Commits', { exact: true }).click()
    await page.getByTitle(/^View changes in /).first().click()
  } else {
    await page.getByRole('button', { name: 'Review All' }).click()
  }
  await page.locator('#review-file-bulk-txt button').first().waitFor()
  const readyMs = Date.now() - start
  await page.getByRole('button', { name: 'Expand All' }).click()
  await page.getByText(committed ? fixture.lastCommitted : fixture.last, { exact: true }).waitFor({ state: 'attached' })
  await page.getByText('build status ' + (committed ? 'before' : 'now') + ' 349', { exact: true }).waitFor({ state: 'attached' })
  const expandedMs = Date.now() - start
  const cells = await page.locator('tbody tr').evaluateAll(trs => trs.map(tr => [...tr.cells].map(td => td.textContent)))
  if (committed) {
    assert.equal(await page.locator('tbody button').count(), 0)
  } else {
    for (const [number, text] of [[3, 'EDIT-FIRST ®'], [63, 'EDIT-SECOND 😀']])
      assert.ok(cells.some(row => row[1] === String(number) && row[2] === '+' && row[3] === text))
  }
  results.actions.push({ name: committed ? 'commit' : 'review', readyMs, expandedMs, rows: cells.length, sha256: digest(JSON.stringify(cells)) })
  await page.getByTitle('Back', { exact: true }).click()
}

async function main() {
  assert.ok([7701, 7702].includes(port) && ['LAN', 'P2'].includes(profile) && ['medium', 'large', 'wide'].includes(size))
  assert.ok(option === undefined || option === '--check-cancel')
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.equal(fs.realpathSync(process.env.VPN_FIXTURE), fs.realpathSync('.'))
  assert.deepEqual(JSON.parse(execFileSync('ip', ['-json', 'link', 'show'])).map(link => link.ifname), ['lo'])
  const fixture = makeFixture()
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  await proxy(port, profile)
  const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--no-proxy-server', '--disable-webgl'] })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    page.setDefaultTimeout(60000)
    await trackDownloads(page)
    await page.goto('http://' + host + ':' + (port + 10) + '/')
    assert.equal(await page.evaluate(() => isSecureContext), false)
    await page.getByTitle('Connected', { exact: true }).waitFor()
    const input = page.locator('.xterm-helper-textarea')
    await input.fill('cd "$VPN_FIXTURE" && printf "FIXTURE_%s\\n" READY')
    await input.press('Enter')
    await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('FIXTURE_READY'))
    const gitButton = page.getByRole('button', { name: 'Git', exact: true })
    const bulk = page.getByText('bulk.txt', { exact: true })
    await gitButton.click()
    await bulk.waitFor()
    if (size === 'medium') await checkHunks(page, fixture)
    if (option === '--check-cancel') {
      const started = page.waitForResponse(r => new URL(r.url()).pathname === '/api/git/file-diff' && new URL(r.url()).searchParams.get('file') === 'bulk.txt')
      await bulk.click()
      await started
      const aborted = page.waitForEvent('requestfailed', { predicate: r => new URL(r.url()).searchParams.get('file') === 'bulk.txt' })
      await page.getByTitle('Close', { exact: true }).click()
      assert.match((await aborted).failure().errorText, /ABORT/i)
      results.cancelled = true
      await gitButton.click()
      await bulk.waitFor()
    }
    const start = Date.now()
    await bulk.click()
    await page.waitForFunction(marker =>
      [...document.querySelectorAll('tbody tr:last-child td:last-child')].some(td => td.textContent === marker)
      || document.body.innerText.includes('No diff available'), fixture.last, { timeout: 75000 })
    const loaded = (await page.getByText(fixture.last, { exact: true }).count()) === 1
    const rowCount = await page.locator('tbody tr').count()
    results.actions.push({ name: 'single', ms: Date.now() - start, loaded, rows: rowCount })
    if (loaded) assert.equal(rowCount, 2 * fixture.n + 1)
    if (loaded && size === 'medium') {
      await readReview(page, fixture, false)
      await readReview(page, fixture, true)
    }
    // ResourceTiming measures body bytes on the shaped browser link, excluding HTTP headers.
    results.resources = await page.evaluate(() => performance.getEntriesByType('resource')
      .filter(e => /^\/api\/git\/(batch-file-diff|file-diff|commit-diff)$/.test(new URL(e.name).pathname))
      .map(e => ({ path: new URL(e.name).pathname, encodedBytes: e.encodedBodySize, decodedBytes: e.decodedBodySize, ms: e.duration })))
    assert.ok(loaded, 'The terminal reported no diff before the last expected line arrived')
    assert.ok(results.requests.some(r => r.path === '/api/git/file-diff' && r.encoding === 'gzip'))
  } finally {
    await browser.close()
    save()
  }
}
main().catch(error => { results.error = String(error); save(); console.error(error); process.exitCode = 1 })
