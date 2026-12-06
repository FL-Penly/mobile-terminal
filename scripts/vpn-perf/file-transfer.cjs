// Run via lab.sh in a fresh namespace. Test the actual toolbar, clipboard and draft actions.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { host, proxy, limitSharedLink } = require('./user-config.cjs')

async function main() {
  const [portArg, profile = 'P2', action = 'file', sizeArg = '512'] = process.argv.slice(2)
  const port = Number(portArg), bytes = Number(sizeArg) * 1024
  assert.ok([7701, 7702].includes(port) && ['LAN', 'P2', 'P2-shared'].includes(profile))
  assert.ok(['file', 'paste', 'dump', 'binary'].includes(action) && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 2 * 1024 * 1024)
  assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
  assert.equal(fs.realpathSync('.'), fs.realpathSync(process.env.VPN_FIXTURE))
  assert.equal(fs.realpathSync(process.env.HOME), fs.realpathSync(path.join(process.env.VPN_RESULTS, 'home')))
  assert.deepEqual(JSON.parse(execFileSync('ip', ['-json','link','show'])).map(l => l.ifname), ['lo'])
  const blocks = []
  for (let i = 0, size = 0; size < bytes; i++) {
    const digest = createHash('sha256').update(String(i)).digest()
    const row = action === 'binary' ? digest : Buffer.from('日志 中文🙂\t' + i + '\t' + digest.toString('hex') + '\n')
    blocks.push(row); size += row.length
  }
  const data = Buffer.concat(blocks)
  const basename = action === 'binary' ? 'fixture.bin' : 'fixture.txt'
  const type = action === 'binary' ? 'application/octet-stream' : 'text/plain'
  execFileSync('ip', ['addr', 'add', host + '/32', 'dev', 'lo'])
  if (profile === 'P2-shared') limitSharedLink()
  await proxy(port, profile)
  const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args:['--no-sandbox','--no-proxy-server','--disable-webgl']})
  try {
    const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
    await page.goto(`http://${host}:${port + 10}/`)
    await page.getByTitle('Connected',{exact:true}).waitFor()
    const match = r => r.method() === 'POST' && /^\/api\/(?:dump-file|upload)(?:\/gzip)?$/.test(new URL(r.url()).pathname)
    if (action === 'dump') {
      await page.evaluate(text => sessionStorage.setItem('ttyd_text_input_draft', text), data.toString())
      await page.getByRole('button',{name:'Text input', exact:true}).click()
      await page.waitForFunction(length => document.querySelector('textarea[placeholder="Type or paste text..."]')?.value.length === length, data.toString().length)
    }
    const sent = page.waitForRequest(match)
    const start = Date.now()
    if (action === 'dump') await page.getByRole('button',{name:'落盘并复制路径'}).click()
    else if (action === 'paste') await page.evaluate(({text, name, mime}) => {
      const clipboard = new DataTransfer()
      clipboard.items.add(new File([text],name,{type:mime}))
      document.querySelector('.xterm-helper-textarea').dispatchEvent(new ClipboardEvent('paste', {clipboardData: clipboard,bubbles:true,cancelable:true}))
    }, {text:data.toString(), name:basename, mime:type})
    else await page.locator('input[type=file]').setInputFiles({name:basename,mimeType:type,buffer:data})
    const request = await sent
    const headers = await request.allHeaders()
    const response = await request.response()
    const row = {port,profile,action,plain:data.length,wire:Number(headers['content-length']),encoding:headers['content-encoding'] ?? 'identity',
      status:response?.status() ?? request.failure()?.errorText}
    if (response) {
      const result = await response.json()
      assert.equal(response.status(),200)
      assert.equal(path.dirname(result.path), action === 'dump' ? path.join(process.env.HOME,'promptgoal') : '/tmp/ttyd_uploads')
      assert.ok(fs.readFileSync(result.path).equals(data))
      if (action === 'dump') await page.waitForFunction(p => document.body.innerText.includes(p), result.path)
      else await page.waitForFunction(p => document.querySelector('.xterm-rows')?.textContent.replaceAll('\u00a0',' ').includes(p), result.filename)
    } else {
      assert.ok(port === 7701 && /ERR_ABORTED/.test(String(row.status)))
    }
    row.elapsedMs = Date.now() - start
    fs.writeFileSync(path.join(process.env.VPN_RESULTS,'transfer.json'),JSON.stringify(row,null,2))
  } finally {await browser.close()}
}
main().catch(error => {console.error(error);process.exitCode=1})
