// Run in the private lab with a fresh HOME. File records are synthetic metadata.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)

async function main() {
  const results = process.env.VPN_RESULTS
  assert.equal(fs.realpathSync(process.env.HOME), fs.realpathSync(path.join(results, 'home')))
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  const links = JSON.parse(execFileSync('ip', ['-json', 'link', 'show'], { encoding:'utf8' }))
  assert.deepEqual(links.map(link => link.ifname), ['lo'])
  const host = '192.0.2.1'
  execFileSync('ip', ['addr','add',host + '/32','dev','lo'])
  const dir = path.join(process.env.HOME, 'promptgoal')
  fs.mkdirSync(dir)
  const file = path.join(dir, 'workspace.json')
  const date = '2026-12-01T01:23:45Z'
  const files = Array.from({ length: 160 }, (_, i) => ({
    id: 'file-' + i, path: '/lab/note-' + i, kind: i % 2 ? 'attachment' : 'goal',
    label: 'Note ' + i, createdAt: date, revision: 0,
  }))
  const copy = { id: 'copy-1', sourceTemplateId: null, sourceTemplateTitle: 'Source',
    title: 'Mobile', variables: [], body: 'draft', createdAt: date, updatedAt: date, contentRevision: 0, files }
  const fixture = { version: 1, templates: [], workingCopies: [copy], activeItem: {kind:'copy', id:copy.id} }
  const samples = []
  const browser = await chromium.launch({executablePath:'/opt/google/chrome/chrome',args:['--no-sandbox','--no-proxy-server']})
  try {
    for (const port of [7701,7702,7702,7701]) {
      fs.writeFileSync(file, JSON.stringify(fixture))
      const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
      try {
        const cdp = await page.context().newCDPSession(page)
        await cdp.send('Emulation.setCPUThrottlingRate',{rate:4})
        await page.goto('http://' + host + ':' + port + '/goal-board.html')
        assert.equal(await page.evaluate(() => isSecureContext), false)
        await page.locator('[data-tab="body"]').click()
        const editor = page.locator('#copy-body')
        await editor.focus()
        await editor.press('End')
        await page.evaluate(() => {
          window.typingTimes = []
          document.addEventListener('keydown', event => {
            if (event.target.id !== 'copy-body') return
            const start = performance.now()
            requestAnimationFrame(() => window.typingTimes.push(performance.now() - start))
          }, true)
        })
        const keys = 'mobileinput'
        for (let i = 0; i < keys.length; ++i) {
          await editor.press(keys[i])
          await page.waitForFunction(n => window.typingTimes.length === n, i + 1)
        }
        const times = await page.evaluate(() => window.typingTimes)
        await page.waitForFunction(() => document.querySelector('#status')?.textContent === '已保存')
        const saved = JSON.parse(fs.readFileSync(file))
        assert.equal(saved.workingCopies[0].body, 'draft' + keys)
        assert.equal(saved.workingCopies[0].contentRevision, keys.length)
        assert.deepEqual(saved.workingCopies[0].files, files)
        assert.equal(await page.locator('[data-copy-file]').count(), files.length)
        assert.match(await page.locator('#file-list').textContent(), /内容已修改，请重新落盘/)
        samples.push({ port, times })
        fs.writeFileSync(path.join(results,'goal-files.json'),JSON.stringify(samples))
      } finally { await page.close() }
    }
  } finally { await browser.close() }
}
main().catch(err => { console.error(err); process.exitCode = 1 })
