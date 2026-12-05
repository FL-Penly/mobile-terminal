const fs = require('node:fs')
const net = require('node:net')
const tls = require('node:tls')
for (const port of [7701, 7702]) {
  tls
    .createServer(
      {
        key: fs.readFileSync('/tmp/vpn-lab.key'),
        cert: fs.readFileSync('/tmp/vpn-lab.crt'),
      },
      (client) => {
        const upstream = net.connect(
          port === 7702 && process.env.VPN_UPDATE_DIR ? 7704 : port,
          '127.0.0.1',
        )
        const record = fs.createWriteStream(
          process.env.VPN_RESULTS + '/http-headers.jsonl',
          { flags: 'a' },
        )
        let current = ''
        client.on('data', (b) => {
          const head = b.subarray(0, 4096).toString()
          const m = /^GET (\S+) HTTP/.exec(head)
          if (m) {
            current = m[1].split('?')[0]
            record.write(
              JSON.stringify([
                Date.now(),
                port,
                'GET',
                current,
                /^if-none-match:/im.test(head),
              ]) + '\n',
            )
          }
        })
        upstream.on('data', (b) => {
          const m = /^HTTP\/1\.1 (\d+)/.exec(b.subarray(0, 25).toString())
          if (m)
            record.write(
              JSON.stringify([
                Date.now(),
                port,
                'response',
                current,
                Number(m[1]),
              ]) + '\n',
            )
        })
        client.on('close', () => record.end())
        client.on('error', () => upstream.destroy())
        upstream.on('error', () => client.destroy())
        client.on('close', () => upstream.destroy())
        upstream.on('close', () => client.destroy())
        client.pipe(upstream).pipe(client)
      },
    )
    .listen(port + 20, '127.0.0.1')
}
