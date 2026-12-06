// Verify the commit editor stays responsive with a real, expanded Git diff.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { host, proxy } = require('./user-config.cjs')

async function main() {
  const fixture = process.env.VPN_FIXTURE
  assert.equal(fs.realpathSync(fixture),fs.realpathSync('.'))
  assert.equal(process.env.HC_SOCKET,'/tmp/vpn-core.sock')
  assert.equal(execFileSync('ip',['-o','link','show'],{encoding:'utf8'}).trim().split('\n').length,1)
  const git = (...args) => execFileSync('git', ['-C',fixture,...args])
  const file = path.join(fixture,'large.txt')
  const lines = n => Array.from({length:900},(_,i)=> n + i).join('\n')+'\n'
  git('config','user.email','fixture@example.invalid')
  git('config','user.name','Lab')
  fs.writeFileSync(file,lines('old '))
  git('add','large.txt')
  git('commit','-qm','fixture')
  fs.writeFileSync(file,lines('new '))
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  for (const port of [7701,7702]) await proxy(port,'LAN')
  const browser = await chromium.launch({executablePath:'/opt/google/chrome/chrome',args:['--no-sandbox','--no-proxy-server','--disable-webgl']})
  const results = []
  try {
    for (const port of [7701,7702,7702,7701]) {
      const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
      try {
        const cdp = await page.context().newCDPSession(page)
        await cdp.send('Emulation.setCPUThrottlingRate',{rate:4})
        await page.goto('http://'+host+':'+(port+10))
        await page.locator('[title="Connected"]').waitFor()
        const input = page.locator('.xterm-helper-textarea')
        await input.fill('cd "$VPN_FIXTURE" && printf "FIXTURE_%s\\n" READY')
        await input.press('Enter')
        await page.waitForFunction(()=>document.querySelector('.xterm-rows')?.textContent.includes('FIXTURE_READY'))
        await page.getByRole('button',{name:'Git',exact:true}).click()
        await page.getByText('large.txt',{exact:true}).click()
        await page.getByText('new 899',{exact:true}).waitFor({state:'attached'})
        assert.equal(await page.locator('tbody tr').count(),1801)
        const editor = page.getByPlaceholder(/^Message/)
        await editor.focus()
        await page.evaluate(() => {
          window.typingTimes = []
          document.addEventListener('keydown', () => {
            const start = performance.now()
            requestAnimationFrame(() => window.typingTimes.push(performance.now() - start))
          }, {capture:true})
        })
        const message = 'measurecommittyping'
        for (let index = 0; index < message.length; index++) {
          await page.keyboard.press(message[index])
          await page.waitForFunction(count => window.typingTimes.length >= count, index + 1)
        }
        const timings = await page.evaluate(() => window.typingTimes)
        assert.equal(await editor.inputValue(),'measurecommittyping')
        assert.equal(await page.getByRole('button',{name:'Commit All 1 file',exact:true}).isEnabled(),true)
        assert.equal(await page.locator('tbody tr').count(),1801)
        results.push({port,timings})
        fs.writeFileSync(path.join(process.env.VPN_RESULTS,'git-typing.json'),JSON.stringify(results))
      } finally {await page.close()}
    }
  } finally {await browser.close()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
