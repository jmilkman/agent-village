import { Village, fmtElapsed } from '/village.js'

const $ = s => document.querySelector(s)
// This run's POST token, put in the page by the server (see checkRequest in server.js)
const TOKEN = document.querySelector('meta[name="village-token"]')?.content || ''
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

let state = { agents: [], houses: [], activity: [], stats: {} }
let selected = null
let detail = null
let expanded = false
let showSteps = false
const drafts = new Map()   // pane -> unsent reply text, so a draft stays with its agent
const pending = new Map()  // pane -> [{ text, at, sent }]: replies shown right away, until the transcript has them
let skew = 0
const now = () => Date.now() + skew

// The panels re-render every second or so. A click only counts if the element
// under the mouse is the same one at press and at release, so a re-render in
// between swallows it. While a button is held, renders are queued, and they
// run just after the click has been delivered.
let pointerHeld = false, heldTimer = 0
const queued = new Set()
const release = () => {
  if (!pointerHeld) return
  pointerHeld = false
  clearTimeout(heldTimer)
  setTimeout(() => { const fns = [...queued]; queued.clear(); fns.forEach(f => f()) }, 0)
}
document.addEventListener('pointerdown', e => {
  if (e.button !== 0) return
  pointerHeld = true
  clearTimeout(heldTimer)
  heldTimer = setTimeout(release, 4000)   // never let a lost pointerup freeze the panels
}, true)
for (const t of ['pointerup', 'pointercancel', 'contextmenu', 'dragstart']) document.addEventListener(t, release, true)
window.addEventListener('blur', release)
const held = fn => pointerHeld && (queued.add(fn), true)
// Skip the DOM write when nothing changed, so hover, selection and focus survive
const setHTML = (el, html) => { if (el._html !== html) { el._html = html; el.innerHTML = html; return true } return false }

const village = new Village($('#map'), { onSelect: select })
village.load()

// ---------- api ----------

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Village': TOKEN }, body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || res.statusText)
  return data
}

// kind: 'ok' (check), 'busy' (spinner, stays until replaced), true/'err' (error), or plain info.
// A toast already on screen changes in place (Sending… -> Sent) instead of popping again.
function toast(text, kind) {
  const t = $('#toast')
  kind = kind === true ? 'err' : kind || 'info'
  const showing = !t.hidden && t.classList.contains('show')
  t.innerHTML = '<span class="toast-icon" aria-hidden="true"></span><span class="toast-text"></span>'
  t.lastChild.textContent = text
  t.className = 'toast ' + kind + (showing ? ' show' : '')
  t.setAttribute('role', kind === 'err' ? 'alert' : 'status')
  t.hidden = false
  if (!showing) requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('show')))
  clearTimeout(toast.timer)
  toast.timer = setTimeout(hideToast, { ok: 1800, err: 6000, busy: 30000 }[kind] || 3500)
}
function hideToast() {
  const t = $('#toast')
  t.classList.remove('show')
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => (t.hidden = true), 220)
}
$('#toast').addEventListener('click', hideToast)

async function refresh() {
  let s
  try { s = await api('/api/state') } catch (err) {
    $('#banner').hidden = false
    $('#banner').textContent = `Can't reach the village server: ${err.message}`
    return
  }
  await applyState(s)
}

// Live updates: the server pushes state over /api/events when it changes.
// While that stream is up, polling stops; if it drops, polling takes over
// until the browser reconnects it.
// The server sends a "ping" event every 15s; if nothing at all arrives for 45s
// (a laptop sleep, a half-dead connection the browser hasn't noticed), the stream
// is treated as dead: polling resumes and it reconnects.
let live = false, es = null, lastHeard = 0
const STREAM_SILENCE_MS = 45000
function connectLive() {
  if (!window.EventSource) return
  if (es) es.close()
  es = new EventSource('/api/events')
  const heard = () => { lastHeard = Date.now() }
  es.onopen = heard
  es.onmessage = e => { heard(); live = true; applyState(JSON.parse(e.data)) }
  es.addEventListener('ping', heard)
  es.onerror = () => { live = false }
}
setInterval(() => {
  if (es && live && Date.now() - lastHeard > STREAM_SILENCE_MS) { live = false; connectLive() }
}, 5000)

// ---------- seen ----------
// A completed agent stays green until you've looked at it. "Seen" is keyed on
// the agent and the moment it finished, so its next finish is news again.
const store = {
  get: (k, d) => { try { const v = localStorage.getItem('village.' + k); return v === null ? d : JSON.parse(v) } catch { return d } },
  set: (k, v) => { try { localStorage.setItem('village.' + k, JSON.stringify(v)) } catch {} },
}
let seen = store.get('seen', {})   // pane -> statusSince when it was seen
const isUnseen = a => a.done && seen[a.pane] !== a.statusSince
function markSeen(panes) {
  let changed = false
  for (const pane of panes) {
    const a = state.agents.find(x => x.pane === pane)
    if (a && a.completed) { seen[pane] = a.statusSince; a.completed = false; changed = true }
  }
  if (!changed) return
  store.set('seen', seen)
  village.setState(state)
  renderTop(); renderSessions(); renderList(); renderInspector()
}

// ---------- alerts ----------
let alertsOn = store.get('alerts', false) && window.Notification && Notification.permission === 'granted'
let prevAgents = null   // pane -> { status, completed } from the last state, to spot changes
function alertFor(a, prev) {
  if (!prev) return null
  if (a.status === 'blocked' && prev.status !== 'blocked') return `${a.name} needs you` + (a.summary ? `: ${a.summary}` : '')
  if (a.status === 'failed' && prev.status !== 'failed') return `${a.name} ${a.bgState === 'crashed' ? 'crashed' : 'ran into a problem'}`
  if (a.completed && !prev.completed) return `${a.name} finished` + (a.summary ? `: ${a.summary}` : '')
  return null
}
function notify(a, text) {
  if (!alertsOn || (!document.hidden && document.hasFocus())) return
  try {
    const n = new Notification('Village', { body: text, tag: a.pane })
    n.onclick = () => { window.focus(); select(a.pane); n.close() }
  } catch {}
}
function renderAlertsBtn() {
  const b = $('#btn-alerts')
  if (!b) return
  b.hidden = !window.Notification
  b.textContent = alertsOn ? 'Alerts on' : 'Alerts off'
  b.classList.toggle('on', !!alertsOn)
}

async function applyState(s) {
  const prevSel = state.agents.find(a => a.pane === selected)
  state = s
  skew = state.now - Date.now()
  $('#banner').hidden = !state.error
  $('#banner').textContent = state.error || ''
  // server's `completed` is "finished"; on the page it means "finished and you haven't looked yet"
  for (const a of state.agents) { a.done = !!a.completed; a.completed = isUnseen(a) }
  const panes = new Set(state.agents.map(a => a.pane))
  // Forget "seen" marks only for agents that are really gone; while a source is
  // failing (state.error) its agents may be missing from this one update.
  if (!state.error && Object.keys(seen).some(p => !panes.has(p))) { seen = Object.fromEntries(Object.entries(seen).filter(([p]) => panes.has(p))); store.set('seen', seen) }
  if (prevAgents) for (const a of state.agents) { const t = alertFor(a, prevAgents.get(a.pane)); if (t) notify(a, t) }
  prevAgents = new Map(state.agents.map(a => [a.pane, { status: a.status, completed: a.completed }]))

  if (!selected && state.agents.length) selected = pickDefault()
  if (selected && !state.agents.some(a => a.pane === selected)) { selected = pickDefault(); detail = null }
  village.setState(state)
  village.setSelected(selected)
  renderTop(); renderSessions(); renderList(); renderActivity(); renderNewForm()
  const cur = state.agents.find(a => a.pane === selected)
  const moved = cur && prevSel && (cur.lastActivityAt !== prevSel.lastActivityAt || cur.status !== prevSel.status)
  if (!detail || detail.pane !== selected || moved) await loadDetail()
  else renderInspector()
}

function pickDefault() {
  const a = state.agents.find(x => x.status === 'blocked') || state.agents.find(x => x.status === 'working') || state.agents[0]
  return a ? a.pane : null
}

async function loadDetail() {
  if (!selected) { detail = null; renderInspector(); return }
  try { detail = await api('/api/agent/' + encodeURIComponent(selected)) } catch { detail = null }
  renderInspector()
}

// Expanded: the sidebar widens (the map slides over, still filling its panel at
// full size), sessions get more room, and the inspector shows the full
// conversation in larger text.
function setExpanded(on) {
  expanded = on
  $('#app').classList.toggle('expanded', on)
  store.set('expanded', on)
  renderInspector()
}

function select(pane) {
  if (pane === selected) return
  selected = pane
  showSteps = false
  village.setSelected(pane)
  switchTab('inspector')
  renderSessions(); renderList()
  detail = null
  loadDetail()
}

// ---------- rendering ----------

const statusWord = a => a.status === 'working' ? 'in progress' : a.status === 'blocked' ? 'needs you'
  : a.status === 'failed' ? (a.bgState === 'crashed' ? 'crashed' : 'failed')
  : a.completed ? 'completed' : a.status === 'unknown' ? 'unknown' : 'idle at home'
// Status groups, in list order. "Needs attention" is anything waiting on you:
// a question to answer, or a session that failed or crashed.
const GROUPS = [['attention', 'Needs attention'], ['progress', 'In progress'], ['completed', 'Completed'], ['idle', 'Idle']]
const needsAttention = a => a.status === 'blocked' || a.status === 'failed'
const groupOf = a => needsAttention(a) ? 'attention' : a.status === 'working' ? 'progress' : a.completed ? 'completed' : 'idle'
const order = a => GROUPS.findIndex(([k]) => k === groupOf(a)) * 2 + (a.status === 'failed' ? 1 : 0)   // questions before failures
// Status class for colouring: completed agents show green
const stClass = a => a.status !== 'working' && !needsAttention(a) && a.completed ? 'done' : a.status
// Status filter chips (List view and the Sessions panel share one choice)
let statusFilter = store.get('statusFilter', 'all')
if (statusFilter !== 'all' && !GROUPS.some(([k]) => k === statusFilter)) statusFilter = 'all'
const byStatus = list => statusFilter === 'all' ? list : list.filter(a => groupOf(a) === statusFilter)
function chipsHTML(list) {
  const n = k => list.filter(a => groupOf(a) === k).length
  return [['all', 'All', list.length], ...GROUPS.map(([k, t]) => [k, t, n(k)])].map(([k, t, c]) =>
    `<button class="chip chip-${k} ${statusFilter === k ? 'on' : ''}" data-status="${k}" aria-pressed="${statusFilter === k}">${t}<span class="chip-n">${c}</span></button>`).join('')
}
function setStatusFilter(k) {
  statusFilter = statusFilter === k && k !== 'all' ? 'all' : k   // clicking the active chip clears it
  store.set('statusFilter', statusFilter)
  renderSessions(); renderList()
}

function renderTop() {
  const s = state.stats || {}
  $('#summary').textContent = `${s.running ?? 0} / ${s.total ?? 0} running · ${s.finishedToday ?? 0} finished today`
  $('#count').textContent = state.agents.length
  // Tab title counts what wants your attention: agents that need you, and unseen results
  const need = state.agents.filter(needsAttention).length
  const fresh = state.agents.filter(a => a.completed && a.status !== 'working' && !needsAttention(a)).length
  const n = need + fresh
  document.title = n ? `(${n}) Village` : 'Village'
}

// Looking at a completed agent for a few seconds (tab visible and focused) counts as seeing it
let dwell = { pane: null, since: 0 }
setInterval(() => {
  const a = state.agents.find(x => x.pane === selected)
  const looking = a && a.completed && !document.hidden && document.hasFocus() && !$('#tab-inspector').hidden
  if (!looking) { dwell = { pane: null, since: 0 }; return }
  if (dwell.pane !== a.pane) { dwell = { pane: a.pane, since: Date.now() }; return }
  if (Date.now() - dwell.since >= 3000) markSeen([a.pane])
}, 500)

function renderSessions() {
  if (held(renderSessions)) return
  const all = sorted()
  setHTML($('#session-chips'), all.length ? chipsHTML(all) : '')
  const list = byStatus(all)
  const label = (GROUPS.find(([k]) => k === statusFilter) || [])[1]
  setHTML($('#sessions'), !list.length && all.length ? `<div class="empty">Nothing under ${esc(label)} right now.</div>` : list.length ? list.map(a => `
    <div class="card ${stClass(a)} ${a.pane === selected ? 'sel' : ''}" data-pane="${esc(a.pane)}">
      <div class="name">${esc(a.name)}</div>
      <div class="meta"><span class="st-${stClass(a)}">${statusWord(a)}</span> · ${fmtElapsed(now() - a.statusSince)} · ${esc(a.house)}</div>
      ${a.tool ? `<div class="tool">using ${esc(a.tool)}</div>` : ''}
      ${(a.subagents || []).length ? `<div class="helpers">+${a.subagents.length} helper${a.subagents.length === 1 ? '' : 's'}: ${esc(a.subagents.map(s => s.type).join(', '))}</div>` : ''}
    </div>`).join('') : `<div class="empty">No agents yet. Start one from <b>+ New</b>, or run <code>claude</code> in a Herdr pane.</div>`)
}

// Agents in list order (needs attention, in progress, completed, idle; newest change
// first), narrowed by the List view's filter box (the status chips apply on top)
const sorted = () => [...state.agents].sort((a, b) => order(a) - order(b) || b.statusSince - a.statusSince)
function matching() {
  const q = $('#list-filter').value.trim().toLowerCase()
  if (!q) return sorted()
  const words = q.split(/\s+/)
  return sorted().filter(a => {
    const hay = [a.name, a.house, a.cwd, a.task, a.summary, a.kind, statusWord(a)].filter(Boolean).join(' ').toLowerCase()
    return words.every(w => hay.includes(w))
  })
}

function renderList() {
  if ($('#list').hidden || held(renderList)) return
  const el = $('#list-body')
  if (!state.agents.length) { $('#list-count').textContent = ''; setHTML(el, `<div class="empty">No agents yet. Start one from <b>+ New</b>.</div>`); return }
  const found = matching()
  setHTML($('#list-chips'), chipsHTML(found))
  const shown = byStatus(found)
  $('#list-count').textContent = shown.length === state.agents.length ? '' : `${shown.length} of ${state.agents.length}`
  const q = $('#list-filter').value.trim()
  if (!shown.length) {
    const label = (GROUPS.find(([k]) => k === statusFilter) || [])[1]
    setHTML(el, `<div class="empty">${q ? `Nothing matches “${esc(q)}”` : 'Nothing'}${label ? ` under ${esc(label)}` : ''}.</div>`)
    return
  }
  // Grouped by what they need from you: needs attention, in progress, unseen results, then idle
  const groups = GROUPS.map(([k, title]) => [title, k, shown.filter(a => groupOf(a) === k)])
  const row = a => {
    const subs = a.subagents || []
    const bg = a.kind === 'background'
    const sub = [bg ? 'background' : (a.kind || 'claude'), a.house].filter(Boolean).map(esc).join(' · ')
    const st = stClass(a)
    // Headline: what it's on while working, its question when it needs you, its answer when done
    const headline = a.status === 'working' ? a.task || a.summary : a.summary || a.task
    const detail = a.status === 'working' ? (a.tool ? `using <b>${esc(a.tool)}</b>` : 'thinking…')
      : a.status === 'blocked' ? 'waiting for your reply'
      : a.status === 'failed' ? (a.bgState === 'crashed' ? 'the session crashed. Open it to see what happened' : 'stopped with an error. Open it to see what happened')
      : a.completed && a.task && a.summary ? `asked: ${esc(a.task)}` : ''
    return `<div class="lv-row ${st} ${a.pane === selected ? 'sel' : ''}" data-pane="${esc(a.pane)}">
      <span class="lv-dot"></span>
      <div class="lv-who">
        <div class="lv-name">${esc(a.name)}</div>
        <div class="lv-sub">${sub}${a.cwd ? ` · <span class="lv-path">${esc(a.cwd)}</span>` : ''}</div>
      </div>
      <div class="lv-doing">
        <div class="lv-summary ${headline ? '' : 'lv-none'}" title="${esc(headline || '')}">${headline ? esc(headline) : 'No task yet'}</div>
        ${detail ? `<div class="lv-detail">${detail}</div>` : ''}
        ${subs.length ? `<div class="lv-helpers">+${subs.length} helper${subs.length === 1 ? '' : 's'}: ${esc(subs.map(s => s.type).join(', '))}</div>` : ''}
      </div>
      <div class="lv-time"><span class="st-${st}">${statusWord(a)}</span><span>${fmtElapsed(now() - a.statusSince)}</span></div>
    </div>`
  }
  setHTML(el, groups.filter(([, , l]) => l.length).map(([title, o, l]) => `
    <section class="lv-group">
      <div class="lv-head"><span class="caps">${title}</span><span class="badge">${l.length}</span>
        ${o === 'completed' ? '<button class="btn small lv-seen" data-action="seen-all" title="Move these to Idle">Mark all seen</button>' : ''}</div>
      <div class="lv-rows">${l.map(row).join('')}</div>
    </section>`).join(''))
}

function md(text) {
  const lines = String(text || '').split('\n')
  let html = '', inList = false, inCode = false, code = ''
  const inline = s => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (inCode) { html += `<pre>${esc(code)}</pre>`; code = ''; inCode = false } else { if (inList) { html += '</ul>'; inList = false } inCode = true }
      continue
    }
    if (inCode) { code += line + '\n'; continue }
    const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/)
    if (li) { if (!inList) { html += '<ul>'; inList = true } html += `<li>${inline(li[1])}</li>`; continue }
    if (inList) { html += '</ul>'; inList = false }
    const hd = line.match(/^#{1,6}\s+(.*)/)
    if (hd) { html += `<p><b>${inline(hd[1])}</b></p>`; continue }
    if (line.trim()) html += `<p>${inline(line)}</p>`
  }
  if (inList) html += '</ul>'
  if (inCode) html += `<pre>${esc(code)}</pre>`
  return html
}

const clock = ts => ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''

function renderInspector() {
  if (held(renderInspector)) return
  const el = $('#tab-inspector')
  const a = state.agents.find(x => x.pane === selected)
  if (!a) { setHTML(el, `<div class="empty">Pick an agent in the village or the session list.</div>`); el._pane = null; return }
  const d = detail && detail.pane === a.pane ? detail : null
  // The reply box isn't part of the HTML (typing would force a rewrite every
  // poll and jump the caret); its text lives in `drafts` and is put back below.
  const draft = drafts.get(a.pane) || ''
  const box = el.querySelector('textarea')
  const samePane = el._pane === a.pane
  const hadFocus = samePane && box && document.activeElement === box
  const sel = hadFocus ? [box.selectionStart, box.selectionEnd] : null
  const msgEl = el.querySelector('.msg')
  // Same agent: keep the reader's place (or stick to the bottom). New agent: open at its latest message.
  const scroll = msgEl && samePane ? [msgEl.scrollTop, msgEl.scrollHeight - msgEl.clientHeight - msgEl.scrollTop < 8] : null

  const bg = a.kind === 'background'
  const meta = [a.tool && `using ${a.tool}`, a.house, bg ? 'background session' : (a.kind || 'claude'), bg ? a.slug : (a.herdrName || a.pane)].filter(Boolean).map(esc).join(' · ')
  const subs = a.subagents || []
  const msgs = d ? d.messages : []
  const shown = msgs
  const outbox = livePending(a.pane, msgs)
  const steps = d ? d.steps : []
  const last = steps[steps.length - 1]
  const stepN = d && d.stepTotal ? d.stepTotal : steps.length   // the server sends only the latest 50

  if (!setHTML(el, `
    <div class="insp-head">
      <div><div class="insp-title">${esc(a.name)}</div><div class="insp-meta">${meta}</div><div class="insp-path">${esc(a.cwd)}</div></div>
      <button class="btn small" id="btn-expand">${expanded ? 'Collapse' : 'Expand'}</button>
    </div>
    ${d && d.chips.length ? `<div class="chips">${d.chips.map(c => `<span class="chip ${c.kind}">${esc(c.label)}</span>`).join('')}</div>` : '<div class="chips-gap"></div>'}
    ${subs.length ? `<div class="subagents"><div class="caps">Helpers · ${subs.length}</div>${subs.map(s => `
      <div class="subagent"><span class="sub-type">${esc(s.type)}</span> ${esc(s.description || 'working')} <span class="muted">· ${fmtElapsed(now() - s.since)}</span></div>`).join('')}</div>` : ''}
    <div class="msg ${expanded ? 'expanded' : ''}">
      ${!d ? '<div class="empty">Loading…</div>' : shown.length ? shown.map(m => `
        <div class="msg-head ${m.role === 'user' ? 'you' : ''}">${m.role === 'user' ? 'YOU' : 'AGENT'} · ${clock(m.at)}</div>
        <div class="msg-body">${md(m.text)}</div>`).join('') : outbox.length ? '' : '<div class="empty">No messages yet.</div>'}
      ${outbox.map(p => `
        <div class="msg-head you">YOU · <span class="pend ${p.sent ? 'sent' : ''}">${p.sent ? 'sent' : 'sending'}</span></div>
        <div class="msg-body pending">${md(p.text)}</div>`).join('')}
      ${steps.length ? `<div class="steps-toggle" id="steps-toggle">${showSteps ? '▾' : '▸'} ${stepN} step${stepN === 1 ? "" : "s"}, latest: using ${esc(last.tool)}</div>
        ${showSteps ? `<div class="steps">${steps.slice(-30).map(s => `<div>${esc(s.tool)}${s.detail ? ' · ' + esc(s.detail) : ''}</div>`).join('')}</div>` : ''}` : ''}
    </div>
    <div class="reply">
      <textarea id="reply" placeholder="Reply to this agent...   (Ctrl+Enter to send)"></textarea>
      <div class="row">
        <button class="btn primary" id="btn-send">Send</button>
        <button class="btn" id="btn-focus">Open in Herdr</button>
        <span class="spacer"></span>
        ${bg && a.status !== 'working'
          ? `<button class="btn" id="btn-stop" title="Ends this background session; its conversation is kept">Stop session</button>`
          : `<button class="btn" id="btn-stop" ${a.status === 'working' || a.status === 'blocked' ? '' : 'disabled'} title="Interrupts the current turn">Stop</button>`}
        <button class="btn danger" id="btn-remove">Remove</button>
      </div>
    </div>`) && samePane) return
  el._pane = a.pane

  const m = el.querySelector('.msg')
  if (scroll) m.scrollTop = scroll[1] ? m.scrollHeight : scroll[0]
  else m.scrollTop = m.scrollHeight
  const t = el.querySelector('textarea')
  t.value = draft
  if (hadFocus) { t.focus(); t.setSelectionRange(sel[0], sel[1]) }
}

function renderActivity() {
  const el = $('#tab-activity')
  if (el.hidden || held(renderActivity)) return
  setHTML(el, state.activity.length ? `<div class="activity">${state.activity.map(e => `
    <div class="act" data-pane="${esc(e.pane)}"><span class="dot ${e.kind}"></span>
      <span class="t">${clock(e.at)}</span><span><b>${esc(e.name)}</b> ${esc(e.text)} <span class="muted">· ${esc(e.house)}</span></span></div>`).join('')}</div>`
    : `<div class="empty">Nothing yet. Activity shows up here as agents start, finish, or need you.</div>`)
}

function renderNewForm() {
  const sel = $('#new-house')
  const names = state.houses.map(h => h.name)
  if (sel.dataset.key !== names.join('|')) {
    sel.dataset.key = names.join('|')
    sel.innerHTML = state.houses.map(h => `<option value="${esc(h.name)}">${esc(h.name)}</option>`).join('')
    sel.value = names[names.length - 1] || ''
    updateCwdHint()
  }
}

function updateCwdHint() {
  const h = state.houses.find(x => x.name === $('#new-house').value)
  $('#new-cwd').placeholder = h && h.dir ? h.dir : 'folder for the agent'
}

// ---------- events ----------

function switchTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name))
  for (const n of ['inspector', 'activity', 'new']) $('#tab-' + n).hidden = n !== name
  if (name === 'activity') renderActivity()
}

document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)))
$('#sessions').addEventListener('click', e => { const c = e.target.closest('[data-pane]'); if (c) select(c.dataset.pane) })
$('#list').addEventListener('click', e => {
  if (e.target.closest('[data-action="seen-all"]')) return markSeen(state.agents.filter(a => a.completed).map(a => a.pane))
  const c = e.target.closest('[data-pane]'); if (c) select(c.dataset.pane)
})
$('#list-filter').addEventListener('input', () => renderList())
for (const id of ['#list-chips', '#session-chips']) $(id).addEventListener('click', e => {
  const c = e.target.closest('[data-status]')
  if (c) setStatusFilter(c.dataset.status)
})
$('#tab-activity').addEventListener('click', e => { const c = e.target.closest('[data-pane]'); if (c && state.agents.some(a => a.pane === c.dataset.pane)) select(c.dataset.pane) })
$('#new-house').addEventListener('change', updateCwdHint)

function setListView(on) {
  $('#list').hidden = !on
  $('#btn-list').textContent = on ? 'Village view' : 'List view'
  store.set('view', on ? 'list' : 'village')
  renderList()
}
$('#btn-list').addEventListener('click', () => setListView($('#list').hidden))
$('#btn-alerts').addEventListener('click', async () => {
  if (!alertsOn && Notification.permission !== 'granted') {
    const p = await Notification.requestPermission()
    if (p !== 'granted') { toast('Notifications are blocked for this page in your browser settings', true); return }
  }
  alertsOn = !alertsOn
  store.set('alerts', alertsOn)
  renderAlertsBtn()
  toast(alertsOn ? "Alerts on: you'll get a notification when an agent needs you or finishes (while this tab is in the background)" : 'Alerts off')
})
$('#btn-full').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen()
  else $('#app').requestFullscreen?.()
})
document.addEventListener('fullscreenchange', () => { $('#btn-full').textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen' })

async function act(kind, body, ok) {
  if (!selected) return
  try {
    await api(`/api/agent/${encodeURIComponent(selected)}/${kind}`, body || {})
    if (ok) toast(ok)
    setTimeout(refresh, 400)
  } catch (err) { toast(err.message, true) }
}

// A pending reply is dropped once the transcript shows it (same text, from you),
// or a minute after it was sent in case the transcript words it differently.
function livePending(pane, msgs) {
  const list = pending.get(pane)
  if (!list) return []
  const yours = new Set(msgs.filter(m => m.role === 'user').slice(-10).map(m => String(m.text).trim()))
  const keep = list.filter(p => !(p.sent && (yours.has(p.text) || Date.now() - p.at > 60000)))
  if (keep.length) pending.set(pane, keep); else pending.delete(pane)
  return keep
}

function scrollConversationDown() {
  const m = $('#tab-inspector .msg')
  if (m) m.scrollTop = m.scrollHeight
}

async function sendReply() {
  const t = $('#reply')
  const text = t.value.trim()
  if (!text || sendReply.busy) return
  // Clear now and show the message in the conversation straight away: the send can
  // take a few seconds (a background session's first send opens its Herdr tab).
  // It's put back in the box if the send fails.
  sendReply.busy = true
  const pane = selected   // the selection can change while we wait
  t.value = ''
  drafts.delete(pane)
  const item = { text, at: Date.now(), sent: false }
  pending.set(pane, [...(pending.get(pane) || []), item])
  renderInspector(); scrollConversationDown()
  const slow = setTimeout(() => toast('Sending…', 'busy'), 600)   // only if it's taking a while
  try {
    await api(`/api/agent/${encodeURIComponent(pane)}/prompt`, { text })
    clearTimeout(slow)
    item.sent = true
    toast('Sent', 'ok')
    if (selected === pane) renderInspector()
    setTimeout(loadDetail, 250)
    setTimeout(loadDetail, 1500)
  } catch (err) {
    clearTimeout(slow)
    const list = (pending.get(pane) || []).filter(p => p !== item)
    if (list.length) pending.set(pane, list); else pending.delete(pane)
    if (!(drafts.get(pane) || '').trim()) {
      drafts.set(pane, text)
      const box = $('#reply')
      if (box && selected === pane) box.value = text
    }
    if (selected === pane) renderInspector()
    toast(err.message, true)
  } finally { sendReply.busy = false }
}

// Stop: mid-turn it interrupts the turn. A background session that isn't mid-turn
// (waiting for you, or idle) has no turn to interrupt, so it's stopped altogether,
// after asking. Guarded against double clicks.
async function stopAgent() {
  const a = state.agents.find(x => x.pane === selected)
  if (!a || stopAgent.busy) return
  if (a.kind === 'background' && a.status !== 'working' &&
      !confirm(`Stop "${a.name}"?\n\nThis ends the background session (claude stop). Its conversation is kept: claude attach ${a.slug || ''} brings it back.`)) return
  stopAgent.busy = true
  try {
    const r = await api(`/api/agent/${encodeURIComponent(a.pane)}/stop`, {})
    toast(r.stopped === 'session' ? 'Stopped the session' : 'Stopped the turn')
    setTimeout(refresh, 400)
  } catch (err) { toast(err.message, true) } finally { stopAgent.busy = false }
}

$('#tab-inspector').addEventListener('click', e => {
  const id = e.target.id
  if (id === 'btn-expand') setExpanded(!expanded)
  else if (id === 'steps-toggle') { showSteps = !showSteps; renderInspector() }
  else if (id === 'btn-send') sendReply()
  else if (id === 'btn-focus') act('focus', null, 'Opened in Herdr')
  else if (id === 'btn-stop') stopAgent()
  else if (id === 'btn-remove') {
    const a = state.agents.find(x => x.pane === selected)
    const what = a && a.kind === 'background'
      ? 'This stops the session and removes it from claude agents (claude rm). Its conversation is kept: claude --resume lists it.'
      : 'This closes its Herdr pane and ends the session.'
    if (a && confirm(`Remove "${a.name}"?\n\n${what}`)) act('remove', null, 'Removed')
  }
})
$('#tab-inspector').addEventListener('input', e => {
  if (e.target.id === 'reply' && selected) drafts.set(selected, e.target.value)
})
$('#tab-inspector').addEventListener('keydown', e => {
  if (e.target.id === 'reply' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendReply() }
})

$('#new-form').addEventListener('submit', async e => {
  e.preventDefault()
  const f = new FormData(e.target)
  const body = Object.fromEntries(f.entries())
  const btn = e.target.querySelector('button'); btn.disabled = true
  $('#new-status').textContent = 'Starting… (up to a minute)'
  try {
    const r = await api('/api/new', body)
    $('#new-status').textContent = ''
    e.target.reset(); renderNewForm(); updateCwdHint()
    toast(`Started ${r.name}`)
    await refresh()
    select(r.pane)
  } catch (err) {
    $('#new-status').textContent = ''
    toast(err.message, true)
  } finally { btn.disabled = false }
})

// ---------- keyboard ----------
const SHORTCUTS = [['↑ ↓  or  j k', 'Previous / next agent'], ['/', 'Filter the list (List view) or reply'], ['L', 'List / village view'],
  ['E', 'Expand / collapse'], ['Ctrl+Enter', 'Send reply'], ['Esc', 'Leave a text box, clear the filter, collapse'], ['?', 'Show these shortcuts']]
function showKeys() {
  const box = $('#keys')
  box.innerHTML = `<div class="keys-card"><div class="caps">Keyboard shortcuts</div>
    ${SHORTCUTS.map(([k, d]) => `<div class="key-row"><kbd>${esc(k)}</kbd><span>${esc(d)}</span></div>`).join('')}
    <div class="muted keys-hint">Press any key or click to close</div></div>`
  box.hidden = false
}
$('#btn-keys').addEventListener('click', showKeys)
$('#keys').addEventListener('click', () => { $('#keys').hidden = true })
function step(dir) {
  const list = byStatus($('#list').hidden ? sorted() : matching())
  if (!list.length) return
  const i = list.findIndex(a => a.pane === selected)
  const next = list[i < 0 ? 0 : (i + dir + list.length) % list.length]
  select(next.pane)
  setTimeout(() => document.querySelector(`#${$('#list').hidden ? 'sessions' : 'list'} [data-pane="${CSS.escape(next.pane)}"]`)?.scrollIntoView({ block: 'nearest' }), 0)
}
document.addEventListener('keydown', e => {
  if (!$('#keys').hidden) { $('#keys').hidden = true; if (e.key !== '?') { e.preventDefault(); return } }
  const t = e.target
  const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
  if (e.key === 'Escape') {
    if (typing) { if (t.id === 'list-filter' && t.value) { t.value = ''; renderList() } else t.blur(); return }
    if (expanded && !document.fullscreenElement) setExpanded(false)
    return
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return
  const k = e.key
  if (k === 'ArrowDown' || k === 'j') { e.preventDefault(); step(1) }
  else if (k === 'ArrowUp' || k === 'k') { e.preventDefault(); step(-1) }
  else if (k === '/') { e.preventDefault(); const f = $('#list').hidden ? $('#reply') : $('#list-filter'); if (f) f.focus() }
  else if (k === 'l' || k === 'L') setListView($('#list').hidden)
  else if (k === 'e' || k === 'E') setExpanded(!expanded)
  else if (k === '?') showKeys()
})

// ---------- loop ----------

// Come back to the view you left: list or village, expanded or not (?expand still forces it)
if (new URLSearchParams(location.search).has('expand') || store.get('expanded', false)) setExpanded(true)
if (store.get('view', 'village') === 'list') setListView(true)
renderAlertsBtn()
refresh()
connectLive()
setInterval(() => { if (!live) refresh() }, 1500)
setInterval(() => { if (selected) loadDetail() }, 4000)
setInterval(() => { renderSessions(); renderList() }, 1000)
