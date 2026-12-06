// macOS release regression and timing: node macos-cwd.cjs CANDIDATE [BASELINE]
// The measured binaries bind to 127.0.0.1. Both use the same private core and fixture.
const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const { setTimeout: sleep } = require('node:timers/promises')

const [candidate, baseline] = process.argv.slice(2).map(file => fs.realpathSync(file))
if (process.platform !== 'darwin' || !candidate) throw Error('Usage on macOS: node macos-cwd.cjs CANDIDATE [BASELINE]')
const root = fs.realpathSync(fs.mkdtempSync('/tmp/mt-cwd-'))
const at = (...names) => path.join(root, ...names)
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
const env = {
  PATH: process.env.PATH, HOME: at('home'), TMPDIR: at('tmp'), TMUX_TMPDIR: at('tmp'),
  XDG_CONFIG_HOME: at('config'), XDG_DATA_HOME: at('data'), XDG_STATE_HOME: at('state'),
  XDG_RUNTIME_DIR: at('run'), HC_SOCKET: at('core.sock'), HC_SESSION: 'mac-cwd',
  RUST_TERMINAL_TTY_FILE: at('tty'), RUST_TERMINAL_CWD_FILE: at('cwd'),
  RUST_TERMINAL_TMUX_SOCKET: 'mac-cwd', LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
}
const run = (bin, ...args) => execFileSync(bin, args, { env, cwd: root, encoding: 'utf8', timeout: 8000 })
async function waitFor(test) {
  const end = Date.now() + 8000
  do {
    if (await test()) return
    await sleep(2)
  } while (Date.now() < end)
  throw Error('Timed out waiting for terminal or API')
}

async function freePort() {
  const listener = net.createServer()
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  const { port } = listener.address()
  await new Promise(resolve => listener.close(resolve))
  return port
}

async function terminal(port) {
  const started = performance.now()
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['tty'])
  ws.binaryType = 'arraybuffer'
  let text = ''
  ws.onopen = () => ws.send(JSON.stringify({ columns: 100, rows: 32 }))
  ws.onmessage = event => {
    const bytes = Buffer.from(event.data)
    if (bytes[0] === 48) text += bytes.subarray(1).toString()
  }
  try { await waitFor(() => text.includes('CWD-PROMPT> ')) }
  catch (error) { ws.close(); throw error }
  const tty = text.match(/\x1b\]7337;([^\x1b]+)\x1b\\/)?.[1]
  assert(tty?.startsWith('/dev/'))
  return {
    tty, startupMs: performance.now() - started,
    send: command => ws.send(Buffer.from('0' + command + '\r')),
    prompts: () => text.split('CWD-PROMPT> ').length - 1,
    close: () => ws.close(),
  }
}

async function request(port, tty, route) {
  const query = new URLSearchParams({ client_tty: tty, mux: 'tmux' })
  const response = await fetch(`http://127.0.0.1:${port}/api/${route}?${query}`, { signal: AbortSignal.timeout(5000) })
  if (route !== 'events') return response.json()
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let frame = ''
  try {
    while (!frame.includes('\n\n')) {
      const { done, value } = await reader.read()
      if (done) throw Error('SSE closed before the initial state')
      frame += value
    }
  } finally { await reader.cancel() }
  return JSON.parse(frame.split('\n\n')[0].slice(6))
}

async function sample(port, tty) {
  const cwd = await request(port, tty, 'cwd')
  const status = await request(port, tty, 'git/status')
  const event = await request(port, tty, 'events')
  return { cwd: cwd.cwd, branch: event.branch, path: event.path, files: status.unstaged?.map(row => row.file) }
}

async function nextPrompt(t, command) {
  const count = t.prompts()
  t.send(command)
  await waitFor(() => t.prompts() > count)
}

async function measure(executable, check, shell) {
  const port = await freePort()
  const server = spawn(executable, ['--port', String(port), '--shell', shell, '--static-dir', at('static')], { env, cwd: root, stdio: 'ignore' })
  const exited = new Promise(resolve => { server.once('exit', resolve); server.once('error', resolve) })
  const terminals = []
  const open = async () => { const t = await terminal(port); terminals.push(t); return t }
  try {
    await waitFor(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) })).ok }
      catch { return false }
    })
    const a = await open(), b = await open()
    assert.notEqual(a.tty, b.tty)
    await nextPrompt(a, 'cd -- ' + quote(at('A')))
    await nextPrompt(b, 'cd -- ' + quote(at('B')))
    const repos = [await sample(port, a.tty), await sample(port, b.tty)]
    await nextPrompt(a, 'cd -- ' + quote(at('alias-a')))
    await nextPrompt(b, 'cd -- ' + quote(at('alias-b')))
    const aliases = [await sample(port, a.tty), await sample(port, b.tty)]
    const gate = at('waiting')
    fs.rmSync(gate, { force: true })
    a.send('cd -- ' + quote(at('A')) + ' && : > ' + quote(gate) + ' && read -r answer')
    await waitFor(() => fs.existsSync(gate))
    const beforePrompt = await sample(port, a.tty)
    await nextPrompt(a, '')
    a.close()
    const newClient = await open()
    await nextPrompt(newClient, 'cd -- ' + quote(at('B')))
    const reconnect = await sample(port, newClient.tty)
    if (check) {
      assert.deepEqual(repos.map(r => r.cwd), [at('A'), at('B')])
      assert.deepEqual(repos.map(r => r.path), [at('A'), at('B')])
      assert.deepEqual(repos.map(r => r.branch), ['branch-A','branch-B'])
      assert.deepEqual(aliases.map(r => r.cwd), [at('alias-a'), at('alias-b')])
      assert.equal(beforePrompt.cwd, at('A'))
      assert.deepEqual(repos.map(r => r.files), [['marker-A'], ['marker-B']])
      assert.deepEqual(aliases.map(r => r.path), [at('alias-a'), at('alias-b')])
      assert.equal(beforePrompt.branch, 'branch-A')
      assert.equal(reconnect.branch, 'branch-B')
    }
    const batches = { same: [], alternating: [] }
    for (let i = 0; i < 8; i++) {
      for (const kind of Object.keys(batches)) {
        const n = 80, count = newClient.prompts(), started = performance.now()
        const commands = Array.from({ length: n }, (_, j) =>
          kind === 'same' ? ':' : (j % 2 ? 'cd ../A' : 'cd ../B'))
        newClient.send(commands.join('\r'))
        await waitFor(() => newClient.prompts() >= count + n).catch(error => { throw Error(`${shell} ${kind} had ${newClient.prompts()-count}/${n} prompts`, { cause: error }) })
        batches[kind].push((performance.now() - started) / n)
      }
    }
    // All variants now target the same repository, with the shared hook current.
    const requestMs = { cwd: [], 'git/status': [], events: [] }
    const routes = Object.keys(requestMs)
    for (let i = 0; i < 55; i++) {
      for (let j = 0; j < routes.length; j++) {
        const route = routes[(i + j) % routes.length]
        const started = performance.now()
        await request(port, newClient.tty, route)
        if (i >= 5) requestMs[route].push(performance.now() - started)
      }
    }
    return { shell, executable, repos, aliases, beforePrompt, reconnect, batchMsPerPrompt: batches, requestMs,
      startupMs: terminals.map(t => t.startupMs) }
  } finally {
    for (const t of terminals) t.close()
    server.kill()
    await exited
  }
}

async function main() {
  for (const name of ['home','tmp','config','data','state','run','static','physical','A','B']) fs.mkdirSync(at(name), { mode: 0o700 })
  for (const name of ['A','B']) {
    run('git','-C',at(name),'init','-q','-b','branch-' + name)
    run('git','-C',at(name),'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','empty','--allow-empty')
    fs.writeFileSync(at(name,'marker-' + name), name)
  }
  for (const name of ['alias-a','alias-b']) fs.symlinkSync(at('physical'), at(name), 'dir')
  fs.writeFileSync(at('home','.bashrc'), 'PS1="CWD-PROMPT> "\n')
  fs.writeFileSync(at('home','.zshrc'), 'PROMPT="CWD-PROMPT> "\n')
  run('hc','server','start')
  try {
    const results = []
    for (const shell of ['/bin/bash', '/bin/zsh']) {
      if (baseline) results.push(await measure(baseline, false, shell))
      results.push(await measure(candidate, true, shell))
    }
    console.log(JSON.stringify(results, null, 2))
  } finally { run('hc','server','stop') }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
  .finally(() => fs.rmSync(root, { force: true, recursive: true }))
