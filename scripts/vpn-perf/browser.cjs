/* Run inside the private benchmark namespace. The app never receives scripted input outside it. */
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH)
const [portArg, profile, output, scene = 'matrix', historyArg = '2200'] =
  process.argv.slice(2)
const port = Number(portArg)
if (
  ![7701, 7702].includes(port) ||
  process.env.HC_SOCKET !== '/tmp/vpn-core.sock' ||
  !fs.existsSync('/tmp/vpn-core.sock')
)
  throw Error('Missing isolated core')
const limit = Number(process.env.VPN_FIXED_ROWS || 0)
if (!Number.isSafeInteger(limit) || limit < 0) throw Error('Invalid row limit')
const lab = process.env.LAB
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hc = (...args) =>
  JSON.parse(
    execFileSync('hc', args, {
      encoding: 'utf8',
      cwd: process.env.VPN_FIXTURE || path.join(lab, 'fixture'),
    }),
  )
const transport = process.env.VPN_TRANSPORT
const remote = output + '.remote'
const result = {
  port,
  profile,
  scene,
  history: Number(historyArg),
  probes: [],
  events: [],
  requests: [],
  tasks: [],
  openings: [],
}
function save() {
  fs.writeFileSync(output, JSON.stringify(result, null, 2))
}
async function api(route, method, body) {
  const res = await fetch('http://127.0.0.1:8474' + route, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  if (!res.ok) throw Error(route + ' ' + res.status + ' ' + (await res.text()))
  return res.text()
}
const proxy = '/proxies/vpn' + port
async function shape() {
  const proxies = JSON.parse(await api('/proxies', 'GET'))
  if (proxies['vpn' + port]) await api(proxy, 'DELETE')
  await api('/proxies', 'POST', {
    name: 'vpn' + port,
    listen: '127.0.0.1:' + (port + 10),
    upstream:
      '127.0.0.1:' +
      (process.env.VPN_TRACE ? 7706 : transport === 'https' ? port + 20 : port),
  })
  for (const stream of ['upstream', 'downstream']) {
    const [latency, rate] = { P0: [25, 0], P1: [150, 128], P2: [400, 32] }[
      profile
    ]
    await api(proxy + '/toxics', 'POST', {
      name: 'lag-' + stream,
      type: 'latency',
      stream,
      attributes: { latency, jitter: 0 },
    })
    if (rate)
      await api(proxy + '/toxics', 'POST', {
        type: 'bandwidth',
        stream,
        attributes: { rate },
      })
  }
}
;(async () => {
  await shape()
  const term = hc(
    'run',
    '--bg',
    `python3 '${__dirname}/workload.py' '${remote}' --history ${Number(historyArg)} --burst ${['saturation', 'flashes'].includes(scene) ? 24 : 1} --limit ${limit}`,
  )
  let browser,
    bytes = 0,
    frames = 0
  result.prefixes = {}
  try {
    browser = await chromium.launch({
      executablePath: '/opt/google/chrome/chrome',
      headless: true,
      args: [
        '--no-sandbox',
        ...(transport === 'https' ? ['--ignore-certificate-errors'] : []),
        '--disable-gpu',
        '--disable-webgl',
        '--disable-3d-apis',
        '--host-resolver-rules=MAP vpn.test 127.0.0.1',
      ],
    })
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      ignoreHTTPSErrors: true,
      serviceWorkers: transport ? 'allow' : 'block',
    })
    await ctx.addInitScript((trace) => {
      window.seen = {}
      window.longs = []
      window.consumed = []
      new PerformanceObserver((list) =>
        window.longs.push(
          ...list.getEntries().map((x) => [x.startTime, x.duration]),
        ),
      ).observe({ type: 'longtask' })
      new MutationObserver(() => {
        const s = document.querySelector('.xterm-rows')?.textContent || ''
        if (trace) {
          const rows = Array.from(s.matchAll(/R(\d{5})/g), (m) => Number(m[1]))
          const last = rows.at(-1)
          if (last && last !== window.consumed.at(-1)?.[1])
            window.consumed.push([Date.now(), last])
        }
        for (const m of s.matchAll(/ACK-([a-z])!|HALTED|LAB READY/g))
          window.seen[m[1] || m[0]] ??= Date.now()
      }).observe(document, {
        childList: true,
        subtree: true,
        characterData: true,
      })
    }, Boolean(process.env.VPN_TRACE))
    if (process.env.VPN_DEFER_META === '1')
      await ctx.addInitScript(() => {
        const original = window.fetch
        window.fetch = async (...args) => {
          if (
            String(args[0]).startsWith('/api/herdr/list') ||
            String(args[0]).startsWith('/api/diff?metadata_only')
          )
            await new Promise((r) => setTimeout(r, 1700))
          return original(...args)
        }
      })
    const page = await ctx.newPage()
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Network.enable')
    cdp.on('Network.responseReceivedExtraInfo', (e) => {
      if (e.statusCode === 304) result.events.push([Date.now(), '304'])
    })
    page.on('request', (r) =>
      result.requests.push([Date.now(), r.method(), new URL(r.url()).pathname]),
    )
    page.on('pageerror', (e) =>
      result.events.push([Date.now(), 'error', String(e)]),
    )
    page.on('websocket', (ws) => {
      result.events.push([Date.now(), 'ws-start'])
      ws.on('close', () => result.events.push([Date.now(), 'close']))
      ws.on('framereceived', (e) => {
        bytes += e.payload.length
        frames++
        const p = String.fromCharCode(e.payload[0])
        result.prefixes[p] = (result.prefixes[p] || 0) + 1
        if (process.env.VPN_TRACE)
          (result.browserWire ??= []).push([Date.now(), e.payload.length])
      })
      ws.on('framesent', (e) => {
        if (
          result.init === undefined &&
          e.payload.toString().includes('columns')
        )
          result.init = e.payload.toString()
      })
    })
    const input = page.locator('.xterm-helper-textarea')
    const visible = async (key) => {
      await page.waitForFunction((k) => window.seen[k], key, {
        polling: 10,
        timeout: 25000,
      })
      return page.evaluate((k) => window.seen[k], key)
    }
    async function probe(key, op) {
      const start = Date.now()
      await input.press(key === 'stop' ? 'Control+c' : key)
      const paint = await visible(key === 'stop' ? 'HALTED' : key)
      const line = fs
        .readFileSync(remote, 'utf8')
        .trim()
        .split('\n')
        .reverse()
        .find((s) => s.startsWith(key + ' '))
      result.probes.push({
        op,
        key,
        start,
        remoteMs: line ? Number(line.split(' ')[1]) - start : null,
        visibleMs: paint - start,
      })
      save()
      return paint
    }
    const url =
      (transport ? transport + '://vpn.test:' : 'http://127.0.0.1:') +
      (port + 10) +
      '/?mux=herdr&pane=' +
      term.address
    for (const [op, key] of ['matrix', 'access'].includes(scene)
      ? [
          ['cold', 'a'],
          ['reload', 'b'],
        ]
      : [['cold', 'a']]) {
      const before = bytes,
        start = Date.now()
      const response = await (op === 'cold' ? page.goto(url) : page.reload())
      const screen = await visible('LAB READY')
      const paint = await probe(key, op)
      result.openings.push({
        op,
        start,
        ready: screen - start,
        usable: paint - start,
        wsBytes: bytes - before,
        encoding: response.headers()['content-encoding'],
        timings: await page.evaluate(() => window.vibetermStartup()),
      })
      save()
    }
    if (scene === 'access') {
      const before = Date.now()
      await delay(7000)
      result.access = {
        since: before,
        transport,
        opens: result.events.filter((x) => x[1] === 'ws-start').length,
        ...(await page.evaluate(() => ({
          secure: isSecureContext,
          controlled: !!navigator.serviceWorker?.controller,
          cacheSupported: !!window.caches,
          navigation: performance.getEntriesByType('navigation')[0].type,
        }))),
      }
      await probe('k', 'settled')
    }
    if (scene === 'matrix') {
      await probe('c', 'idle')
      const visibility = async (visible) =>
        page.evaluate((v) => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => (v ? 'visible' : 'hidden'),
          })
          document.dispatchEvent(new Event('visibilitychange'))
        }, visible)
      for (const [op, key] of [
        ['static', 'd'],
        ['busy', 'g'],
      ]) {
        if (op === 'busy') {
          await input.press('B')
          await delay(2200)
          if (!fs.readFileSync(remote, 'utf8').includes('row-100 '))
            throw Error('Output did not start')
          await probe('e', 'streamInput')
        }
        await visibility(false)
        const hidden = Date.now(),
          counts = [bytes, result.requests.length]
        await delay(10000)
        const before = bytes,
          start = Date.now()
        await visibility(true)
        await page.waitForFunction(
          () => document.querySelector('[title="Connected"]'),
          null,
          { polling: 10, timeout: 20000 },
        )
        const paint = await probe(key, op)
        result.openings.push({
          op,
          start,
          usable: paint - start,
          wsBytes: bytes - before,
          hiddenBytes: before - counts[0],
          hiddenRequests: result.requests.filter(
            (r) => r[0] >= hidden && r[0] < start,
          ).length,
        })
      }
      await probe('stop', 'interrupt')
      const idle = [bytes, frames, result.requests.length]
      await delay(5500)
      result.idle = {
        ms: 5500,
        bytes: bytes - idle[0],
        frames: frames - idle[1],
        requests: result.requests.length - idle[2],
      }
    }
    if (scene === 'flashes') {
      const keys = Array.from('bcdefghijklmnopqrstuvwxyz')
      await input.press('B')
      await delay(1500)
      const starts = []
      for (const key of keys) {
        starts.push(Date.now())
        await input.press(key)
        await delay(160)
      }
      await probe('stop', 'interrupt')
      const seen = await page.evaluate(() => window.seen)
      const journal = new Map(
        fs
          .readFileSync(remote, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split(' ')),
      )
      result.flashes = keys.map((key, i) => {
        if (!journal.has(key)) throw Error('Remote key missing: ' + key)
        return {
          key,
          remoteMs: Number(journal.get(key)) - starts[i],
          visibleMs: seen[key] ? seen[key] - starts[i] : null,
        }
      })
      const stored = await page.evaluate(() => {
        const el = document.querySelector('.xterm').parentElement
        let fiber =
          el[Object.keys(el).find((k) => k.startsWith('__reactFiber'))]
        while (fiber) {
          for (let hook = fiber.memoizedState; hook; hook = hook.next) {
            const buf = hook.memoizedState?.current?.buffer?.active
            if (buf)
              return Array.from(
                { length: buf.length },
                (_, i) => buf.getLine(i)?.translateToString(true) ?? '',
              ).join('\n')
          }
          fiber = fiber.return
        }
        throw Error('Missing xterm buffer')
      })
      result.inScrollback = Array.from(
        stored.matchAll(/ACK-([a-z])!/g),
        (m) => m[1],
      )
    }
    if (scene === 'saturation') {
      await input.press('B')
      await delay(2700)
      const before = bytes
      const keyAt = Date.now()
      await input.press('e')
      await delay(100)
      const stopAt = Date.now()
      await input.press('Control+c')
      await visible('HALTED')
      const seen = await page.evaluate(() => window.seen)
      const journal = fs
        .readFileSync(remote, 'utf8')
        .trim()
        .split('\n')
        .map((s) => s.split(' '))
      for (const [op, key, start] of [
        ['saturatedInput', 'e', keyAt],
        ['saturatedInterrupt', 'stop', stopAt],
      ]) {
        const remoteAt = journal.find((s) => s[0] === key)?.[1]
        const painted = seen[key === 'stop' ? 'HALTED' : key]
        result.probes.push({
          op,
          key,
          start,
          remoteMs: remoteAt ? Number(remoteAt) - start : null,
          visibleMs: painted ? painted - start : null,
        })
      }
      if (limit && !journal.some(([key]) => key === 'row-' + limit))
        throw Error('Fixed output incomplete')
      if (process.env.VPN_VERIFY_LINES === '1') {
        const lines = await page.evaluate(() => {
          const el = document.querySelector('.xterm').parentElement
          let fiber =
            el[Object.keys(el).find((k) => k.startsWith('__reactFiber'))]
          while (fiber) {
            for (let hook = fiber.memoizedState; hook; hook = hook.next) {
              const buf = hook.memoizedState?.current?.buffer?.active
              if (buf)
                return Array.from(
                  { length: buf.length },
                  (_, i) => buf.getLine(i)?.translateToString(true) ?? '',
                ).filter((line) => /^R1[0-9]{4} /.test(line))
            }
            fiber = fiber.return
          }
          throw Error('Missing xterm buffer')
        })
        const { createHash } = require('node:crypto')
        const digest = (text, encoding) =>
          createHash('sha256').update(text).digest(encoding)
        const expected = Array.from({ length: limit }, (_, i) => {
          const n = String(10000 + i)
          return 'R' + n + ' ' + digest(n, 'base64')
        })
        result.rendered = {
          lines: lines.length,
          actual: digest(lines.join('\n'), 'hex'),
          expected: digest(expected.join('\n'), 'hex'),
        }
        if (result.rendered.actual !== result.rendered.expected)
          throw Error('Saturated xterm output mismatch')
      }
      result.drainBytes = bytes - before
      result.rowCheckpoints = journal.filter((s) =>
        s[0].startsWith('row-'),
      ).length
    }
    if (scene === 'outages') {
      const url = proxy + '/toxics/lag-'
      for (const dir of ['upstream', 'downstream'])
        await api(url + dir, 'POST', {
          attributes: { latency: 60000, jitter: 0 },
        })
      const initialOpens = result.events.filter(
        (e) => e[1] === 'ws-start',
      ).length
      const sent = Date.now()
      await input.press('h')
      await delay(3000)
      const start = Date.now(),
        before = bytes
      for (const dir of ['upstream', 'downstream'])
        await api(url + dir, 'POST', {
          attributes: {
            latency: { P0: 25, P1: 150, P2: 400 }[profile],
            jitter: 0,
          },
        })
      const paint = await visible('h')
      result.buffered = {
        sent,
        start,
        usable: paint - start,
        bytes: bytes - before,
        newSockets:
          result.events.filter((e) => e[1] === 'ws-start').length -
          initialOpens,
      }
      const closes = result.events.filter((e) => e[1] === 'close').length
      await api(proxy, 'POST', { enabled: false })
      await delay(1000)
      const restore = Date.now(),
        prior = bytes
      await api(proxy, 'POST', { enabled: true })
      await page.waitForFunction(
        () => document.querySelector('[title="Connected"]'),
        null,
        { polling: 10, timeout: 20000 },
      )
      const ack = await probe('j', 'reconnected')
      const keys = fs
        .readFileSync(remote, 'utf8')
        .trim()
        .split('\n')
        .map((s) => s.split(' ')[0])
      result.reset = {
        restore,
        usable: ack - restore,
        bytes: bytes - prior,
        closes: result.events.filter((e) => e[1] === 'close').length - closes,
        pane: term.address,
        displayedPane: new URL(page.url()).searchParams.get('pane'),
        counts: ['h', 'j'].map((k) => keys.filter((x) => x === k).length),
      }
      if (
        result.buffered.newSockets !== 0 ||
        result.reset.closes < 1 ||
        result.reset.displayedPane !== term.address ||
        result.reset.counts.some((n) => n !== 1)
      )
        throw Error('Outage/session invariant failed')
    }
    if (process.env.VPN_TRACE)
      result.consumed = await page.evaluate(() => window.consumed)
    result.tasks = await page.evaluate(() => window.longs)
    result.ok = true
  } catch (e) {
    result.error = String(e.stack || e)
    process.exitCode = 1
  } finally {
    await browser?.close()
    hc('kill', term.address)
    save()
  }
})().catch((e) => {
  result.error = String(e.stack || e)
  save()
  process.exitCode = 1
})
