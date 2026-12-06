// Measure the actual standalone pages. All edits target a fresh namespace HOME.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { host, createFixture, limitSharedLink, proxy } = require('./user-config.cjs')

async function main() {
  const [profile = 'P2-shared', kind = 'goal'] = process.argv.slice(2)
  assert.ok(['P2-shared', 'LAN'].includes(profile) && ['prompt','goal','terminal-templates'].includes(kind))
  const results = process.env.VPN_RESULTS
  const home = fs.realpathSync(process.env.HOME)
  assert.equal(home, fs.realpathSync(path.join(results, 'home')))
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.equal(execFileSync('ip', ['-o', 'link', 'show'], { encoding: 'utf8' }).trim().split('\n').length, 1)
  const config = createFixture()
  const date = '2026-12-01T00:00:00.000Z'
  const templates = Array.from({length: 3}, (_, index) => config.presetGroups.map(group => ({
    id: 'lab-' + index + '-' + group.id, title: 'Lab ' + index + ' ' + group.id,
    variables: [], createdAt: date, updatedAt: date, body: group.presets.map(preset => preset.text).join('\n'),
  }))).flat()
  const workspace = {version: 1, templates, workingCopies: [], activeItem: {kind: 'template', id: templates[0].id}}
  const file = path.join(home, kind === 'goal' ? 'promptgoal/workspace.json' : '.vibeterm.json')
  fs.mkdirSync(path.dirname(file), {recursive: true})
  assert.ok(!fs.existsSync(file))
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  if (profile === 'P2-shared') limitSharedLink()
  for (const port of [7701,7702]) await proxy(port, profile)
  const browser = await chromium.launch({executablePath:'/opt/google/chrome/chrome',args:['--no-sandbox','--no-proxy-server']})
  const rows = []
  try {
    for (const port of [7701,7702,7702,7701]) {
      fs.writeFileSync(file, JSON.stringify(kind === 'goal' ? workspace : config))
      const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
      try {
        const row = {kind,port,profile,fixtureBytes:fs.statSync(file).size}
        const start = Date.now()
        await page.goto('http://' + host + ':' + (port+10) + (kind === 'terminal-templates' ? '/' : '/' + kind + '-board.html'))
        assert.equal(await page.evaluate(() => isSecureContext), false)
        if (kind === 'terminal-templates') {
          await page.getByRole('button', {name:'Text input',exact:true}).click()
        }
        const ready = kind === 'terminal-templates' ? page.getByRole('button',{name:'Template 0',exact:true}) :
          page.locator(kind === 'goal' ? '#detail h2' : '#detail textarea.prompt-text')
        await ready.first().waitFor({timeout:90000})
        const failed = kind === 'goal' && (await ready.first().textContent()).includes('无法加载')
        if (failed) {
          assert.equal(port,7701)
          assert.equal(profile,'P2-shared')
          assert.match(await page.locator('#detail').innerText(), /超时|aborted|timeout/i)
          assert.ok(Date.now() - start >= 9900)
          row.readyMs = null
        } else {
          row.readyMs = Date.now() - start
          if (kind === 'goal') {
            await page.locator('#edit-template').click()
            await page.locator('#template-title').fill('LAB EDITED')
          }
          if (kind === 'terminal-templates') {
            await ready.click()
            assert.equal(await page.getByPlaceholder('Type or paste text...').inputValue(),config.presets[0].text)
            await page.getByText('Group 0',{exact:true}).click()
          }
          const saved = page.waitForResponse(res => ['POST','PATCH'].includes(res.request().method()) && new URL(res.url()).pathname === (kind === 'goal' ? '/api/goal-workspace' : '/api/user-config'), {timeout:90000})
          const saveStart = Date.now()
          if (kind === 'goal') await page.locator('#save-template').click()
          else if (kind === 'terminal-templates') await page.getByText('Group 1',{exact:true}).click()
          else await page.locator('#groups .item').nth(1).click()
          const response = await saved
          assert.equal(response.status(),200)
          row.saveMs = Date.now()-saveStart
          row.method = response.request().method()
          row.encoding = response.request().headers()['content-encoding'] || 'identity'
          row.saveBytes = Number((await response.request().allHeaders())['content-length'])
          assert.ok(row.saveBytes > 0)
          const disk = JSON.parse(fs.readFileSync(file))
          if (kind === 'goal') {
            assert.notEqual(disk.templates[0].updatedAt,date)
            assert.deepEqual(disk,{...workspace,templates:[{...templates[0],title:'LAB EDITED',updatedAt:disk.templates[0].updatedAt},...templates.slice(1)]})
            // The refresh control is available in the landscape layout.
            await page.setViewportSize({width:844, height:390})
            const requests = []
            const record = req => {
              if (new URL(req.url()).pathname === '/api/goal-workspace') requests.push(req.method())
            }
            page.on('request', record)
            const revalidated = page.waitForResponse(res => res.request().method() === 'GET' &&
              new URL(res.url()).pathname === '/api/goal-workspace')
            const refreshStart = Date.now()
            await page.locator('#reload').click()
            const read = await revalidated
            await page.waitForFunction(() => document.querySelector('#status')?.textContent === '已加载')
            row.refreshMs = Date.now() - refreshStart
            row.refreshStatus = read.status()
            row.refreshRequests = requests
            page.off('request', record)
            assert.deepEqual(JSON.parse(fs.readFileSync(file)), disk)
            assert.equal(await page.locator('#detail h2').first().textContent(), 'LAB EDITED')
          } else {
            assert.deepEqual(disk,{...config,activePresetGroupId:config.presetGroups[1].id,presets:config.presetGroups[1].presets})
          }
        }
        rows.push(row)
        fs.writeFileSync(path.join(results,'boards.json'), JSON.stringify(rows,null,2))
      } finally { await page.close() }
    }
  } finally { await browser.close() }
}
main().catch(error => {console.error(error); process.exitCode = 1})
