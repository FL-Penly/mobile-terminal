const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH),
  fs = require('node:fs'),
  crypto = require('node:crypto'),
  assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const results = process.env.VPN_RESULTS
const hc = (...args) =>
  JSON.parse(execFileSync('hc', args, { encoding: 'utf8' }))
;(async () => {
  const browser = await chromium.launch({
    executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-webgl', '--disable-gpu'],
  })
  const out = []
  try {
    for (const port of [7701, 7702]) {
      const f = results + '/bytes-' + port
      const pane = hc(
        'run',
        '--bg',
        `python3 '${__dirname}/record-input.py' '${f}'`,
      ).address
      const p = await browser.newPage({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        serviceWorkers: 'block',
      })
      try {
        await p.goto('http://127.0.0.1:' + port + '/?mux=herdr&pane=' + pane)
        await p.waitForFunction(() =>
          document
            .querySelector('.xterm-rows')
            ?.textContent.includes('INPUT READY'),
        )
        const field = p.locator('.xterm-helper-textarea')
        const before = await field.getAttribute('inputmode')
        const cdp = await p.context().newCDPSession(p)
        await field.focus()
        await cdp.send('Input.imeSetComposition', {
          text: '拼',
          selectionStart: 1,
          selectionEnd: 1,
        })
        await cdp.send('Input.insertText', { text: '拼音' })
        await p.waitForTimeout(150)
        await field.press('Backspace')
        await p.waitForTimeout(200)
        const text = '一行中文 😀\n' + '中abcd'.repeat(4000) + '\nEND'
        await p.getByRole('button', { name: 'Text input', exact: true }).click()
        await p.getByPlaceholder('Type or paste text...').fill(text)
        const req = p.waitForResponse((r) =>
          r.url().includes('/api/herdr/paste'),
        )
        await p.getByRole('button', { name: 'Send', exact: true }).click()
        const response = await req
        assert.equal(response.status(), 200)
        await p.waitForTimeout(400)
        const data = fs.readFileSync(f)
        const expected = Buffer.concat([
          Buffer.from('拼音\x7f\x1b[200~'),
          Buffer.from(text.replaceAll('\n', '\r')),
          Buffer.from('\x1b[201~'),
        ])
        const entry = {
          port,
          inputmode: before,
          pasteCode: response.status(),
          length: data.length,
          sha: crypto.createHash('sha256').update(data).digest('hex'),
          expected: crypto.createHash('sha256').update(expected).digest('hex'),
          start: data.subarray(0, 30).toString('hex'),
        }
        out.push(entry)
        assert.ok(data.equals(expected))
      } catch (e) {
        out.push({ port, error: String(e) })
      } finally {
        await p.close()
        hc('kill', pane)
      }
    }
  } finally {
    await browser.close()
    fs.writeFileSync(results + '/input.json', JSON.stringify(out, null, 2))
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
