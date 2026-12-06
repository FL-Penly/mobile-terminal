// Run inside lab.sh with an isolated Git repository. The last hunk remains unstaged throughout.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { host, proxy, limitSharedLink } = require('./user-config.cjs')

const [portArg, profile = 'P2', rowsArg = '700', expected] = process.argv.slice(2)
const port = Number(portArg)
const rows = Number(rowsArg)
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
const writes = []

function makeFixture() {
  const bulk = version => Array.from({ length: rows }, (_, i) =>
    `const row_${i} = "${version} ${'中文🙂 example value for a typical changed record. '.repeat(3)}";\n`).join('')
  const separator = Array.from({ length: 18 }, (_, i) => `separator ${i}\n`).join('')
  const old = bulk('Before') + separator
  const changed = bulk('After') + separator
  const original = old + 'TAIL-BEFORE\n'
  const staged = changed + 'TAIL-BEFORE\n'
  const working = changed + 'TAIL-AFTER\n'
  fs.writeFileSync('sample.txt', original)
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'user.name', 'Fixture')
  git('add', '.')
  git('commit', '-qm', 'baseline')
  fs.writeFileSync('sample.txt', working)
  return { original, staged, working, discarded: old + 'TAIL-AFTER\n' }
}

async function action(page, name) {
  const route = name === 'Discard' ? '/api/git/discard-hunk' : '/api/git/stage-hunk'
  const button = page.locator('tbody').getByRole('button', { name, exact: true }).first()
  await button.click({ trial: true })
  if (name === 'Discard') await button.click()
  const observed = page.waitForRequest(r => new URL(r.url()).pathname === route)
  const start = Date.now()
  if (name === 'Discard') await page.getByRole('button', { name, exact: true }).last().click()
  else await button.click()
  const request = await observed
  const headers = await request.allHeaders()
  const response = await request.response()
  if (response) await response.finished()
  const status = response?.status() ?? request.failure()?.errorText
  writes.push({
    name, status, elapsedMs: Date.now() - start, encoding: headers['content-encoding'] ?? 'identity',
    bytes: Number(headers['content-length'] ?? request.postDataBuffer()?.length),
  })
  return status
}

async function main() {
  assert.ok([7701, 7702].includes(port) && ['LAN', 'P2', 'P2-shared'].includes(profile))
  assert.ok(Number.isInteger(rows) && rows > 0 && rows <= 2500)
  assert.ok(expected === undefined || expected === '--expect-timeout')
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.equal(fs.realpathSync(process.env.VPN_FIXTURE), fs.realpathSync('.'))
  assert.deepEqual(JSON.parse(execFileSync('ip', ['-json', 'link', 'show'])).map(x => x.ifname), ['lo'])
  const fixture = makeFixture()
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  if (profile === 'P2-shared') limitSharedLink()
  await proxy(port, profile)
  const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--no-proxy-server', '--disable-webgl'] })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    page.setDefaultTimeout(60000)
    await page.goto('http://' + host + ':' + (port + 10))
    await page.getByTitle('Connected', { exact: true }).waitFor()
    const input = page.locator('.xterm-helper-textarea')
    await input.fill('cd "$VPN_FIXTURE" && printf "GIT_%s\\n" READY')
    await input.press('Enter')
    await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('GIT_READY'))
    await page.getByRole('button', { name: 'Git', exact: true }).click()
    const file = page.getByText('sample.txt', { exact: true })
    await file.click()
    const status = await action(page, 'Stage')
    assert.equal(fs.readFileSync('sample.txt', 'utf8'), fixture.working)
    if (expected) {
      assert.match(String(status), /ERR_ABORTED/)
      assert.equal(git('show', ':sample.txt'), fixture.original)
      return
    }
    assert.equal(status, 200)
    assert.equal(git('show', ':sample.txt'), fixture.staged)
    await file.nth(1).waitFor()
    await file.first().click()
    assert.equal(await action(page, 'Unstage'), 200)
    assert.equal(git('show', ':sample.txt'), fixture.original)
    assert.equal(fs.readFileSync('sample.txt', 'utf8'), fixture.working)
    await file.nth(1).waitFor({ state: 'detached' })
    await file.click()
    assert.equal(await action(page, 'Discard'), 200)
    assert.equal(git('show', ':sample.txt'), fixture.original)
    assert.equal(fs.readFileSync('sample.txt', 'utf8'), fixture.discarded)
  } finally {
    await browser.close()
    fs.writeFileSync(path.join(process.env.VPN_RESULTS, 'git-upload.json'), JSON.stringify({ port, profile, rows, writes }, null, 2))
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
