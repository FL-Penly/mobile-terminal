const fs = require('node:fs'),
  path = require('node:path'),
  { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const output = process.env.VPN_RESULTS
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function measure(browser, port) {
  const variant = port === 7701 ? 'base' : 'candidate',
    pid = Number(fs.readFileSync(path.join(output, variant + '.pid'), 'utf8'))
  const pane = JSON.parse(execFileSync('hc', ['run', '--bg', 'bash'])).address
  const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      serviceWorkers: 'block',
    }),
    page = await ctx.newPage()
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Performance.enable')
  const totals = { wsDown: 0, wsUp: 0, sseBytes: 0, requests: 0 }
  const events = new Set()
  cdp.on('Network.requestWillBeSent', (e) => {
    totals.requests++
    if (e.request.url.includes('/api/events')) events.add(e.requestId)
  })
  cdp.on('Network.dataReceived', (e) => {
    if (events.has(e.requestId)) totals.sseBytes += e.dataLength
  })
  page.on('websocket', (ws) => {
    ws.on('framereceived', (e) => (totals.wsDown += e.payload.length))
    ws.on('framesent', (e) => (totals.wsUp += e.payload.length))
  })
  async function sample() {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(' '),
      status = fs.readFileSync('/proc/' + pid + '/status', 'utf8')
    const metrics = Object.fromEntries(
      (await cdp.send('Performance.getMetrics')).metrics.map((m) => [
        m.name,
        m.value,
      ]),
    )
    return {
      at: Date.now(),
      ...totals,
      cpuTicks: Number(stat[13]) + Number(stat[14]),
      childTicks: Number(stat[15]) + Number(stat[16]),
      threads: Number(status.match(/Threads:\s+(\d+)/)[1]),
      fds: fs.readdirSync('/proc/' + pid + '/fd').length,
      rssKB: Number(status.match(/VmRSS:\s+(\d+)/)[1]),
      browserTaskSeconds: metrics.TaskDuration,
      browserJSHeap: metrics.JSHeapUsedSize,
    }
  }
  try {
    await page.goto('http://127.0.0.1:' + port + '/?mux=herdr&pane=' + pane)
    await page.waitForFunction(
      () =>
        document.querySelector('.xterm-rows')?.textContent.trim().length > 0,
    )
    await sleep(1100)
    const samples = []
    for (const state of ['visible', 'hidden']) {
      if (state === 'hidden') {
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => 'hidden',
          })
          document.dispatchEvent(new Event('visibilitychange'))
        })
        await sleep(400)
      }
      const start = await sample()
      await sleep(65000)
      samples.push({ state, start, end: await sample() })
      fs.writeFileSync(
        path.join(output, variant + '-idle.json'),
        JSON.stringify(samples, null, 2),
      )
    }
  } finally {
    await ctx.close()
    execFileSync('hc', ['kill', pane])
  }
}
;(async () => {
  const browser = await chromium.launch({
    executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-gpu', '--disable-webgl'],
  })
  try {
    for (const port of [7701, 7702]) await measure(browser, port)
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
