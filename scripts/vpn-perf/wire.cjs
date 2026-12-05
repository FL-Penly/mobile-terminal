// Verify each decoded attachment against bytes from its own core tap.
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const { createHash } = require('node:crypto'),
  { execFileSync } = require('node:child_process')
const front = path.resolve(__dirname, '../../frontend')
const { AttachCache } = require(front + '/src/utils/attach-cache.ts')
const { Inflate } = require(front + '/node_modules/fflate')
const results = process.env.VPN_RESULTS
assert.equal(process.env.HC_SOCKET, '/tmp/vpn-core.sock')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function hc(...args) {
  return JSON.parse(execFileSync('hc', args, { encoding: 'utf8' }))
}
function capture(
  port,
  pane,
  features,
  previous = [],
  geometry = [52, 46],
  plain = false,
) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      'ws://127.0.0.1:' +
        (port === 7702 && !plain ? 7704 : port) +
        '/ws' +
        (plain ? '' : '?mux=herdr&pane=' + pane),
      ['tty'],
    )
    ws.binaryType = 'arraybuffer'
    let packed = false,
      wire = 0,
      timer
    const chunks = [],
      cache = new AttachCache()
    const finish = () => {
      clearTimeout(deadline)
      ws.close()
      const bytes = Buffer.concat(chunks)
      resolve({
        digest: createHash('sha256').update(bytes).digest('hex'),
        len: bytes.length,
        wire,
        cache: [...cache.blocks],
        bytes,
      })
    }
    const deadline = setTimeout(() => {
      ws.close()
      reject(Error('no terminal data'))
    }, 6000)
    const decode = (b) => {
      if (b.length) chunks.push(packed ? cache.unpack(b, previous) : b)
    }
    const inflate = new Inflate(decode)
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          columns: geometry[0],
          rows: geometry[1],
          features,
          blocks: previous.map(([k]) => k),
        }),
      )
    ws.onmessage = (e) => {
      try {
        const b = new Uint8Array(e.data)
        wire += b.length
        if (b[0] === 52) return
        packed = b[0] === 54 || b[0] === 55
        if (b[0] === 53 || b[0] === 54) inflate.push(b.subarray(1))
        else if (b[0] === 48 || b[0] === 55) decode(b.subarray(1))
        else return
        clearTimeout(timer)
        timer = setTimeout(finish, 160)
      } catch (err) {
        clearTimeout(deadline)
        clearTimeout(timer)
        ws.close()
        reject(err)
      }
    }
    ws.onerror = () => {
      clearTimeout(deadline)
      reject(Error('websocket failed'))
    }
  })
}
async function verified(pane, features, previous = [], geometry = [52, 46]) {
  const existing = new Set(
    fs.readdirSync(results).filter((f) => f.endsWith('.stream')),
  )
  const captured = await capture(7702, pane, features, previous, geometry)
  await sleep(150)
  const matches = []
  for (const file of fs
    .readdirSync(results)
    .filter((f) => f.endsWith('.stream') && !existing.has(f))) {
    const data = fs.readFileSync(path.join(results, file))
    const newline = data.indexOf(10)
    if (newline < 0) continue
    let pos = newline + 1,
      channel = null
    const parts = []
    while (pos + 9 <= data.length) {
      const ch = data.readUInt32LE(pos),
        kind = data[pos + 4],
        n = data.readUInt32LE(pos + 5)
      pos += 9
      if (n > data.length - pos) break
      const body = data.subarray(pos, pos + n)
      pos += n
      if (ch === 0) {
        try {
          channel = JSON.parse(body).result.channel
        } catch {}
      } else if (ch === channel && kind === 0) parts.push(body)
    }
    if (parts.length) matches.push(Buffer.concat(parts))
  }
  assert.equal(matches.length, 1, 'one core attachment')
  assert.ok(
    matches[0].equals(captured.bytes),
    'decoder bytes differ from this attachment',
  )
  return captured
}
function metrics(pid) {
  const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(' ')
  const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8')
  const children = execFileSync('ps', ['-o', 'comm=', '--ppid', String(pid)], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
  return {
    time: Date.now(),
    ticks: Number(stat[13]) + Number(stat[14]),
    rssKB: Number(status.match(/VmRSS:\s+(\d+)/)[1]),
    threads: Number(status.match(/Threads:\s+(\d+)/)[1]),
    fds: fs.readdirSync('/proc/' + pid + '/fd').length,
    children,
  }
}
;(async () => {
  const out = { cases: [], resources: [] },
    dict = ['deflate', 'attach-cache']
  const save = () =>
    fs.writeFileSync(
      path.join(results, 'wire.json'),
      JSON.stringify(out, null, 2),
    )
  for (const [kind, cmd] of [
    ['normal', `python3 '${__dirname}/workload.py' /tmp/vpn-normal.log`],
    ['alternate', `python3 '${__dirname}/workload.py' /tmp/vpn-alt.log --alt`],
    ['shell', 'bash --norc'],
    ['vim', 'vim -u NONE -i NONE /tmp/vpn-buffer'],
    ['claude', 'bash -c \'"$VPN_CLAUDE_BIN"; echo CLAUDE_EXIT=$?; sleep 60\''],
    ['codex', process.env.VPN_CODEX_BIN],
  ]) {
    let pane
    try {
      pane = hc('run', '--bg', cmd).address
      await sleep(['claude', 'codex'].includes(kind) ? 2200 : 400)
      if (hc('get', pane).state !== 'live')
        throw Error('fixture process exited')
      await capture(7701, pane, [])
      const raw = await capture(7701, pane, [])
      const cold = await verified(pane, dict),
        warm = await verified(pane, dict, cold.cache)
      out.cases.push({
        kind,
        pane,
        len: raw.len,
        raw: raw.digest,
        cold: cold.digest,
        warm: warm.digest,
        coldWire: cold.wire,
        warmWire: warm.wire,
        excerpt: ['claude', 'codex'].includes(kind)
          ? raw.bytes
              .toString()
              .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
              .slice(-320)
          : undefined,
      })
      if (['normal', 'alternate', 'shell'].includes(kind)) {
        assert.equal(raw.digest, cold.digest)
        assert.equal(raw.digest, warm.digest)
      }
      if (kind === 'normal') {
        hc('keys', pane, 'a')
        await sleep(160)
        const moved = await verified(pane, dict, warm.cache)
        const oracle = await capture(7701, pane, [])
        assert.equal(moved.digest, oracle.digest)
        const short = await capture(7702, pane, [], [], [75, 30])
        const resized = await verified(pane, dict, moved.cache, [75, 30])
        assert.equal(resized.digest, short.digest)
        const older = await (
          await fetch(
            'http://127.0.0.1:7702/api/herdr/page-up?pane=' +
              pane +
              '&before=1000',
          )
        ).json()
        assert.ok(older.lines.length === 200)
        out.cases.push({
          kind: 'shift/resize/page',
          moved: moved.digest,
          resized: resized.digest,
          page: [older.lines[0], older.lines.at(-1)],
          cursor: older.cursor,
        })
      }
    } catch (e) {
      out.cases.push({ kind, error: String(e) })
    } finally {
      if (pane && hc('get', pane).state === 'live') hc('kill', pane)
      save()
    }
  }
  const pane = hc('run', '--bg', 'bash --norc').address
  for (const [port, variant] of [
    [7701, 'base'],
    [7702, 'candidate'],
  ]) {
    const pid = Number(
      fs.readFileSync(path.join(results, variant + '.pid'), 'utf8'),
    )
    for (const plain of [false, true]) {
      await capture(port, pane, dict, [], [52, 46], plain)
      await sleep(700)
      const idleStart = metrics(pid)
      await sleep(3000)
      const before = metrics(pid)
      const checkpoints = []
      for (let n = 1; n <= 20; n++) {
        await capture(port, pane, dict, [], [52, 46], plain)
        if (n % 10 === 0) {
          await sleep(700)
          checkpoints.push(metrics(pid))
        }
      }
      await sleep(12000)
      out.resources.push({
        variant,
        plain,
        idleStart,
        before,
        checkpoints,
        afterQuiet: metrics(pid),
      })
      save()
    }
  }
  hc('kill', pane)
  if (out.cases.some((c) => c.error)) process.exitCode = 1
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
