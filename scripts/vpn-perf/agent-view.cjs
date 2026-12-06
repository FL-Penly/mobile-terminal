const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH),
  fs = require('node:fs')
const { execFileSync } = require('node:child_process')
;(async () => {
  const browser = await chromium.launch({
    executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-webgl', '--disable-gpu'],
  })
  const url = process.argv[2]
  const location = new URL(url)
  const params = location.searchParams.has('mux') || location.searchParams.has('pane')
    ? location.searchParams : new URLSearchParams(location.hash.slice(1))
  const pane = params.get('pane')
  const core = () =>
    JSON.parse(execFileSync('hc', ['get', pane], { encoding: 'utf8' }))
  try {
    const desktop = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
    })
    await desktop.addInitScript(() => {
      document.hasFocus = () => false
    })
    await desktop.goto(url)
    await desktop.waitForSelector('[title="Connected"]')
    const p = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      serviceWorkers: 'block',
    })
    await p.addInitScript(() => {
      window.receipts = []
      window.fixtureFocus = false
      document.hasFocus = () => window.fixtureFocus
      const fetchOriginal = window.fetch
      window.fetch = (input, options) => {
        if (String(input).endsWith('/api/herdr/seen'))
          window.receipts.push({
            at: Date.now(),
            visible: document.visibilityState,
            focus: document.hasFocus(),
            painted: document
              .querySelector('.xterm-rows')
              ?.textContent.includes('PRIVATE AGENT FIXTURE DONE'),
            body: JSON.parse(options.body),
          })
        return fetchOriginal(input, options)
      }
    })
    await p.goto(url)
    await p.waitForSelector('[title="Connected"]')
    const out = { stages: [], coreBefore: core() }
    for (const stage of ['first', 'resume']) {
      if (stage === 'resume')
        for (const state of ['hidden', 'visible']) {
          await p.evaluate((state) => {
            Object.defineProperty(document, 'visibilityState', {
              configurable: true,
              get: () => state,
            })
            document.dispatchEvent(new Event('visibilitychange'))
          }, state)
          if (state === 'hidden') {
            await p.waitForTimeout(10000)
            out.hidden = await p.evaluate(() => window.receipts)
          }
        }
      await p.waitForFunction(() =>
        document
          .querySelector('.xterm-rows')
          ?.textContent.includes('PRIVATE AGENT FIXTURE DONE'),
      )
      out.stages.push({
        stage,
        mobile: await p.locator('.xterm-rows').innerText(),
        desktopConnected: await desktop.locator('[title="Connected"]').count(),
      })
      if (stage === 'first') {
        out.unfocused = await p.evaluate(() => window.receipts)
        await p.evaluate(() => {
          window.fixtureFocus = true
          window.dispatchEvent(new Event('focus'))
        })
        await p.waitForTimeout(250)
      }
    }
    out.receipts = await p.evaluate(() => window.receipts)
    out.coreAfter = core()
    fs.writeFileSync(process.argv[3], JSON.stringify(out, null, 2))
    if (
      out.unfocused.length ||
      !out.receipts.length ||
      out.receipts.some(
        (r) => !r.focus || r.visible !== 'visible' || r.body.terminal !== pane,
      ) ||
      out.coreAfter.labels['herdr.seen'] !== String(out.coreAfter.turn)
    )
      throw Error('read receipt invariant failed')
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
