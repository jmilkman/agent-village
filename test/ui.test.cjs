// UI tests: run the real public/index.html + app.js in jsdom against a fake
// server, with the canvas village stubbed out. `npm test` runs this file.
const fs = require('fs'), path = require('path'), test = require('node:test'), assert = require('node:assert/strict')
const { JSDOM } = require('jsdom')

const ROOT = path.join(__dirname, '..')
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '')
const APP = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8')
  .replace(/^import .*$/m, `class Village { constructor(c, o) { this.o = o } load() {} setState(s) { window.__mapState = s } setSelected() {} }
const fmtElapsed = ms => Math.round(ms / 1000) + 's'`)
  // test hook: read the app's module-level variables
  + '\n;window.__t = { get selected() { return selected }, get held() { return pointerHeld }, get live() { return live }, drafts, get seen() { return seen } }'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const T0 = Date.now()
const agent = (pane, name, status, extra = {}) =>
  ({ pane, name, status, statusSince: T0 - 5000, house: 'Home', kind: 'claude', cwd: '/x/' + name.toLowerCase(), subagents: [], ...extra })

// Every page is closed after its test, pass or fail, so its timers can't keep the run alive
const open = new Set()
test.afterEach(() => { for (const w of open) w.close(); open.clear() })

// One page. opts: agents, msgs, storage (pre-seeded localStorage), sse (use a fake EventSource), focused
function page(opts = {}) {
  const srv = {
    agents: opts.agents || [agent('A', 'Alpha', 'working', { task: 'do a', tool: 'Bash' }), agent('B', 'Beta', 'idle', { completed: true, summary: 'did b' })],
    msgs: opts.msgs || { A: [{ role: 'user', text: 'do a', at: T0 }, { role: 'agent', text: 'on it', at: T0 }], B: [{ role: 'agent', text: 'did b', at: T0 }] },
    failPrompt: false, prompts: [], stateFetches: 0,
  }
  const html = opts.token ? HTML.replace('<head>', `<head><meta name="village-token" content="${opts.token}">`) : HTML
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true })
  const w = dom.window
  open.add(w)
  for (const [k, v] of Object.entries(opts.storage || {})) w.localStorage.setItem('village.' + k, JSON.stringify(v))
  const stateBody = () => ({ now: Date.now(), agents: JSON.parse(JSON.stringify(srv.agents)), houses: [{ name: 'Home', dir: '/x' }], activity: [], stats: {} })
  w.fetch = async (url, o) => {
    const ok = body => ({ ok: true, json: async () => body })
    if (url === '/api/state') { srv.stateFetches++; return ok(stateBody()) }
    const m = url.match(/^\/api\/agent\/([^/]+)(\/prompt)?$/)
    if (m && m[2]) {
      await sleep(30)
      if (srv.failPrompt) return { ok: false, statusText: 'nope', json: async () => ({ error: 'send failed' }) }
      srv.prompts.push([m[1], JSON.parse(o.body).text]); srv.lastHeaders = o.headers; return ok({ ok: true })
    }
    if (m) return ok({ pane: m[1], messages: srv.msgs[m[1]] || [], steps: [], chips: [] })
    return ok({})
  }
  // live stream: a fake EventSource the test pushes state through
  let es = null
  srv.streams = []
  if (opts.sse) w.EventSource = class {
    constructor(u) { this.url = u; this.on = {}; es = this; srv.streams.push(this) }
    addEventListener(t, f) { this.on[t] = f }
    close() { this.closed = true }
  }
  else w.EventSource = undefined
  srv.push = () => es.onmessage({ data: JSON.stringify(stateBody()) })
  srv.ping = () => es.on.ping && es.on.ping({ data: '1' })
  // notifications
  srv.notes = []
  w.Notification = class { constructor(title, o) { srv.notes.push({ title, ...o }) } close() {} }
  w.Notification.permission = 'granted'
  w.Notification.requestPermission = async () => 'granted'
  w.document.hasFocus = () => opts.focused !== false
  w.confirm = () => false
  w.CSS = w.CSS || { escape: s => s }
  w.Element.prototype.scrollIntoView = () => {}
  w.eval(APP)

  const $ = s => w.document.querySelector(s)
  const fire = (el, type, init = {}) => el.dispatchEvent(new w.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }))
  const key = (k, target = w.document.body) => target.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
  const type = text => { const t = $('#reply'); t.focus(); t.value = text; t.dispatchEvent(new w.Event('input', { bubbles: true })) }
  const click = pane => fire($(`#sessions [data-pane="${pane}"]`), 'click')
  const close = () => w.close()
  return { w, $, fire, key, type, click, srv, t: w.__t, close }
}

test('inspector shows the selected agent and its whole conversation', async () => {
  const p = page(); await sleep(80)
  p.w.eval('select("A")'); await sleep(40)
  assert.equal(p.$('.insp-title').textContent, 'Alpha')
  assert.match(p.$('.msg').textContent, /do a[\s\S]*on it/)
  p.close()
})

test('reply draft survives re-renders, keeps the caret, and stays with its agent', async () => {
  const p = page(); await sleep(80)
  p.w.eval('select("A")'); await sleep(40)
  p.type('hello world'); p.$('#reply').setSelectionRange(5, 5)
  p.srv.msgs.A.push({ role: 'agent', text: 'new message', at: T0 + 1 })
  p.w.eval('loadDetail()'); await sleep(40)
  assert.match(p.$('.msg').textContent, /new message/)
  assert.equal(p.$('#reply').value, 'hello world')
  assert.equal(p.w.document.activeElement, p.$('#reply'))
  assert.equal(p.$('#reply').selectionStart, 5)
  const box = p.$('#reply'); p.type('hello world!'); p.w.eval('renderInspector()')
  assert.equal(p.$('#reply'), box, 'typing alone must not rebuild the inspector')
  p.click('B'); await sleep(40)
  assert.equal(p.$('#reply').value, '', "Beta must not get Alpha's draft")
  p.click('A'); await sleep(40)
  assert.equal(p.$('#reply').value, 'hello world!')
  p.close()
})

test('a failed send goes back to the right agent; a good one is sent and cleared', async () => {
  const p = page(); await sleep(80)
  p.w.eval('select("A")'); await sleep(40)
  p.srv.failPrompt = true
  p.type('important'); p.w.eval('sendReply()')
  p.click('B'); await sleep(80)
  assert.equal(p.$('#reply').value, '')
  p.click('A'); await sleep(40)
  assert.equal(p.$('#reply').value, 'important')
  p.srv.failPrompt = false
  p.w.eval('sendReply()'); await sleep(80)
  assert.deepEqual(p.srv.prompts, [['A', 'important']])
  assert.equal(p.$('#reply').value, '')
  p.close()
})

test('clicks are not swallowed by re-renders, and the hold cannot get stuck', async () => {
  const p = page(); await sleep(80)
  p.srv.agents[0].tool = 'Read'; await p.w.eval('refresh()')
  const card = p.$('#sessions [data-pane="B"]')
  p.fire(card, 'pointerdown'); p.srv.agents[0].tool = 'Grep'; await p.w.eval('refresh()')
  assert.equal(p.$('#sessions [data-pane="B"]'), card, 'no rebuild while the button is down')
  p.fire(card, 'pointerup'); p.fire(card, 'click'); await sleep(20)
  assert.equal(p.t.selected, 'B')
  assert.notEqual(p.$('#sessions [data-pane="B"]'), card, 'queued render ran after release')
  p.fire(p.w.document.body, 'pointerdown', { button: 2 })
  assert.equal(p.t.held, false, 'right button does not hold')
  p.fire(p.w.document.body, 'pointerdown'); p.fire(p.w.document.body, 'contextmenu')
  assert.equal(p.t.held, false, 'context menu releases')
  p.close()
})

test('live updates: pushed state is applied and polling stops while the stream is up', async () => {
  const p = page({ sse: true }); await sleep(80)
  p.srv.push(); await sleep(10)
  assert.equal(p.t.live, true)
  const before = p.srv.stateFetches
  p.srv.agents[0].tool = 'Edit'; p.srv.push(); await sleep(20)
  assert.match(p.$('#sessions').textContent, /using Edit/)
  await sleep(1700)
  assert.equal(p.srv.stateFetches, before, 'no polling while live')
  p.close()
})

test('completed: green until seen, then idle; title counts what needs you', async () => {
  const p = page(); await sleep(80)
  assert.ok(p.$('#sessions [data-pane="B"]').classList.contains('done'), 'unseen completed is green')
  assert.equal(p.w.document.title, '(1) Village')
  p.click('B'); await sleep(4100)   // 3s dwell, checked every 500ms
  assert.ok(!p.$('#sessions [data-pane="B"]').classList.contains('done'), 'seen after looking at it')
  assert.equal(p.w.document.title, 'Village')
  await p.w.eval('refresh()')
  assert.ok(!p.$('#sessions [data-pane="B"]').classList.contains('done'), 'stays seen across refreshes')
  // a new finish (new statusSince) is news again
  p.srv.agents[1].statusSince = T0 + 1000; await p.w.eval('refresh()')
  p.click('A'); await sleep(40)
  assert.ok(p.$('#sessions [data-pane="B"]').classList.contains('done'))
  p.close()
})

test('seen is remembered across reloads; Mark all seen clears the Completed group', async () => {
  const p = page({ storage: { seen: { B: T0 - 5000 }, view: 'list' } }); await sleep(80)
  assert.ok(!p.$('#sessions [data-pane="B"]').classList.contains('done'))
  p.close()
  const q = page({ agents: [agent('A', 'Alpha', 'idle', { completed: true }), agent('B', 'Beta', 'idle', { completed: true }), agent('C', 'Cee', 'blocked')],
    storage: { view: 'list' } }); await sleep(80)
  q.w.eval('select("C")'); await sleep(40)
  assert.equal(q.w.document.title, '(3) Village')
  q.fire(q.$('[data-action="seen-all"]'), 'click')
  assert.equal(q.$('[data-action="seen-all"]'), null)
  assert.equal(q.w.document.title, '(1) Village')
  q.close()
})

test('alerts: notify when an agent needs you or finishes, only while the tab is in the background', async () => {
  const p = page({ focused: false, storage: { alerts: true }, agents: [agent('A', 'Alpha', 'working'), agent('B', 'Beta', 'working')] }); await sleep(80)
  assert.equal(p.$('#btn-alerts').textContent, 'Alerts on')
  assert.equal(p.srv.notes.length, 0, 'nothing on first load')
  Object.assign(p.srv.agents[0], { status: 'blocked', summary: 'May I?' })
  Object.assign(p.srv.agents[1], { status: 'idle', completed: true, summary: 'All done', statusSince: T0 + 5 })
  await p.w.eval('refresh()')
  assert.deepEqual(p.srv.notes.map(n => n.body).sort(), ['Alpha needs you: May I?', 'Beta finished: All done'])
  await p.w.eval('refresh()')
  assert.equal(p.srv.notes.length, 2, 'no repeats')
  p.close()
})

test('alerts are off by default and stay quiet while you are looking', async () => {
  const p = page({ agents: [agent('A', 'Alpha', 'working')] }); await sleep(80)
  assert.equal(p.$('#btn-alerts').textContent, 'Alerts off')
  p.srv.agents[0].status = 'blocked'; await p.w.eval('refresh()')
  assert.equal(p.srv.notes.length, 0)
  p.close()
})

test('list view: remembered, filterable, and keyboard driven', async () => {
  const p = page({ storage: { view: 'list' }, agents: [
    agent('A', 'Alpha', 'blocked', { summary: 'question' }), agent('B', 'Beta', 'working', { task: 'build the parser' }), agent('C', 'Cee', 'idle')] })
  await sleep(80)
  assert.equal(p.$('#list').hidden, false, 'list view restored')
  assert.deepEqual([...p.w.document.querySelectorAll('.lv-group .caps')].map(e => e.textContent), ['Needs attention', 'In progress', 'Idle'])
  p.key('/')
  assert.equal(p.w.document.activeElement, p.$('#list-filter'))
  const f = p.$('#list-filter'); f.value = 'parser'; f.dispatchEvent(new p.w.Event('input', { bubbles: true }))
  assert.deepEqual([...p.w.document.querySelectorAll('#list-body [data-pane]')].map(e => e.dataset.pane), ['B'])
  assert.equal(p.$('#list-count').textContent, '1 of 3')
  p.key('Escape', f)
  assert.equal(f.value, '')
  assert.equal(p.w.document.querySelectorAll('#list-body [data-pane]').length, 3)
  f.blur()
  p.w.eval('select("A")'); await sleep(30)
  p.key('ArrowDown'); await sleep(30); assert.equal(p.t.selected, 'B')
  p.key('j'); await sleep(30); assert.equal(p.t.selected, 'C')
  p.key('ArrowDown'); await sleep(30); assert.equal(p.t.selected, 'A', 'wraps around')
  p.key('k'); await sleep(30); assert.equal(p.t.selected, 'C')
  p.key('l'); assert.equal(p.$('#list').hidden, true)
  assert.equal(JSON.parse(p.w.localStorage.getItem('village.view')), 'village')
  p.key('e'); assert.ok(p.$('#app').classList.contains('expanded'))
  p.key('?'); assert.equal(p.$('#keys').hidden, false)
  p.key('x'); assert.equal(p.$('#keys').hidden, true)
  p.close()
})

test('status groups and filter chips: needs attention, in progress, completed, idle', async () => {
  const p = page({ storage: { view: 'list' }, agents: [
    agent('A', 'Alpha', 'working', { task: 'build' }), agent('B', 'Beta', 'blocked', { summary: 'which one?' }),
    agent('C', 'Cee', 'failed', { kind: 'background', bgState: 'crashed' }), agent('D', 'Dee', 'idle', { completed: true, summary: 'done d' }),
    agent('E', 'Eee', 'idle')] })
  await sleep(80)
  const panes = sel => [...p.w.document.querySelectorAll(sel + ' [data-pane]')].map(e => e.dataset.pane)
  const groups = () => [...p.w.document.querySelectorAll('.lv-group .caps')].map(e => e.textContent)
  assert.deepEqual(groups(), ['Needs attention', 'In progress', 'Completed', 'Idle'])
  assert.deepEqual(panes('#list-body'), ['B', 'C', 'A', 'D', 'E'], 'questions before failures')
  assert.equal(p.$('#list-body [data-pane="C"] .lv-time span').textContent, 'crashed')
  assert.ok(p.$('#list-body [data-pane="C"]').classList.contains('failed'))
  const chips = [...p.w.document.querySelectorAll('#list-chips .chip')].map(c => c.textContent)
  assert.deepEqual(chips, ['All5', 'Needs attention2', 'In progress1', 'Completed1', 'Idle1'])
  assert.equal(p.w.document.title, '(3) Village', 'tab title counts the failed one too')

  p.fire(p.$('#list-chips [data-status="progress"]'), 'click')
  assert.deepEqual(panes('#list-body'), ['A'])
  assert.deepEqual(panes('#sessions'), ['A'], 'the Sessions panel follows the same filter')
  assert.ok(p.$('#session-chips [data-status="progress"]').classList.contains('on'))
  assert.equal(JSON.parse(p.w.localStorage.getItem('village.statusFilter')), 'progress')

  p.fire(p.$('#session-chips [data-status="attention"]'), 'click')
  assert.deepEqual(panes('#sessions'), ['B', 'C'])
  p.w.eval('select("B")'); await sleep(30)
  p.key('ArrowDown'); await sleep(30); assert.equal(p.t.selected, 'C', 'arrows stay inside the filter')
  p.key('ArrowDown'); await sleep(30); assert.equal(p.t.selected, 'B')

  p.fire(p.$('#list-chips [data-status="attention"]'), 'click')
  assert.equal(panes('#list-body').length, 5, 'clicking the active chip shows all again')
  p.close()
})

test('a failed session raises an alert', async () => {
  const p = page({ focused: false, storage: { alerts: true } }); await sleep(80)
  p.srv.agents[0].status = 'failed'; p.srv.agents[0].bgState = 'failed'
  await p.w.eval('refresh()')
  assert.deepEqual(p.srv.notes.map(n => n.body), ['Alpha ran into a problem'])
  p.close()
})

test('shortcuts are ignored while typing', async () => {
  const p = page(); await sleep(80)
  p.w.eval('select("A")'); await sleep(30)
  p.key('j', p.$('#reply'))
  assert.equal(p.t.selected, 'A')
  p.close()
})

test('POSTs carry the token the server put in the page', async () => {
  const p = page({ token: 'tok-123' }); await sleep(80)
  p.w.eval('select("A")'); await sleep(40)
  p.type('hi'); p.w.eval('sendReply()'); await sleep(80)
  assert.equal(p.srv.lastHeaders['X-Village'], 'tok-123')
})

test('a live stream that goes silent is dropped: polling resumes and it reconnects', async () => {
  const p = page({ sse: true }); await sleep(80)
  p.srv.push(); await sleep(10)
  assert.equal(p.t.live, true)
  p.srv.ping()
  assert.ok(p.srv.streams[0].on.ping, 'listens for the server heartbeat')
  const realNow = p.w.Date.now
  p.w.Date.now = () => realNow() + 60000   // 60s of silence
  await sleep(5200)                         // watchdog checks every 5s
  assert.equal(p.t.live, false)
  assert.equal(p.srv.streams.length, 2, 'reconnected')
  assert.ok(p.srv.streams[0].closed, 'old stream closed')
})

test('seen marks survive an update where a source failed', async () => {
  const p = page({ storage: { seen: { B: T0 - 5000 } } }); await sleep(80)
  const keep = p.srv.agents
  p.srv.agents = [keep[0]]
  p.w.fetch = (orig => async (url, o) => {
    const r = await orig(url, o)
    if (url !== '/api/state') return r
    const body = await r.json(); body.error = "Can't list background sessions"
    return { ok: true, json: async () => body }
  })(p.w.fetch)
  await p.w.eval('refresh()')
  assert.equal(p.t.seen.B, T0 - 5000, 'not forgotten during a failure')
})
