#!/usr/bin/env node
// Agent Village: a local page that shows your Herdr-managed Claude agents as a village.
// No dependencies. Binds to 127.0.0.1 only.

const http = require('http')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFile } = require('child_process')
const crypto = require('crypto')

const ROOT = __dirname
// Your own settings go in village.local.json (git-ignored); village.config.json has the defaults.
const LOCAL_CONFIG = path.join(ROOT, 'village.local.json')
const CONFIG_FILE = process.env.VILLAGE_CONFIG || (fs.existsSync(LOCAL_CONFIG) ? LOCAL_CONFIG : path.join(ROOT, 'village.config.json'))
const CONFIG = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
const expandHome = p => typeof p === 'string' ? p.replace(/^~(?=\/|$)/, os.homedir()) : p
CONFIG.assetZip = expandHome(CONFIG.assetZip)
CONFIG.houseZip = expandHome(CONFIG.houseZip)
for (const h of CONFIG.houses) h.dir = expandHome(h.dir)
const PORT = Number(process.env.PORT || CONFIG.port || 4777)
const HOST = '127.0.0.1'
const ASSET_DIR = path.join(ROOT, 'assets')
const DATA_DIR = process.env.VILLAGE_DATA_DIR || path.join(ROOT, 'data')
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects')
const POLL_MS = 2000
// Required on every POST (sent by the page, which gets it in index.html). Another
// site can't read the page, so it can't learn this; it changes every run.
const TOKEN = crypto.randomBytes(18).toString('base64url')

// A stray rejection or exception must not take the dashboard down: log it and carry on.
process.on('unhandledRejection', err => console.error('unhandled rejection:', err))
process.on('uncaughtException', err => console.error('uncaught exception:', err))

// ---------- assets (licensed pack: extracted locally, never committed) ----------

// Each pack is unzipped only when its marker file is missing.
const HOUSE_SPRITE = 'Cute_Fantasy_Free/Outdoor decoration/House_1_Wood_Base_Blue.png'

function unzip(args) {
  return new Promise(resolve => execFile('unzip', args, err => {
    if (err) console.warn('! unzip failed:', err.message)
    resolve()
  }))
}

async function ensureAssets() {
  fs.mkdirSync(ASSET_DIR, { recursive: true })
  // Mystic Woods: map tiles, props, slimes, player
  if (!fs.existsSync(path.join(ASSET_DIR, 'sprites', 'characters', 'slime.png'))) {
    const zip = CONFIG.assetZip
    if (!zip || !fs.existsSync(zip)) console.warn(`! Asset zip not found at ${zip}. Set "assetZip" in ${path.basename(CONFIG_FILE)}.`)
    else {
      console.log(`Extracting sprites from ${zip} ...`)
      await unzip(['-oq', zip, 'sprites/*', '-d', ASSET_DIR])
    }
  }
  // Cute Fantasy (optional): the house sprite. Without it the page draws its own house.
  const zip = CONFIG.houseZip
  if (zip && !fs.existsSync(path.join(ASSET_DIR, 'sprites', 'cute', path.basename(HOUSE_SPRITE)))) {
    if (!fs.existsSync(zip)) console.warn(`! House zip not found at ${zip}; using the built-in house.`)
    else {
      console.log(`Extracting the house sprite from ${zip} ...`)
      await unzip(['-ojq', zip, HOUSE_SPRITE, '-d', path.join(ASSET_DIR, 'sprites', 'cute')])
    }
  }
}

// ---------- herdr ----------

function herdr(args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(CONFIG.herdrBin || 'herdr', args, { timeout, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      let json = null
      try { json = JSON.parse(stdout) } catch {}
      if (json && json.error) return reject(Object.assign(new Error(json.error.message || JSON.stringify(json.error)), { code: json.error.code }))
      if (err && !json) return reject(new Error((stderr || err.message).trim()))
      resolve(json ? json.result : stdout)
    })
  })
}

// ---------- claude background sessions (what `claude agents` dispatches) ----------

// One entry per background session: { id, sessionId, name, cwd, state: working|blocked|done, ... }
function claudeSessions() {
  return new Promise(resolve => {
    execFile(CONFIG.claudeBin || 'claude', ['agents', '--json'], { timeout: 10000, maxBuffer: 8 << 20, cwd: os.homedir() }, (err, stdout) => {
      let list = null
      try { list = JSON.parse(stdout) } catch {}
      resolve(Array.isArray(list) ? list : null)
    })
  })
}

// working -> out working; blocked -> needs your reply; failed/crashed -> needs a look;
// done/stopped -> idle (done ones show as completed)
const sessionStatus = s => s.state === 'working' ? 'working' : s.state === 'blocked' ? 'blocked'
  : s.state === 'failed' || s.state === 'crashed' ? 'failed'
  : s.state === 'done' || s.state === 'stopped' ? 'idle' : s.status === 'busy' ? 'working' : 'idle'

// Herdr panes that look like Claude agents but are only views onto background
// sessions: the `claude agents` dashboard, and `claude attach <id>` tabs (which the
// village opens to talk to a session). Returns { kind: 'dashboard' },
// { kind: 'attach', target }, or null for a real agent.
async function paneView(paneId) {
  try {
    const info = await herdr(['pane', 'process-info', '--pane', paneId])
    const procs = (info && info.process_info && info.process_info.foreground_processes) || []
    for (const p of procs) {
      let argv
      try { argv = fs.readFileSync(`/proc/${p.pid}/cmdline`, 'latin1').split('\0').filter(Boolean) } catch { continue }
      const i = argv.findIndex(a => /(^|\/)claude$/.test(a))
      if (i < 0) continue
      if (argv[i + 1] === 'agents') return { kind: 'dashboard' }
      if (argv[i + 1] === 'attach' && argv[i + 2]) return { kind: 'attach', target: argv[i + 2] }
      // A real agent: note when its Claude started (its /proc entry's birth), so an
      // older session's transcript in the same folder isn't mistaken for this one
      let startedAt = null
      try { startedAt = fs.statSync(`/proc/${p.pid}`).ctimeMs } catch {}
      return { kind: 'agent', startedAt }
    }
  } catch {}
  return null
}

function claudeCli(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile(CONFIG.claudeBin || 'claude', args, { timeout, maxBuffer: 8 << 20, cwd: os.homedir() }, (err, stdout, stderr) => {
      if (err) return reject(new Error(((stderr || '') + (stdout || '')).trim() || err.message))
      resolve(stdout)
    })
  })
}

// "manual-modpack-update-bisecthosting" -> "Manual modpack update bisecthosting",
// "wsl-herdr-github-windows-setup" -> "WSL herdr github windows setup"
const ACRONYMS = new Set(['wsl', 'api', 'ui', 'ux', 'pr', 'ci', 'cd', 'cli', 'mcp', 'ai', 'ssh', 'url', 'json', 'html', 'css', 'sql', 'db', 'id', 'adb', 'tv', 'os', 'vm', 'aws', 'gcp', 'sdk', 'jwt', 'oauth', 'http', 'dns', 'ip'])
const prettyName = s => {
  if (!/^[a-z0-9]+(-[a-z0-9]+)+$/.test(s || '')) return s
  const words = s.split('-').map(w => ACRONYMS.has(w) ? w.toUpperCase() : w)
  return words[0].charAt(0).toUpperCase() + words[0].slice(1) + (words.length > 1 ? ' ' + words.slice(1).join(' ') : '')
}

// A session's transcript: usually under its cwd's project folder; otherwise search them all.
const sessionFiles = new Map() // sessionId -> path
function transcriptForSession(sessionId, cwd) {
  if (!sessionId) return null
  const cached = sessionFiles.get(sessionId)
  if (cached && fs.existsSync(cached)) return cached
  const name = sessionId + '.jsonl'
  const tryDir = d => { const p = path.join(PROJECTS_DIR, d, name); return fs.existsSync(p) ? p : null }
  let file = cwd ? tryDir(slugFor(cwd)) : null
  if (!file) { try { for (const d of fs.readdirSync(PROJECTS_DIR)) if ((file = tryDir(d))) break } catch {} }
  if (file) sessionFiles.set(sessionId, file)
  return file
}

// Subagents a session has running: <transcript dir>/<sessionId>/subagents/agent-*.meta.json
// with `finished` not yet set. One whose log hasn't moved in 15 minutes is treated as gone.
const SUBAGENT_STALE_MS = 15 * 60e3
function runningSubagents(transcript) {
  if (!transcript) return []
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents')
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  const out = []
  for (const f of names) {
    if (!f.endsWith('.meta.json')) continue
    let meta, metaStat
    try { metaStat = fs.statSync(path.join(dir, f)); meta = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { continue }
    if (meta.finished) continue
    let last = metaStat.mtimeMs
    try { last = Math.max(last, fs.statSync(path.join(dir, f.replace(/\.meta\.json$/, '.jsonl'))).mtimeMs) } catch {}
    if (Date.now() - last > SUBAGENT_STALE_MS) continue
    out.push({ id: f.replace(/^agent-/, '').replace(/\.meta\.json$/, ''), type: meta.agentType || 'agent', description: meta.description || '', since: metaStat.birthtimeMs || metaStat.mtimeMs })
  }
  return out.sort((a, b) => a.since - b.since)
}

// ---------- houses ----------

// The first house whose `titles` keywords appear in the session's name, or whose
// `match` strings appear in its folder (both case-insensitive); else the catch-all
// house (no `match` and no `titles`).
function houseFor(cwd, title) {
  const lc = (cwd || '').toLowerCase(), lt = (title || '').toLowerCase()
  for (const h of CONFIG.houses) {
    if ((h.titles || []).some(m => lt.includes(m.toLowerCase()))) return h.name
    if ((h.match || []).some(m => lc.includes(m.toLowerCase()))) return h.name
  }
  const fallback = CONFIG.houses.find(h => !(h.match || []).length && !(h.titles || []).length)
  return (fallback || CONFIG.houses[CONFIG.houses.length - 1]).name
}

// ---------- transcripts ----------

const slugFor = cwd => cwd.replace(/[^A-Za-z0-9]/g, '-')
const transcriptCache = new Map() // file -> { mtimeMs, size, info }
const titleIndex = new Map()      // file -> { mtimeMs, titles:Set }
const MAX_STEPS = 50              // the UI shows the last 30; keep a little more
// Files looked at this poll; caches drop everything else afterwards, so they don't
// grow for every transcript ever seen.
let touched = new Set()
const TAIL_BYTES = 3 << 20

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r')
  try {
    const { size } = fs.fstatSync(fd)
    const start = Math.max(0, size - bytes)
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    let text = buf.toString('utf8')
    if (start > 0) text = text.slice(text.indexOf('\n') + 1)
    return text
  } finally { fs.closeSync(fd) }
}

function titlesOf(file, stat) {
  touched.add(file)
  const c = titleIndex.get(file)
  if (c && c.mtimeMs === stat.mtimeMs) return c.titles
  const titles = new Set()
  try {
    const text = readTail(file, TAIL_BYTES)
    for (const m of text.matchAll(/"(?:aiTitle|agentName|customTitle)":"((?:[^"\\]|\\.)*)"/g)) {
      try { titles.add(JSON.parse(`"${m[1]}"`)) } catch {}
    }
  } catch {}
  titleIndex.set(file, { mtimeMs: stat.mtimeMs, titles })
  return titles
}

function findTranscript(agent, claimed, startedAt) {
  const cwd = agent.foreground_cwd || agent.cwd
  if (!cwd) return null
  const dir = path.join(PROJECTS_DIR, slugFor(cwd))
  let files
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => {
      const p = path.join(dir, f)
      return { p, stat: fs.statSync(p) }
    }).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
  } catch { return null }
  const title = agent.terminal_title_stripped
  if (title) {
    const hit = files.find(f => !claimed.has(f.p) && titlesOf(f.p, f.stat).has(title))
    if (hit) return hit.p
  }
  // No title match: take the newest unclaimed transcript, but only one written since
  // this pane's Claude started. A fresh Claude that hasn't written yet would
  // otherwise get an old session's transcript (and show up "completed").
  const free = files.find(f => !claimed.has(f.p) && (!startedAt || f.stat.mtimeMs >= startedAt - 5000))
  return free ? free.p : null
}

const TICKET_RE = /\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b/g
const PR_RE = /\b([A-Za-z][A-Za-z0-9_.-]{1,40}#\d{1,6})\b/g
const NOT_TICKETS = /^(UTF|ISO|HTTP|SHA|RFC|CVE|ES|TLS|SSL)-/

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(c => c && c.type === 'text').map(c => c.text).join('\n')
}

function shortTool(name) {
  if (!name) return null
  const parts = name.split('__')
  return parts[parts.length - 1]
}

function summarizeInput(input) {
  if (!input || typeof input !== 'object') return ''
  const v = input.description || input.command || input.file_path || input.pattern || input.query || input.url || input.prompt || ''
  return String(v).replace(/\s+/g, ' ').slice(0, 140)
}

function parseTranscript(file) {
  let stat
  try { stat = fs.statSync(file) } catch { return null }
  touched.add(file)
  const c = transcriptCache.get(file)
  if (c && c.mtimeMs === stat.mtimeMs && c.size === stat.size) return c.info

  const info = {
    file, sessionId: path.basename(file, '.jsonl'), title: null, model: null,
    lastPrompt: null, lastPromptAt: null, lastActivityAt: stat.mtimeMs,
    messages: [], steps: [], chips: [],
  }
  const chips = new Map()
  const addChips = text => {
    for (const m of text.matchAll(TICKET_RE)) if (!NOT_TICKETS.test(m[1])) { chips.delete(m[1]); chips.set(m[1], 'ticket') }
    for (const m of text.matchAll(PR_RE)) { chips.delete(m[1]); chips.set(m[1], 'pr') }
  }

  let text
  try { text = readTail(file, TAIL_BYTES) } catch { return null }
  let steps = []
  for (const line of text.split('\n')) {
    if (!line) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (e.type === 'ai-title' && e.aiTitle) info.title = e.aiTitle
    if (e.type === 'custom-title' && e.customTitle) info.title = e.customTitle
    if (e.isSidechain) continue
    const ts = e.timestamp ? Date.parse(e.timestamp) : null
    if (e.type === 'user' && e.message && !e.isMeta) {
      const content = e.message.content
      const isToolResult = Array.isArray(content) && content.some(c => c && c.type === 'tool_result')
      const t = textOf(content)
      if (!isToolResult && t && !t.trimStart().startsWith('<')) {
        info.lastPrompt = t
        info.lastPromptAt = ts
        steps = []
        addChips(t)
        info.messages.push({ role: 'user', text: t, at: ts })
      }
    } else if (e.type === 'assistant' && e.message) {
      if (e.message.model) info.model = e.message.model
      const content = Array.isArray(e.message.content) ? e.message.content : []
      for (const part of content) {
        if (part.type === 'tool_use') {
          steps.push({ tool: shortTool(part.name), at: ts, detail: summarizeInput(part.input) })
        } else if (part.type === 'text' && part.text && part.text.trim()) {
          addChips(part.text)
          info.messages.push({ role: 'agent', text: part.text, at: ts })
        }
      }
    }
  }
  info.stepTotal = steps.length
  info.steps = steps.slice(-MAX_STEPS)
  info.messages = info.messages.slice(-12)
  info.chips = [...chips].slice(-12).map(([label, kind]) => ({ label, kind }))
  transcriptCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, info })
  return info
}

// One plain line from a message, for the list view: markdown stripped, clipped.
// For an agent reply, a "result:" line is the agent's own headline, so it wins.
function oneLine(text, max = 160) {
  if (!text) return null
  const lines = String(text).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('```'))
  const result = lines.find(l => /^result:/i.test(l))
  let s = (result ? result.replace(/^result:\s*/i, '') : lines[0]) || ''
  s = s.replace(/^#+\s*|^[-*]\s+|^\d+\.\s+/, '').replace(/[*`]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim()
  return s ? (s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s) : null
}

// ---------- live state ----------

const today = () => new Date().toLocaleDateString('en-CA')
const statsFile = path.join(DATA_DIR, 'stats.json')
let stats = { date: today(), finished: 0 }
try {
  const s = JSON.parse(fs.readFileSync(statsFile, 'utf8'))
  if (s && typeof s.date === 'string' && Number.isFinite(s.finished)) stats = s
} catch {}
const stoppedAt = new Map() // pane -> when you pressed Stop, so that turn doesn't count as "finished"
function bumpFinished() {
  if (stats.date !== today()) stats = { date: today(), finished: 0 }
  stats.finished++
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(statsFile, JSON.stringify(stats)) } catch {}
}

const tracked = new Map() // pane_id -> { status, since }
const activity = []       // newest first
let snapshot = { agents: [], error: null, at: 0 }

function logActivity(kind, agent, text) {
  activity.unshift({ at: Date.now(), kind, pane: agent.pane, name: agent.name, house: agent.house, text })
  activity.length = Math.min(activity.length, 200)
}

let polling = false
async function poll() {
  if (polling) return
  polling = true
  try { await pollOnce() } catch (err) { console.warn('poll failed:', err.message) } finally { polling = false }
  broadcast()
}

// Live updates: pages hold open /api/events and get the state whenever it
// changes, instead of polling for it. (`now` is left out of the comparison: it
// changes every time but isn't news.)
const streams = new Set()
let lastSent = ''
function broadcast(force) {
  if (!streams.size) return
  const state = publicState()
  const key = JSON.stringify({ ...state, now: 0 })
  if (key === lastSent && !force) return
  lastSent = key
  const msg = `data: ${JSON.stringify(state)}\n\n`
  for (const res of streams) write(res, msg)
}
const MAX_STREAMS = 20
// A listener that isn't reading (a frozen tab, a dead connection) would buffer every
// update forever; past 1MB queued it's cut off and the browser reconnects.
function write(res, msg) {
  if (res.writableLength > 1 << 20) { streams.delete(res); res.destroy(); return }
  res.write(msg)
}
function openStream(req, res) {
  if (streams.size >= MAX_STREAMS) return send(res, 503, { error: 'too many open pages' })
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff' })
  res.write(`retry: 2000\ndata: ${JSON.stringify(publicState())}\n\n`)
  streams.add(res)
  // A named event, not a comment, so the page sees it and can tell a live stream
  // from one that silently died (it reconnects if these stop arriving)
  const ping = setInterval(() => write(res, 'event: ping\ndata: 1\n\n'), 15000)
  req.on('close', () => { clearInterval(ping); streams.delete(res) })
}

let attachPanes = new Map()  // background session id -> herdr pane running `claude attach <id>`

async function pollOnce() {
  const [sessions, herdrList] = await Promise.all([
    claudeSessions(),
    herdr(['agent', 'list']).then(r => (r && r.agents) || [], err => ({ error: err.message })),
  ])
  const herdrError = herdrList.error ? `Can't reach Herdr: ${herdrList.error}` : null
  const sessionsError = sessions ? null : "Can't list background sessions (`claude agents --json` failed)"
  touched = new Set()

  const claimed = new Set()
  const now = Date.now()
  const agents = []
  const seen = new Set()
  const firstPoll = !snapshot.at

  // Track status changes per agent, for "since" times and the activity feed.
  const track = (agent, t) => {
    const { pane, status } = agent
    if (t) {
      const last = t.steps[t.steps.length - 1]
      agent.stepCount = t.stepTotal
      if (status === 'working' || status === 'blocked') agent.tool = last ? last.tool : null
      const lastMsg = t.messages[t.messages.length - 1]
      const lastReply = [...t.messages].reverse().find(m => m.role === 'agent')
      agent.task = oneLine(t.lastPrompt, 140)
      agent.summary = lastReply ? oneLine(lastReply.text) : null
      // Completed: not running, and the last word is the agent's answer. (Not keyed
      // on lastPrompt: on a long turn the prompt can fall outside the tail we read.)
      agent.completed = (status === 'idle' || status === 'done') && !!lastMsg && lastMsg.role === 'agent'
    }
    if (agent.doneState && (status === 'idle' || status === 'done')) agent.completed = true
    delete agent.doneState
    const prev = tracked.get(pane)
    if (!prev) {
      const since = status === 'working' && t && t.lastPromptAt ? t.lastPromptAt : (t ? t.lastActivityAt : now)
      tracked.set(pane, { status, since })
      if (!firstPoll) logActivity('joined', agent, `moved into ${agent.house}`)
    } else if (prev.status !== status) {
      if (prev.status === 'working' && (status === 'idle' || status === 'done')) {
        if (now - (stoppedAt.get(pane) || 0) < 15000) logActivity('status', agent, 'was stopped')
        else { bumpFinished(); logActivity('finished', agent, 'finished and went home') }
        stoppedAt.delete(pane)
      }
      else if (status === 'working') logActivity('working', agent, 'headed out to work')
      else if (status === 'blocked') logActivity('blocked', agent, 'needs your input')
      else if (status === 'failed') logActivity('blocked', agent, agent.bgState === 'crashed' ? 'crashed' : 'ran into a problem')
      else logActivity('status', agent, `is ${status}`)
      tracked.set(pane, { status, since: now })
    }
    agent.statusSince = tracked.get(pane).since
    seen.add(pane)
    agents.push(agent)
  }

  // 1. Background sessions from `claude agents`: one slime each.
  const sessionIds = new Set()
  for (const s of sessions || []) {
    const file = transcriptForSession(s.sessionId, s.cwd)
    if (file) claimed.add(file)
    sessionIds.add(s.sessionId)
    const t = file ? parseTranscript(file) : null
    const slug = s.name || (t && t.title) || s.id
    track({
      pane: 'bg:' + s.id, bgId: s.id, slug, herdrName: null, kind: 'background', name: prettyName(slug),
      status: sessionStatus(s), bgState: s.state || null, doneState: s.state === 'done', cwd: s.cwd, house: houseFor(s.cwd, slug), workspace: null, focused: false,
      tool: null, stepCount: 0, statusSince: now,
      lastActivityAt: t ? t.lastActivityAt : null, model: t ? t.model : null,
      sessionId: s.sessionId, transcript: file, subagents: runningSubagents(file),
    }, t)
  }

  // 2. Claude agents running in herdr panes, except views onto background sessions
  //    (dashboards, attach tabs) and panes showing a session we already have.
  const attach = new Map()
  const list = herdrList.error ? [] : herdrList
  // Agents with titles go first so a fallback match can't take their transcript.
  const ordered = [...list].sort((a, b) => (b.terminal_title_stripped ? 1 : 0) - (a.terminal_title_stripped ? 1 : 0))
  for (const a of ordered) {
    const view = await paneView(a.pane_id)
    if (view && view.kind === 'dashboard') continue
    if (view && view.kind === 'attach') { attach.set(view.target, a.pane_id); continue }
    const file = findTranscript(a, claimed, view && view.startedAt)
    const t = file ? parseTranscript(file) : null
    if (t && sessionIds.has(t.sessionId)) continue
    if (file) claimed.add(file)
    const cwd = a.foreground_cwd || a.cwd
    const slug = (t && t.title) || a.terminal_title_stripped || a.name || path.basename(cwd || '') || a.pane_id
    track({
      pane: a.pane_id, herdrName: a.name || null, slug, kind: a.agent, name: prettyName(slug),
      status: a.agent_status || 'unknown', cwd, house: houseFor(cwd, slug), workspace: a.workspace_id, focused: !!a.focused,
      tool: null, stepCount: 0, statusSince: now,
      lastActivityAt: t ? t.lastActivityAt : null, model: t ? t.model : null,
      sessionId: t ? t.sessionId : null, transcript: file, subagents: runningSubagents(file),
    }, t)
  }
  // A source that failed this poll (a CLI timeout, Herdr restarting) keeps its agents
  // as they were, instead of them all "leaving" and rejoining with reset timers.
  for (const a of snapshot.agents) {
    if (seen.has(a.pane)) continue
    if ((a.kind === 'background' && !sessions) || (a.kind !== 'background' && herdrList.error)) {
      agents.push(a); seen.add(a.pane)
      if (a.transcript) touched.add(a.transcript)
    }
  }
  for (const pane of [...tracked.keys()]) {
    if (!seen.has(pane)) {
      const gone = snapshot.agents.find(x => x.pane === pane)
      if (gone) logActivity('left', gone, 'left the village')
      tracked.delete(pane)
    }
  }
  agents.sort((a, b) => a.pane.localeCompare(b.pane, undefined, { numeric: true }))
  if (!herdrList.error) attachPanes = attach
  snapshot = { agents, error: sessionsError || herdrError, at: now }
  for (const m of [transcriptCache, titleIndex]) for (const f of m.keys()) if (!touched.has(f)) m.delete(f)
  if (sessions) { const ids = new Set(sessions.map(x => x.sessionId)); for (const id of sessionFiles.keys()) if (!ids.has(id)) sessionFiles.delete(id) }
}

function publicState() {
  if (stats.date !== today()) stats = { date: today(), finished: 0 }
  const running = snapshot.agents.filter(a => a.status === 'working' || a.status === 'blocked').length
  return {
    at: snapshot.at, now: Date.now(), error: snapshot.error,
    houses: CONFIG.houses.map(h => ({ name: h.name, roof: h.roof, dir: h.dir })),
    agents: snapshot.agents.map(({ transcript, ...a }) => a),
    stats: { running, total: snapshot.agents.length, finishedToday: stats.finished },
    activity: activity.slice(0, 80),
  }
}

function agentDetail(pane) {
  const a = snapshot.agents.find(x => x.pane === pane)
  if (!a) return null
  const t = a.transcript ? parseTranscript(a.transcript) : null
  const { transcript, ...rest } = a
  return { ...rest, messages: t ? t.messages : [], steps: t ? t.steps : [], stepTotal: t ? t.stepTotal : 0, chips: t ? t.chips : [], lastPrompt: t ? t.lastPrompt : null }
}

// ---------- actions ----------

function slugName(s) {
  const n = String(s || 'agent').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, '').replace(/-+$/, '').slice(0, 26) || 'agent'
  const taken = new Set(snapshot.agents.map(a => a.herdrName).filter(Boolean))
  let out = n, i = 2
  while (taken.has(out)) out = `${n}-${i++}`
  return out
}

// The Herdr workspace new tabs go in (`herdrWorkspace`, default "agents")
async function agentsWorkspace() {
  const workspaces = (await herdr(['workspace', 'list'])).workspaces || []
  const ws = workspaces.find(w => w.label === (CONFIG.herdrWorkspace || 'agents')) || workspaces.find(w => w.focused) || workspaces[0]
  if (!ws) throw new Error('No Herdr workspace found. Start herdr first.')
  return ws
}

function paneOfTab(tab) {
  const root = tab && (tab.root_pane || (tab.tab && tab.tab.root_pane))
  const paneId = root && (root.pane_id || root)
  if (!paneId || typeof paneId !== 'string') throw new Error('Herdr did not return a pane for the new tab')
  return paneId
}

// The claude binary by absolute path, so a fresh Herdr tab runs it whatever its PATH
const claudePath = (() => {
  if (CONFIG.claudeBin) return CONFIG.claudeBin
  for (const d of (process.env.PATH || '').split(':').concat(path.join(os.homedir(), '.local', 'bin'))) {
    const p = path.join(d, 'claude')
    try { fs.accessSync(p, fs.constants.X_OK); return p } catch {}
  }
  return 'claude'
})()
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`
const sleep = ms => new Promise(r => setTimeout(r, ms))

// A Herdr tab running `claude attach <id>`: the background session's own UI, which
// Herdr can type into. Opened on first use and reused (found again each poll by its
// command line); closing it doesn't stop the session.
const attaching = new Map() // id -> Promise<pane>
async function attachPane(agent, focus) {
  const id = agent.bgId
  const known = attachPanes.get(id)
  if (known) {
    try { await herdr(['pane', 'get', known]); return known } catch { attachPanes.delete(id) }
  }
  if (attaching.has(id)) return attaching.get(id)
  const job = (async () => {
    const ws = await agentsWorkspace()
    const pane = paneOfTab(await herdr(['tab', 'create', '--workspace', ws.workspace_id, '--cwd', agent.cwd || os.homedir(),
      '--label', String(agent.slug || id).slice(0, 28), focus ? '--focus' : '--no-focus']))
    await herdr(['pane', 'run', pane, `${shq(claudePath)} attach ${shq(id)}`])
    // ready once Herdr sees Claude in the pane and it has settled
    for (let i = 0; i < 120; i++) {
      await sleep(250)
      let a
      try { a = (await herdr(['agent', 'get', pane])).agent } catch { continue }
      if (a && a.agent === 'claude' && a.agent_status !== 'unknown') { attachPanes.set(id, pane); return pane }
    }
    throw new Error('Opened the session in Herdr, but it didn\'t come up within 30s')
  })()
  attaching.set(id, job)
  try { return await job } finally { attaching.delete(id) }
}

async function backgroundAction(agent, kind, body) {
  const done = r => { setTimeout(poll, 300); return r }
  switch (kind) {
    case 'focus': {
      const pane = await attachPane(agent, true)
      await herdr(['agent', 'focus', pane])
      break
    }
    case 'prompt': {
      const text = String(body.text || '').trim()
      if (!text) throw new Error('Nothing to send')
      const pane = await attachPane(agent, false)
      // No '--' before the text: herdr reads it as positional even when it looks like a
      // flag ("--wait", "- fix it"), and treats a literal '--' as an unknown option.
      try { await herdr(['agent', 'prompt', pane, text], 20000) } catch (err) {
        if (err.code === 'agent_blocked') throw new Error('It\'s waiting on a question or permission prompt. Use Open in Herdr to answer it.')
        throw err
      }
      break
    }
    case 'stop': {
      if (agent.status === 'working') {
        // Mid-turn: interrupt it with one Esc. Re-check the live state first: Esc on an
        // idle Claude prompt does nothing, and a second one opens the rewind menu.
        const pane = await attachPane(agent, false)
        const live = (await herdr(['agent', 'get', pane])).agent
        if (live && live.agent_status === 'working') { stoppedAt.set(agent.pane, Date.now()); await herdr(['agent', 'send-keys', pane, 'esc']); return done({ ok: true, stopped: 'turn' }) }
      }
      // Not mid-turn (waiting for you, or idle): stop the session itself. Its
      // conversation is kept; `claude attach <id>` brings it back.
      await claudeCli(['stop', agent.bgId])
      const pane = attachPanes.get(agent.bgId)
      if (pane) { try { await herdr(['pane', 'close', pane]) } catch {} attachPanes.delete(agent.bgId) }
      return done({ ok: true, stopped: 'session' })
    }
    case 'remove': {
      await claudeCli(['rm', agent.bgId])
      const pane = attachPanes.get(agent.bgId)
      if (pane) { try { await herdr(['pane', 'close', pane]) } catch {} attachPanes.delete(agent.bgId) }
      break
    }
    default: throw new Error('Unknown action')
  }
  setTimeout(poll, 300)
  return { ok: true }
}

async function startAgent({ house, name, prompt, cwd }) {
  const h = CONFIG.houses.find(x => x.name === house) || CONFIG.houses[CONFIG.houses.length - 1]
  const raw = cwd && String(cwd).trim() ? String(cwd).trim() : h.dir
  if (!raw) throw httpError(400, `No folder for this house; set "dir" in ${path.basename(CONFIG_FILE)}`)
  // An absolute path to a real folder. (Relative paths would resolve against the
  // server's folder here but against something else in Herdr.)
  if (!path.isAbsolute(raw)) throw httpError(400, `Use a full path, like /home/you/project (got: ${raw})`)
  const dir = path.resolve(raw)
  if (!fs.existsSync(dir)) {
    if (h.dir && dir === path.resolve(h.dir)) fs.mkdirSync(dir, { recursive: true })
    else throw httpError(400, `Folder does not exist: ${dir}`)
  }
  if (!fs.statSync(dir).isDirectory()) throw httpError(400, `Not a folder: ${dir}`)
  const ws = await agentsWorkspace()
  const herdrName = slugName(name || house)
  const paneId = paneOfTab(await herdr(['tab', 'create', '--workspace', ws.workspace_id, '--cwd', dir, '--label', herdrName, '--no-focus']))
  await herdr(['agent', 'start', herdrName, '--kind', 'claude', '--pane', paneId, '--timeout', '60000'], 70000)
  if (prompt && String(prompt).trim()) await herdr(['agent', 'prompt', herdrName, String(prompt).trim()], 20000)
  setTimeout(poll, 300)
  return { pane: paneId, name: herdrName }
}

async function action(pane, kind, body) {
  const agent = snapshot.agents.find(a => a.pane === pane)
  if (!agent) throw new Error('That agent is gone')
  if (agent.kind === 'background') return backgroundAction(agent, kind, body)
  switch (kind) {
    case 'prompt': {
      const text = String(body.text || '').trim()
      if (!text) throw new Error('Nothing to send')
      await herdr(['agent', 'prompt', pane, text], 20000)
      break
    }
    case 'stop': {
      // Re-check first: Esc on an idle Claude does nothing, and a second opens the rewind menu
      const live = (await herdr(['agent', 'get', pane])).agent
      if (!live || (live.agent_status !== 'working' && live.agent_status !== 'blocked')) throw new Error("It isn't busy, so there's nothing to stop")
      stoppedAt.set(pane, Date.now())
      await herdr(['agent', 'send-keys', pane, 'esc'])
      break
    }
    case 'focus': await herdr(['agent', 'focus', pane]); break
    case 'remove': await herdr(['pane', 'close', pane]); break
    default: throw new Error('Unknown action')
  }
  setTimeout(poll, 300)
  return { ok: true }
}

// ---------- http ----------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' }

const httpError = (status, message) => Object.assign(new Error(message), { status })

// Only the page's own files may run or load: if some text ever slipped past esc(),
// it still couldn't load a script or send data anywhere. No framing (clickjacking).
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP, 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' }

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS })
  res.end(type === 'application/json' ? JSON.stringify(body) : body)
}

function serveFile(res, base, rel) {
  const file = path.resolve(base, '.' + path.posix.normalize('/' + rel))
  if (!file.startsWith(base + path.sep)) return send(res, 403, { error: 'forbidden' })
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'not found' })
    // the page carries this run's POST token
    if (path.basename(file) === 'index.html') data = data.toString('utf8').replace('<head>', `<head>\n<meta name="village-token" content="${TOKEN}">`)
    send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream')
  })
}

const MAX_BODY = 1 << 20
// Collects raw bytes (so a character split across chunks isn't garbled), refuses
// bodies over 1MB, and always settles. A body must be a JSON object.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0, done = false
    const fail = e => { if (!done) { done = true; reject(e) } }
    req.on('data', c => {
      if (done) return
      size += c.length
      if (size > MAX_BODY) { fail(httpError(413, 'Request too large')); req.resume(); return }
      chunks.push(c)
    })
    req.on('error', fail)
    req.on('aborted', () => fail(httpError(400, 'Request aborted')))
    req.on('end', () => {
      if (done) return
      done = true
      const text = Buffer.concat(chunks).toString('utf8')
      let body
      try { body = text ? JSON.parse(text) : {} } catch { return reject(httpError(400, 'Body is not valid JSON')) }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(httpError(400, 'Body must be a JSON object'))
      resolve(body)
    })
  })
}

// Requests must be addressed to this server by name. A site that points its own
// domain at 127.0.0.1 (DNS rebinding) sends its own Host, so it's turned away;
// POSTs must also come from this page (Origin) and carry the token.
const allowedHosts = () => { const port = server.address() ? server.address().port : PORT; return new Set([`127.0.0.1:${port}`, `localhost:${port}`]) }
function checkRequest(req) {
  const hosts = allowedHosts()
  if (!hosts.has(String(req.headers.host || '').toLowerCase())) return [421, 'This server only answers to 127.0.0.1 or localhost']
  if (req.method === 'POST') {
    const origin = req.headers.origin
    if (origin && !hosts.has(origin.replace(/^http:\/\//, '').toLowerCase())) return [403, 'Cross-site request refused']
    if (req.headers['x-village'] !== TOKEN) return [403, 'Missing or stale page token: reload the page']
  }
  return null
}

const server = http.createServer(async (req, res) => {
  try {
    const bad = checkRequest(req)
    if (bad) return send(res, bad[0], { error: bad[1] })
    let url
    try { url = new URL(req.url, `http://${HOST}`) } catch { return send(res, 400, { error: 'bad request' }) }
    const p = url.pathname
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, publicState())
    if (req.method === 'GET' && p === '/api/events') return openStream(req, res)
    let m
    if (req.method === 'GET' && (m = p.match(/^\/api\/agent\/([^/]+)$/))) {
      const d = agentDetail(decodeURIComponent(m[1]))
      return d ? send(res, 200, d) : send(res, 404, { error: 'not found' })
    }
    if (req.method === 'POST' && (m = p.match(/^\/api\/agent\/([^/]+)\/(prompt|stop|focus|remove)$/))) {
      return send(res, 200, await action(decodeURIComponent(m[1]), m[2], await readBody(req)))
    }
    if (req.method === 'POST' && p === '/api/new') return send(res, 200, await startAgent(await readBody(req)))
    if (req.method === 'GET' && p.startsWith('/assets/')) return serveFile(res, ASSET_DIR, p.slice('/assets'.length))
    if (req.method === 'GET') return serveFile(res, path.join(ROOT, 'public'), p === '/' ? '/index.html' : p)
    send(res, 405, { error: 'method not allowed' })
  } catch (err) {
    if (res.headersSent) { res.destroy(); return }
    send(res, err.status || 500, { error: err.message })
  }
})

if (require.main === module) {
  ;(async () => {
    await ensureAssets()
    await poll()
    setInterval(poll, POLL_MS)
    // Can't listen (port taken, say): say so and exit, rather than run on unreachable
    server.on('error', err => { console.error(`Can't start on ${HOST}:${PORT}: ${err.message}`); process.exit(1) })
    server.listen(PORT, HOST, () => console.log(`Agent Village on http://${HOST}:${PORT}`))
  })()
}

// for tests: the server without the polling loop
module.exports = { server, TOKEN, readBody, startAgent, oneLine, pollOnce, publicState }
