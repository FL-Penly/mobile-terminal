const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
;(async () => {
  const pane = JSON.parse(execFileSync('hc', ['run', '--bg', 'bash'])).address
  const observations = []
  for (const port of [7701, 7702]) {
    const browser = await chromium.launch({
      executablePath: '/opt/google/chrome/chrome',
      args: [
        '--no-sandbox',
        '--ignore-certificate-errors',
        '--host-resolver-rules=MAP vpn.test 127.0.0.1',
        '--disable-gpu',
        '--disable-webgl',
      ],
    })
    try {
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        ignoreHTTPSErrors: true,
      })
      const page = await ctx.newPage(),
        events = []
      ctx.on('serviceworker', () => events.push([Date.now(), 'worker']))
      page.on('websocket', (s) => {
        events.push([Date.now(), 'socket'])
        s.on('close', () => events.push([Date.now(), 'close']))
      })
      page.on('framenavigated', (f) => {
        if (f === page.mainFrame()) events.push([Date.now(), 'navigation'])
      })
      page.on('console', (msg) => {
        if (msg.text().includes('[SW]')) events.push([Date.now(), msg.text()])
      })
      await page.goto(
        'https://vpn.test:' + (port + 20) + '/?mux=herdr&pane=' + pane,
      )
      await page.waitForFunction(
        () => !!navigator.serviceWorker.controller,
        null,
        { timeout: 25000 },
      )
      await page.waitForSelector('[title="Connected"]')
      await page.waitForTimeout(1000)
      const initial = [...events]
      await page.reload()
      await page.waitForSelector('[title="Connected"]')
      const sw = await page.evaluate(async () => ({
        version: await caches.keys(),
        controlled: !!navigator.serviceWorker.controller,
      }))
      let update
      if (port === 7702 && process.env.VPN_UPDATE_DIR) {
        const dir = process.env.VPN_UPDATE_DIR
        const before = events.filter((e) => e[1] === 'navigation').length
        const entry = fs
          .readFileSync(dir + '/index.html', 'utf8')
          .replace('</head>', '<meta name="lab-revision" content="B"></head>')
        fs.writeFileSync(dir + '/index.html', entry)
        fs.appendFileSync(dir + '/sw.js', '\n// Test replacement worker B\n')
        await page.evaluate(async () =>
          (await navigator.serviceWorker.ready).update(),
        )
        await page.waitForFunction(
          () =>
            document.querySelector('meta[name="lab-revision"]')?.content ===
            'B',
          null,
          { timeout: 20000 },
        )
        await page.waitForSelector('[title="Connected"]')
        update = {
          revision: 'B',
          reloads: events.filter((e) => e[1] === 'navigation').length - before,
        }
        if (
          update.reloads !== 1 ||
          initial.filter((e) => e[1] === 'socket').length !== 1
        )
          throw Error('wrong number of connections/reloads')
      }
      observations.push({ port, initial, sw, update, events })
    } catch (e) {
      observations.push({ port, error: String(e) })
      process.exitCode = 1
    } finally {
      await browser.close()
    }
  }
  fs.writeFileSync(
    process.env.VPN_RESULTS + '/sw.json',
    JSON.stringify(observations, null, 2),
  )
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
