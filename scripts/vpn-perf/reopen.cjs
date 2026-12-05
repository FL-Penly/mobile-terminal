const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const fs = require('node:fs'),
  { execFileSync } = require('node:child_process')
const hc = (...args) =>
  JSON.parse(execFileSync('hc', args, { encoding: 'utf8' }))
async function api(route, body) {
  const res = await fetch('http://127.0.0.1:8474' + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw Error(await res.text())
}
;(async () => {
  const panes = [
    hc('run', '--bg', 'bash').address,
    hc('run', '--bg', 'bash').address,
  ]
  const results = []
  for (const pane of panes) hc('send', pane, 'LAB_PANE=' + pane)
  for (const port of (process.env.VPN_ORDER || '7701,7702')
    .split(',')
    .map(Number)) {
    const name = 'document' + port
    await api('/proxies', {
      name,
      listen: '127.0.0.1:' + (port + 10),
      upstream: '127.0.0.1:' + (port + 20),
    })
    for (const stream of ['upstream', 'downstream']) {
      await api('/proxies/' + name + '/toxics', {
        type: 'latency',
        stream,
        attributes: { latency: 400, jitter: 0 },
      })
      await api('/proxies/' + name + '/toxics', {
        type: 'bandwidth',
        stream,
        attributes: { rate: 32 },
      })
    }
    const browser = await chromium.launch({
      executablePath: '/opt/google/chrome/chrome',
      args: [
        '--no-sandbox',
        '--ignore-certificate-errors',
        '--disable-webgl',
        '--host-resolver-rules=MAP vpn.test 127.0.0.1',
      ],
    })
    try {
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        ignoreHTTPSErrors: true,
      })
      const p = await ctx.newPage()
      let navigations = 0
      p.on('framenavigated', (f) => {
        if (f === p.mainFrame()) navigations++
      })
      const origin = 'https://vpn.test:' + (port + 10)
      const url = (i) => origin + '/?mux=herdr&pane=' + panes[i]
      for (const [kind, i] of [
        ['cold', 0],
        ['controlled-same', 0],
        ['controlled-other', 1],
        ['controlled-back', 0],
      ]) {
        const start = Date.now()
        await p.goto(url(i))
        if (kind === 'cold') {
          const deadline = Date.now() + 45000
          while (port === 7701 && navigations < 2 && Date.now() < deadline)
            await new Promise((r) => setTimeout(r, 100))
          await p.waitForFunction(
            () => !!navigator.serviceWorker.controller,
            null,
            { timeout: 35000 },
          )
          await p.waitForTimeout(800)
        }
        const input = p.locator('.xterm-helper-textarea')
        await p.waitForFunction(
          () =>
            document.querySelector('.xterm-rows')?.textContent.trim().length >
            0,
        )
        const tag = 'OK' + start + panes[i]
        await input.pressSequentially(
          "printf '%s%s%s\\n' 'OK' '" + start + '\' "$LAB_PANE"',
        )
        await input.press('Enter')
        await p.waitForFunction(
          (tag) =>
            document.querySelector('.xterm-rows')?.textContent.includes(tag),
          tag,
          { timeout: 25000, polling: 10 },
        )
        const usable = Date.now() - start
        await p.waitForFunction(
          () => !!navigator.serviceWorker.controller,
          null,
          { timeout: 35000 },
        )
        const nav = await p.evaluate(() => ({
          controlled: !!navigator.serviceWorker.controller,
          timing: window.vibetermStartup(),
          navigation: performance.getEntriesByType('navigation')[0].toJSON(),
        }))
        results.push({ kind, port, usable, nav })
        fs.writeFileSync(
          process.env.VPN_RESULTS + '/reopen.json',
          JSON.stringify(results, null, 2),
        )
        await p.waitForTimeout(kind === 'cold' ? 4000 : 500)
      }
    } catch (e) {
      results.push({ port, error: String(e) })
      fs.writeFileSync(
        process.env.VPN_RESULTS + '/reopen.json',
        JSON.stringify(results, null, 2),
      )
    } finally {
      await browser.close()
    }
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
