const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH),
  fs = require('node:fs'),
  { execFileSync } = require('node:child_process')
;(async () => {
  const pane = JSON.parse(execFileSync('hc', ['run', '--bg', 'bash'])).address
  const browser = await chromium.launch({
    executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-gpu', '--disable-webgl'],
  })
  const rows = []
  try {
    for (const port of [7703, 7704]) {
      const p = await browser.newPage({
          viewport: { width: 390, height: 844 },
          serviceWorkers: 'block',
        }),
        sent = [],
        received = []
      p.on('websocket', (ws) => {
        ws.on('framesent', (f) => {
          if (sent.length < 2) sent.push(f.payload.toString())
        })
        ws.on('framereceived', (f) => received.push(f.payload[0]))
      })
      await p.goto('http://127.0.0.1:' + port + '/?mux=herdr&pane=' + pane)
      await p.waitForFunction(
        () =>
          document.querySelector('.xterm-rows')?.textContent.trim().length > 0,
      )
      const input = p.locator('.xterm-helper-textarea')
      await input.pressSequentially("printf 'MIXED_%s\\n' '" + port + "'")
      await input.press('Enter')
      await p.waitForFunction(
        (port) =>
          document
            .querySelector('.xterm-rows')
            ?.textContent.includes('MIXED_' + port),
        port,
      )
      rows.push({ port, sent, received: [...new Set(received)] })
      await p.close()
    }
  } finally {
    await browser.close()
    fs.writeFileSync(
      process.env.VPN_RESULTS + '/mixed.json',
      JSON.stringify(rows, null, 2),
    )
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
