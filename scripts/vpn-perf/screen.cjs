const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH),
  fs = require('node:fs'),
  { execFileSync } = require('node:child_process'),
  assert = require('node:assert/strict')
const hc = (...args) =>
  JSON.parse(execFileSync('hc', args, { encoding: 'utf8' }))
async function capture(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.xterm').parentElement
    let fiber = el[Object.keys(el).find((k) => k.startsWith('__reactFiber'))]
    while (fiber) {
      let hook = fiber.memoizedState
      while (hook) {
        const term = hook.memoizedState?.current
        if (term?.buffer?.active && term.cols) {
          const buf = term.buffer.active
          return {
            cols: term.cols,
            rows: term.rows,
            length: buf.length,
            base: buf.baseY,
            viewport: buf.viewportY,
            cursor: [buf.cursorX, buf.cursorY],
            mode: buf.type,
            first: buf.getLine(0)?.translateToString(true),
            top: buf.getLine(buf.viewportY)?.translateToString(true),
            screen: document.querySelector('.xterm-rows')?.innerText,
          }
        }
        hook = hook.next
      }
      fiber = fiber.return
    }
    throw Error('xterm public buffer unavailable')
  })
}
;(async () => {
  const browser = await chromium.launch({
    executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-webgl', '--disable-gpu'],
  })
  try {
    const out = []
    for (const port of [7701, 7702]) {
      const pane = hc(
        'run',
        '--bg',
        `python3 '${__dirname}/workload.py' /tmp/vpn-${port}.log`,
      ).address
      const p = await browser.newPage({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        serviceWorkers: 'block',
      })
      let pages = 0
      p.on('request', (r) => {
        if (r.url().includes('/api/herdr/page-up')) pages++
      })
      await p.goto('http://127.0.0.1:' + port + '/?mux=herdr&pane=' + pane)
      await p.waitForFunction(() =>
        document
          .querySelector('.xterm-rows')
          ?.textContent.includes('LAB READY'),
      )
      await p.waitForTimeout(400)
      const bottom = await capture(p)
      await p.mouse.move(170, 300)
      await p.mouse.wheel(0, -600)
      await p.waitForTimeout(300)
      const scrolled = await capture(p)
      assert.ok(scrolled.viewport < scrolled.base)
      await p.evaluate(() =>
        window.dispatchEvent(new Event('terminal-copy-viewport')),
      )
      await p.waitForTimeout(400)
      const copy = await p.locator('body').innerText()
      assert.ok(copy.includes('R0'))
      assert.ok(pages > 0)
      await p.keyboard.press('Escape')
      for (const state of ['hidden', 'visible']) {
        await p.evaluate((state) => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => state,
          })
          document.dispatchEvent(new Event('visibilitychange'))
        }, state)
        await p.waitForTimeout(state === 'hidden' ? 10000 : 600)
      }
      const resume = await capture(p)
      out.push({
        port,
        bottom,
        scrolled,
        resume,
        pages,
        copySample: copy
          .split('\n')
          .filter((s) => s.includes('R0'))
          .slice(-2),
      })
      fs.writeFileSync(
        process.env.VPN_RESULTS + '/screen.json',
        JSON.stringify(out, null, 2),
      )
      hc('kill', pane)
      await p.close()
    }
    for (const stage of ['bottom', 'scrolled', 'resume'])
      assert.deepEqual(out[0][stage], out[1][stage])
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
