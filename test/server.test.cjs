// Server tests: the real server.js, in-process, with fake `herdr` and `claude`
// programs, a throwaway HOME for transcripts, and no polling loop of its own.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), net = require('net')
const { spawn } = require('child_process')
const test = require('node:test'), assert = require('node:assert/strict')
const { EventEmitter } = require('events')

// ---- sandbox: HOME, config, fake CLIs (they read their answers from FAKE/*.json) ----
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'village-test-'))
const FAKE = path.join(TMP, 'fake'), HOME = path.join(TMP, 'home'), PROJECTS = path.join(HOME, '.claude', 'projects')
fs.mkdirSync(FAKE, { recursive: true }); fs.mkdirSync(PROJECTS, { recursive: true })
const bin = (name, body) => { const f = path.join(FAKE, name); fs.writeFileSync(f, `#!${process.execPath}\n${body}`); fs.chmodSync(f, 0o755); return f }
const herdrBin = bin('herdr', `
const fs = require('fs'), path = require('path'), dir = ${JSON.stringify(FAKE)}, a = process.argv.slice(2)
if (fs.existsSync(path.join(dir, 'herdr-fail'))) { console.error('herdr is down'); process.exit(1) }
const out = r => console.log(JSON.stringify({ result: r }))
if (a[0] === 'agent' && a[1] === 'list') out({ agents: JSON.parse(fs.readFileSync(path.join(dir, 'herdr.json'), 'utf8')) })
else if (a[0] === 'pane' && a[1] === 'process-info') {
  const pids = JSON.parse(fs.readFileSync(path.join(dir, 'pids.json'), 'utf8'))
  out({ process_info: { foreground_processes: pids[a[3]] ? [{ pid: pids[a[3]] }] : [] } })
} else out({})`)
const claudeBin = bin('claude', `
const fs = require('fs'), path = require('path'), dir = ${JSON.stringify(FAKE)}
if (fs.existsSync(path.join(dir, 'claude-fail'))) process.exit(1)
if (process.argv[2] === 'agents') console.log(fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8'))`)
const write = (f, v) => fs.writeFileSync(path.join(FAKE, f), JSON.stringify(v))
const houseDir = path.join(TMP, 'house'); fs.mkdirSync(houseDir)
const configFile = path.join(TMP, 'config.json')
fs.writeFileSync(configFile, JSON.stringify({ herdrBin, claudeBin, houses: [{ name: 'Home', dir: houseDir }, { name: 'Others' }] }))
process.env.HOME = HOME
process.env.VILLAGE_CONFIG = configFile
process.env.VILLAGE_DATA_DIR = path.join(TMP, 'data')
// valid JSON, wrong shape: used to make the "finished today" count NaN
fs.mkdirSync(process.env.VILLAGE_DATA_DIR); fs.writeFileSync(path.join(process.env.VILLAGE_DATA_DIR, 'stats.json'), '{}')

const village = require('../server.js')
const { server, TOKEN } = village
let port
test.before(() => new Promise(r => server.listen(0, '127.0.0.1', () => { port = server.address().port; r() })))
test.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(TMP, { recursive: true, force: true }) })

// one request; returns { status, headers, body }
function req(method, p, { host, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: host || `127.0.0.1:${port}`, ...headers } }, res => {
      let s = ''; res.on('data', c => { s += c }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: s }))
    })
    r.on('error', reject)
    if (data) r.write(data)
    r.end()
  })
}
const post = (p, body, extra = {}) => req('POST', p, { body, headers: { 'Content-Type': 'application/json', 'X-Village': TOKEN, Origin: `http://127.0.0.1:${port}`, ...extra } })

// ---- 1. DNS rebinding / cross-site ----
test('only answers to 127.0.0.1 and localhost (DNS rebinding)', async () => {
  write('sessions.json', []); write('herdr.json', []); write('pids.json', {})
  assert.equal((await req('GET', '/api/state', { host: 'attacker.example:' + port })).status, 421)
  assert.equal((await req('GET', '/', { host: 'evil.test' })).status, 421)
  assert.equal((await req('GET', '/api/state')).status, 200)
  assert.equal((await req('GET', '/api/state', { host: `localhost:${port}` })).status, 200)
})

test('POSTs need this page token and a same-site Origin', async () => {
  assert.equal((await post('/api/agent/x/stop', {}, { 'X-Village': '1' })).status, 403, 'old fixed header is refused')
  assert.equal((await post('/api/agent/x/stop', {}, { 'X-Village': '' })).status, 403)
  assert.equal((await post('/api/agent/x/stop', {}, { Origin: 'https://evil.example' })).status, 403)
  const ok = await post('/api/agent/x/stop', {})
  assert.equal(ok.status, 500); assert.match(ok.body, /gone/, 'gets past the checks to the action')
})

test('the page carries the token; responses carry a strict CSP', async () => {
  const page = await req('GET', '/')
  assert.equal(page.status, 200)
  assert.ok(page.body.includes(`<meta name="village-token" content="${TOKEN}">`))
  for (const r of [page, await req('GET', '/api/state'), await req('GET', '/nope')]) {
    assert.match(r.headers['content-security-policy'], /default-src 'self'.*script-src 'self'.*frame-ancestors 'none'/)
    assert.equal(r.headers['x-content-type-options'], 'nosniff')
  }
  const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8')
  assert.doesNotMatch(app, /style="|<style|\son[a-z]+="/, 'no inline styles or handlers (the CSP would block them)')
})

// ---- 2. malformed requests don't crash it ----
test('a malformed request target gets a 400 and the server keeps running', async () => {
  const raw = await new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`GET // HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`))
    let d = ''; s.on('data', c => { d += c }); s.on('end', () => resolve(d)); s.on('error', reject)
  })
  assert.match(raw, /^HTTP\/1.1 400/)
  assert.equal((await req('GET', '/api/state')).status, 200)
})

// ---- 8. request bodies ----
test('bodies: too large is 413, bad JSON is 400, non-objects are 400', async () => {
  assert.equal((await post('/api/new', 'x'.repeat((1 << 20) + 10))).status, 413)
  assert.equal((await post('/api/new', '{nope')).status, 400)
  assert.equal((await post('/api/new', '[1,2]')).status, 400)
  assert.equal((await post('/api/new', 'null')).status, 400)
})

test('a multi-byte character split across chunks survives', async () => {
  const r = new EventEmitter()
  const p = village.readBody(r)
  const buf = Buffer.from(JSON.stringify({ text: 'héllo 日本' }))
  const cut = buf.indexOf(0xa9)   // inside é
  r.emit('data', buf.subarray(0, cut)); r.emit('data', buf.subarray(cut)); r.emit('end')
  assert.deepEqual(await p, { text: 'héllo 日本' })
})

// ---- 7. /api/new folder checks ----
test('/api/new wants an absolute path to an existing folder', async () => {
  const rel = await post('/api/new', { house: 'Home', cwd: 'some/relative/dir' })
  assert.equal(rel.status, 400); assert.match(rel.body, /full path/)
  const missing = await post('/api/new', { house: 'Home', cwd: path.join(TMP, 'nope') })
  assert.equal(missing.status, 400); assert.match(missing.body, /does not exist/)
  const file = path.join(TMP, 'a-file'); fs.writeFileSync(file, 'x')
  const notDir = await post('/api/new', { house: 'Home', cwd: file })
  assert.equal(notDir.status, 400); assert.match(notDir.body, /Not a folder/)
})

// ---- 10. live stream ----
test('live stream: sends state, caps connections at 20', async () => {
  const open = []
  const stream = () => new Promise((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `127.0.0.1:${port}` } }, res => {
      if (res.statusCode !== 200) { res.resume(); return resolve({ status: res.statusCode }) }
      res.once('data', c => resolve({ status: 200, first: String(c), res }))
    })
    r.on('error', reject); open.push(r)
  })
  const first = await stream()
  assert.equal(first.status, 200)
  assert.match(first.first, /^retry: 2000\ndata: \{/)
  for (let i = 1; i < 20; i++) assert.equal((await stream()).status, 200)
  assert.equal((await stream()).status, 503, '21st is refused')
  for (const r of open) r.destroy()
  await new Promise(r => setTimeout(r, 100))
  assert.equal((await stream()).status, 200, 'room again once pages close')
  for (const r of open) r.destroy()
})

// ---- 3 + 4. polling ----
const slugFor = cwd => cwd.replace(/[^A-Za-z0-9]/g, '-')
function transcript(cwd, id, ageMs, reply) {
  const dir = path.join(PROJECTS, slugFor(cwd)); fs.mkdirSync(dir, { recursive: true })
  const f = path.join(dir, id + '.jsonl'), at = new Date(Date.now() - ageMs).toISOString()
  fs.writeFileSync(f, [
    { type: 'user', message: { content: 'do the thing' }, timestamp: at },
    { type: 'assistant', message: { content: [{ type: 'text', text: reply }] }, timestamp: at },
  ].map(JSON.stringify).join('\n') + '\n')
  const t = (Date.now() - ageMs) / 1000; fs.utimesSync(f, t, t)
  return f
}
const state = () => village.publicState()
const byPane = p => state().agents.find(a => a.pane === p)

test('a source failing for a poll keeps its agents instead of them leaving and rejoining', async () => {
  const bgDir = path.join(TMP, 'bg'), hDir = path.join(TMP, 'hp'); fs.mkdirSync(bgDir); fs.mkdirSync(hDir)
  transcript(bgDir, 'sess-1', 60e3, 'bg reply')
  write('sessions.json', [{ id: 's1', sessionId: 'sess-1', name: 'bg-one', cwd: bgDir, state: 'done' }])
  write('herdr.json', [{ pane_id: 'p1', agent: 'claude', agent_status: 'idle', cwd: hDir }]); write('pids.json', {})
  await village.pollOnce(); await village.pollOnce()
  const before = { bg: byPane('bg:s1'), h: byPane('p1') }
  assert.ok(before.bg && before.h)
  const activityBefore = state().activity.length

  fs.writeFileSync(path.join(FAKE, 'claude-fail'), '')
  await village.pollOnce()
  assert.equal(byPane('bg:s1').statusSince, before.bg.statusSince, 'background agent kept while claude fails')
  assert.ok(byPane('p1'))
  assert.match(state().error, /claude agents/)

  fs.writeFileSync(path.join(FAKE, 'herdr-fail'), '')
  await village.pollOnce()
  assert.equal(state().agents.length, 2, 'both kept while both fail')

  fs.rmSync(path.join(FAKE, 'claude-fail')); fs.rmSync(path.join(FAKE, 'herdr-fail'))
  await village.pollOnce()
  assert.equal(state().error, null)
  assert.equal(byPane('bg:s1').statusSince, before.bg.statusSince, 'timers not reset')
  assert.equal(byPane('p1').statusSince, before.h.statusSince)
  assert.equal(state().activity.length, activityBefore, 'no "left"/"joined" noise')
})

test('background session states: failed and crashed need attention, stopped is idle, done is completed', async () => {
  const dir = path.join(TMP, 'states'); fs.mkdirSync(dir)
  const states = ['working', 'blocked', 'failed', 'crashed', 'stopped', 'done']
  states.forEach(st => transcript(dir, 'st-' + st, 60e3, 'reply ' + st))
  write('sessions.json', states.map(st => ({ id: st, sessionId: 'st-' + st, name: 'state-' + st, cwd: dir, state: st })))
  write('herdr.json', []); write('pids.json', {})
  await village.pollOnce()
  const got = Object.fromEntries(states.map(st => { const a = byPane('bg:' + st); return [st, [a.status, a.bgState, !!a.completed]] }))
  assert.deepEqual(got, {
    working: ['working', 'working', false], blocked: ['blocked', 'blocked', false],
    failed: ['failed', 'failed', false], crashed: ['failed', 'crashed', false],
    stopped: ['idle', 'stopped', true], done: ['idle', 'done', true],
  })
  write('sessions.json', states.map(st => ({ id: st, sessionId: 'st-' + st, name: 'state-' + st, cwd: dir, state: st === 'working' ? 'crashed' : st })))
  await village.pollOnce()
  assert.ok(state().activity.some(e => e.pane === 'bg:working' && e.text === 'crashed'), 'a crash shows in the activity feed')
})

test("a new herdr agent doesn't take an older session's transcript", async () => {
  const dir = path.join(TMP, 'fresh'); fs.mkdirSync(dir)
  transcript(dir, 'old-session', 24 * 3600e3, 'an old answer')
  // a real process whose command line looks like Claude, started just now
  const proc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { argv0: path.join(FAKE, 'claude') })
  try {
    await new Promise(r => setTimeout(r, 200))
    write('sessions.json', [])
    write('herdr.json', [{ pane_id: 'p9', agent: 'claude', agent_status: 'idle', cwd: dir }])
    write('pids.json', { p9: proc.pid })
    await village.pollOnce()
    const a = byPane('p9')
    assert.ok(a)
    assert.equal(a.summary || null, null, 'no summary borrowed from the old session')
    assert.ok(!a.completed, 'not shown as completed')
    // once it writes its own transcript, that one is used
    transcript(dir, 'new-session', 0, 'my own answer')
    await village.pollOnce()
    assert.equal(byPane('p9').summary, 'my own answer')
  } finally { proc.kill() }
})

test('without a known start time the old fallback still works (unchanged behaviour)', async () => {
  const dir = path.join(TMP, 'nostart'); fs.mkdirSync(dir)
  transcript(dir, 'some-session', 3600e3, 'found it')
  write('herdr.json', [{ pane_id: 'p7', agent: 'claude', agent_status: 'idle', cwd: dir }]); write('pids.json', {})
  await village.pollOnce()
  assert.equal(byPane('p7').summary, 'found it')
})

test('stats.json with the wrong shape is ignored', async () => {
  assert.equal(state().stats.finishedToday, 0)
})
