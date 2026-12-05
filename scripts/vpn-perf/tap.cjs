const net = require('node:net'),
  fs = require('node:fs')
const log = fs.createWriteStream(process.env.VPN_RESULTS + '/rust-wire.jsonl')
net
  .createServer((client) => {
    const server = net.connect(7704, '127.0.0.1')
    let ws = false
    client.on('data', (buf) => {
      if (buf.subarray(0, 8).toString() === 'GET /ws?') ws = true
    })
    server.on('data', (buf) => {
      if (ws) log.write(JSON.stringify([Date.now(), buf.length]) + '\n')
    })
    client.on('error', () => server.destroy())
    server.on('error', () => client.destroy())
    client.on('close', () => server.destroy())
    server.on('close', () => client.destroy())
    client.pipe(server).pipe(client)
  })
  .listen(7706, '127.0.0.1')
