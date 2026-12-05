const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto'),
  { execFileSync } = require('node:child_process')
const front = path.resolve(__dirname, '../../frontend')
const { AttachCache } = require(front + '/src/utils/attach-cache.ts'),
  { Inflate } = require(front + '/node_modules/fflate')
const digest = (b) => crypto.createHash('sha256').update(b).digest()
const expected = Buffer.from(
  Buffer.concat(
    Array.from({ length: 24576 }, (_, i) => digest(String(i))),
  ).toString('base64'),
)
const results = process.env.VPN_RESULTS
const hc = (...args) =>
  JSON.parse(execFileSync('hc', args, { encoding: 'utf8' }))
async function trial(port, plain) {
  let pane
  const cmd = "python3 '" + __dirname + "/bulk.py'"
  if (!plain) pane = hc('run', '--bg', cmd).address
  const ws = new WebSocket(
    'ws://127.0.0.1:' + port + '/ws' + (plain ? '' : '?mux=herdr&pane=' + pane),
    ['tty'],
  )
  ws.binaryType = 'arraybuffer'
  let packed = false,
    started = 0,
    size = 0,
    prefix = '',
    sent = false,
    parts = []
  const cache = new AttachCache()
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error('bulk timeout; decoded ' + size + ' bytes')),
        10000,
      )
      const consume = (input) => {
        let b = Buffer.from(packed ? cache.unpack(input, []) : input)
        if (!started) {
          prefix += b.toString()
          if (plain && !sent && prefix.includes('/dev/')) {
            sent = true
            ws.send(Buffer.from('0' + cmd + '\r'))
            prefix = ''
            return
          }
          if (
            prefix.includes('BULK READY') &&
            !prefix.includes('BULKBEGIN\n')
          ) {
            ws.send(Buffer.from('0x'))
            prefix = ''
            return
          }
          const at = prefix.indexOf('BULKBEGIN\n')
          if (at < 0) return
          b = Buffer.from(prefix.slice(at + 10))
          started = performance.now()
        }
        parts.push(b)
        size += b.length
        if (size >= expected.length + 8) {
          const actual = Buffer.concat(parts)
          clearTimeout(timer)
          const ms = performance.now() - started
          resolve({
            port,
            plain,
            bytes: expected.length,
            ms,
            MiBps: expected.length / 1048576 / (ms / 1000),
            match: actual.subarray(0, expected.length).equals(expected),
            end: actual
              .subarray(expected.length, expected.length + 8)
              .toString(),
          })
        }
      }
      const inflate = new Inflate(consume)
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            columns: 80,
            rows: 24,
            features: ['deflate', 'attach-cache'],
          }),
        )
      ws.onmessage = (e) => {
        const b = new Uint8Array(e.data)
        packed = b[0] === 54 || b[0] === 55
        if (b[0] === 54 || b[0] === 53) inflate.push(b.subarray(1))
        else if (b[0] === 48 || b[0] === 55) consume(b.subarray(1))
      }
    })
  } finally {
    ws.close()
    if (pane && hc('get', pane).state === 'live') hc('kill', pane)
  }
}
;(async () => {
  const rows = []
  for (let r = 1; r <= 3; r++)
    for (const port of r === 2 ? [7702, 7701] : [7701, 7702])
      for (const plain of [true, false]) {
        try {
          rows.push({ r, ...(await trial(port, plain)) })
        } catch (e) {
          rows.push({ r, port, plain, error: String(e) })
        }
        fs.writeFileSync(
          results + '/throughput.json',
          JSON.stringify(rows, null, 2),
        )
      }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
