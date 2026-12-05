const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const hc = (...args) => JSON.parse(execFileSync('hc', args))
const results = process.env.VPN_RESULTS

async function measure(browser, port, mountDetached) {
  const file = results + '/input-' + port + '-' + mountDetached
  const pane = hc(
    'run',
    '--bg',
    `python3 '${__dirname}/record-input.py' '${file}'`,
  ).address
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    serviceWorkers: 'block',
  })
  try {
    await page.addInitScript(() => {
      // Capture only the addon's overlay, identified by its own inline style.
      const create = document.createElement.bind(document)
      document.createElement = (...args) => {
        const el = create(...args)
        if (args[0] === 'div')
          queueMicrotask(() => {
            if (el.style.zIndex === '7' && el.style.pointerEvents === 'none')
              window.testOverlay = el
          })
        return el
      }
    })
    await page.goto('http://127.0.0.1:' + port + '/?mux=herdr&pane=' + pane)
    await page.waitForFunction(
      () =>
        document
          .querySelector('.xterm-rows')
          ?.textContent.includes('INPUT READY') && window.testOverlay,
    )
    const attached = await page.evaluate(() => window.testOverlay.isConnected)
    if (mountDetached)
      await page.evaluate(() =>
        document.querySelector('.xterm-screen').appendChild(window.testOverlay),
      )
    const settings = page.getByRole('button', { name: 'Settings', exact: true })
    await settings.click()
    const input = page
      .getByText('Predictive Echo', { exact: true })
      .locator('../..')
      .locator('input')
    const defaultOn = await input.isChecked()
    if (!defaultOn) await input.locator('..').click()
    await page.getByRole('button', { name: '✕', exact: true }).click()
    await page.locator('.xterm-helper-textarea').press('k')
    await page.waitForTimeout(160)
    const observed = await page.evaluate(() => ({
      overlayText: window.testOverlay.textContent,
      overlayVisible:
        window.testOverlay.checkVisibility() && window.testOverlay.isConnected,
      screen: document.querySelector('.xterm-rows').textContent.trim(),
    }))
    const remote = fs.readFileSync(file, 'utf8')
    assert.equal(remote, 'k')
    return { port, mountDetached, attached, defaultOn, remote, ...observed }
  } finally {
    await page.close()
    hc('kill', pane)
  }
}
;(async () => {
  const browser = await chromium.launch({
    executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-gpu', '--disable-webgl'],
  })
  const out = []
  try {
    for (const [port, mount] of [
      [7701, false],
      [7702, false],
      [7702, true],
    ])
      out.push(await measure(browser, port, mount))
  } finally {
    await browser.close()
    fs.writeFileSync(results + '/echo.json', JSON.stringify(out, null, 2))
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
