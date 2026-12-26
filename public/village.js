// Canvas village: static scenery is drawn once; characters and labels every frame.
const T = 16
const COLS = 32, ROWS = 20
export const W = COLS * T, H = ROWS * T

const loadImg = src => new Promise(res => {
  const i = new Image()
  i.onload = () => res(i)
  i.onerror = () => { console.warn('missing sprite', src); res(null) }
  i.src = '/assets/sprites/' + src
})

function rng(seed) {
  return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
}

function hashStr(s) {
  let h = 2166136261
  for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
  return h >>> 0
}

function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16)
  const f = v => Math.max(0, Math.min(255, Math.round(amt < 0 ? v * (1 + amt) : v + (255 - v) * amt)))
  return `rgb(${f(n >> 16)},${f((n >> 8) & 255)},${f(n & 255)})`
}

export function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return `${h}h${String(m % 60).padStart(2, '0')}m`
}

const SLIME_HUES = [0, 300, 230, 120, 40, 180, 330, 80]
// House sprites. Each is drawn per frame at `scale` of its size, from a 4x
// nearest-neighbour copy with smoothing on, so its pixels are finer than the
// map grid with crisp edges. (ax, ay) is the door threshold, local to the sprite.
//  CUTE:  House_1_Wood_Base_Blue.png from the Cute Fantasy pack (if extracted)
//  DRAWN: the built-in fallback drawn by houseSprite()
const CUTE_HOUSE = { w: 96, h: 128, ax: 47.5, ay: 112, chimney: { x: 64.5, y: 19 }, scale: 0.7 }
const DRAWN_HOUSE = { w: 72, h: 100, ax: 36, ay: 96, chimney: { x: 50, y: 14 }, scale: 0.8 }
const HOUSE_HI = 4
// Dims the scenery (not the characters or labels) so the scene sits darker
const SCENE_DIM = 'rgba(6,14,22,.52)'
// Navigation grid: 8px cells over the map
const NAV = 8, NAV_W = W / NAV, NAV_H = H / NAV

// Tiny binary min-heap keyed on f, for A*
class Heap {
  constructor() { this.a = [] }
  get size() { return this.a.length }
  push(n) {
    const a = this.a; a.push(n)
    for (let i = a.length - 1; i > 0;) { const p = (i - 1) >> 1; if (a[p].f <= a[i].f) break; [a[p], a[i]] = [a[i], a[p]]; i = p }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop()
    if (a.length) {
      a[0] = last
      for (let i = 0; ;) {
        const l = 2 * i + 1, r = l + 1; let m = i
        if (l < a.length && a[l].f < a[m].f) m = l
        if (r < a.length && a[r].f < a[m].f) m = r
        if (m === i) break
        ;[a[m], a[i]] = [a[i], a[m]]; i = m
      }
    }
    return top
  }
}
// Subagents' mini slimes: drawn at MINI_SCALE, trailing their parent at these
// offsets (map px from the parent's feet), filled in order
const MINI_SCALE = 0.55
const MINI_OFFSETS = [[-12, 2], [12, 2], [-21, 3], [21, 3], [-7, 8], [7, 8], [0, 10], [-16, 9], [16, 9]]
const isOut = a => a.status === 'working'      // out in the pen, working
const isWaiting = a => a.status === 'blocked' || a.status === 'failed'  // needs you (a question, or it failed): queues up beside Me
const isFresh = a => !!a.completed && !isOut(a) && !isWaiting(a)  // finished, and you haven't looked yet
// "!" colour by how long a slime has been waiting for you
const waitColor = ms => ms < 60e3 ? '#f5c542' : ms < 300e3 ? '#f08a24' : '#e5484d'

export class Village {
  constructor(canvas, { onSelect } = {}) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
    this.onSelect = onSelect || (() => {})
    this.houses = []
    this.agents = []
    this.sims = new Map()
    this.minis = new Map() // subagents: little slimes that trail their parent
    this.selected = null
    this.clockSkew = 0
    this.t = 0
    this.hover = null
    this.house = DRAWN_HOUSE
    // Select on press, not on click: slimes wander, so by the time the button
    // comes up the one you pressed on may have walked out from under it.
    canvas.addEventListener('pointerdown', e => {
      if (e.button !== 0) return
      const mini = this.hitMini(e)
      const hit = mini ? mini.parent : this.hitTest(e)   // a subagent's mini slime selects its parent
      if (hit) this.onSelect(hit)
    })
    canvas.addEventListener('mousemove', e => {
      this.hoverMini = this.hitMini(e)
      this.hover = this.hoverMini ? null : this.hitTest(e)
      canvas.style.cursor = this.hover || this.hoverMini ? 'pointer' : 'default'
    })
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement)
  }

  async load() {
    const [grass, plains, decor, fences, objects, slime, player, rockWater, cuteHouse] = await Promise.all([
      'tilesets/grass.png', 'tilesets/plains.png', 'tilesets/decor_16x16.png', 'tilesets/fences.png',
      'objects/objects.png', 'characters/slime.png', 'characters/player.png', 'objects/rock_in_water_01-sheet.png',
      'cute/House_1_Wood_Base_Blue.png',
    ].map(loadImg))
    this.img = { grass, plains, decor, fences, objects, slime, player, rockWater, cuteHouse }
    this.house = cuteHouse ? CUTE_HOUSE : DRAWN_HOUSE
    this.slimeTints = SLIME_HUES.map(h => this.tint(slime, h))
    this.resize()
    const loop = ts => {
      const dt = Math.min(0.05, (ts - (this.last || ts)) / 1000)
      this.last = ts
      this.t += dt
      this.step(dt)
      this.draw()
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  }

  tint(img, hue) {
    if (!img) return null
    const c = document.createElement('canvas')
    c.width = img.width; c.height = img.height
    const x = c.getContext('2d')
    if (hue) x.filter = `hue-rotate(${hue}deg) saturate(1.25)`
    x.drawImage(img, 0, 0)
    return c
  }

  resize() {
    const box = this.canvas.parentElement.getBoundingClientRect()
    const dpr = window.devicePixelRatio || 1
    this.dpr = dpr
    this.canvas.width = Math.max(1, Math.round(box.width * dpr))
    this.canvas.height = Math.max(1, Math.round(box.height * dpr))
    this.canvas.style.width = box.width + 'px'
    this.canvas.style.height = box.height + 'px'
    this.scale = Math.max(box.width / W, box.height / H)
    this.ox = (box.width - W * this.scale) / 2
    this.oy = (box.height - H * this.scale) / 2
    if (this.img) this.draw() // resizing clears the canvas; repaint now rather than next frame
  }

  // ---------- data ----------

  setState({ houses, agents, now }) {
    this.clockSkew = now ? now - Date.now() : 0
    const names = houses.map(h => h.name).join('|')
    if (names !== this.houseKey) {
      this.houseKey = names
      this.houses = houses
      this.layout()
      this.staticLayer = null
    }
    this.agents = agents
    for (const a of agents) {
      if (!this.sims.has(a.pane)) {
        const h = this.houseOf(a)
        const hue = hashStr(a.pane) % SLIME_HUES.length
        this.sims.set(a.pane, { x: h.cx, y: h.doorY + 12, path: [], wait: 0, flip: false, dir: 'down', moving: false, hue, phase: Math.random() * 10 })
      }
    }
    for (const k of [...this.sims.keys()]) if (!agents.some(a => a.pane === k)) this.sims.delete(k)

    // a mini slime per running subagent, keyed by parent + subagent id
    const want = new Set()
    for (const a of agents) (a.subagents || []).forEach((sub, i) => {
      const key = a.pane + '|' + sub.id, p = this.sims.get(a.pane)
      want.add(key)
      let m = this.minis.get(key)
      if (!m) { m = { x: p.x, y: p.y, parent: a.pane, phase: Math.random() * 10, dir: 'down', flip: false, moving: false }; this.minis.set(key, m) }
      m.idx = i; m.sub = sub
    })
    for (const k of [...this.minis.keys()]) if (!want.has(k)) this.minis.delete(k)
  }

  setSelected(pane) { this.selected = pane }

  houseOf(a) {
    return this.houseGeo.find(h => h.name === a.house) || this.houseGeo[this.houseGeo.length - 1]
  }

  // ---------- layout ----------

  layout() {
    const n = Math.max(1, this.houses.length)
    const lo = n === 2 ? 9 : 6, hi = n === 2 ? 22 : 25
    this.houseGeo = this.houses.map((h, i) => {
      const tx = n === 1 ? 16 : Math.round(lo + (hi - lo) * i / (n - 1))
      const cx = tx * T
      return {
        ...h, tx, cx, doorY: 6 * T,
        pen: { x0: (tx - 3) * T, y0: 14 * T + 6, x1: (tx + 3) * T, y1: 18 * T + 6 },
      }
    })
    const dirt = Array.from({ length: COLS }, () => new Array(ROWS).fill(false))
    const rect = (x0, y0, x1, y1) => { for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) if (x >= 0 && y >= 0 && x < COLS && y < ROWS) dirt[x][y] = true }
    rect(4, 6, 27, 7)     // top road along the houses
    rect(12, 8, 19, 12)   // big central plaza
    rect(4, 13, 27, 14)   // bottom road
    for (const h of this.houseGeo) rect(h.tx - 3, 15, h.tx + 2, 17) // pen floors
    rect(22, 9, 26, 9); rect(21, 10, 26, 10); rect(21, 11, 25, 11) // farm plot, lobed
    this.farmCells = []
    for (let x = 21; x <= 28; x++) for (let y = 9; y <= 11; y++) if (dirt[x][y]) this.farmCells.push([x, y])
    this.dirt = dirt
    this.pond = { cx: 7.7 * T, cy: 10.2 * T, rx: 3.35 * T, ry: 1.95 * T }
    this.garden = { x0: 21 * T, y0: 9 * T, x1: 28 * T, y1: 12 * T }
    this.me = { x: 15.75 * T, y: 9.6 * T }
    this.buildNav()
  }

  // ---------- navigation ----------

  // Walkable = dirt (roads, plaza, pen floors), minus the farm plot and anything
  // standing on it: pen fences (gate left open), and the bench where Me sits.
  buildNav() {
    const pad = 3 // slime half-width beyond the 8px cell
    const blocks = []
    const block = (x0, y0, x1, y1) => blocks.push([x0 - pad, y0 - pad, x1 + pad, y1 + pad])
    block(this.me.x - 17, this.me.y - 12, this.me.x + 17, this.me.y + 25)  // Me + table
    for (const h of this.houseGeo) {
      const { x0, y0 } = h.pen, x1 = x0 + 6 * T, yb = y0 + 3 * T
      block(x0, y0, x0 + 2 * T, y0 + T)            // top fence, left of the gate
      block(x0 + 4 * T, y0, x1, y0 + T)            // top fence, right of the gate
      block(x0, y0, x0 + T, yb + T)                // left side
      block(x0 + 5 * T, y0, x1, yb + T)            // right side
      block(x0, yb, x1, yb + T)                    // bottom
    }
    const farm = new Set(this.farmCells.map(([x, y]) => x + ',' + y))
    // ground: cells whose centre is on road dirt (not the farm)
    const ground = (cx, cy) => {
      if (cx < 0 || cy < 0 || cx >= NAV_W || cy >= NAV_H) return false
      const tx = Math.floor((cx * NAV + NAV / 2) / T), ty = Math.floor((cy * NAV + NAV / 2) / T)
      return this.dirt[tx][ty] && !farm.has(tx + ',' + ty)
    }
    this.nav = new Uint8Array(NAV_W * NAV_H)
    for (let cy = 0; cy < NAV_H; cy++) for (let cx = 0; cx < NAV_W; cx++) {
      const x = cx * NAV + NAV / 2, y = cy * NAV + NAV / 2
      // Edge road tiles are drawn with a grass rim, and a slime is 16px wide, so keep
      // one cell back from any grass: slimes stay in the middle of the road. (Fences
      // aren't grass, so pen gates stay open.)
      let inner = ground(cx, cy)
      for (let dy = -1; dy <= 1 && inner; dy++) for (let dx = -1; dx <= 1 && inner; dx++) inner = ground(cx + dx, cy + dy)
      const ok = inner && !blocks.some(([a, b, c, d]) => x >= a && x < c && y >= b && y < d)
      this.nav[cy * NAV_W + cx] = ok ? 1 : 0
    }
  }

  open(cx, cy) { return cx >= 0 && cy >= 0 && cx < NAV_W && cy < NAV_H && this.nav[cy * NAV_W + cx] === 1 }
  cellOf(x, y) { return [Math.floor(x / NAV), Math.floor(y / NAV)] }
  walkable(x, y) { return this.open(...this.cellOf(x, y)) }

  nearestOpen(cx, cy) {
    if (this.open(cx, cy)) return [cx, cy]
    for (let r = 1; r < Math.max(NAV_W, NAV_H); r++)
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
        if ((Math.abs(dx) === r || Math.abs(dy) === r) && this.open(cx + dx, cy + dy)) return [cx + dx, cy + dy]
    return [cx, cy]
  }

  // Clear straight line between two points? Sampled every 1px with a 1px margin on
  // every side, so a pulled-straight leg can't clip the corner of a blocked cell.
  clearLine(ax, ay, bx, by) {
    const n = Math.ceil(Math.hypot(bx - ax, by - ay))
    const ok = (x, y) => this.walkable(x - 1, y - 1) && this.walkable(x + 1, y - 1) && this.walkable(x - 1, y + 1) && this.walkable(x + 1, y + 1)
    if (!n) return ok(ax, ay)
    for (let i = 0; i <= n; i++) if (!ok(ax + (bx - ax) * i / n, ay + (by - ay) * i / n)) return false
    return true
  }

  // A* over the nav grid, then string-pulled into as few straight legs as possible.
  route(from, to) {
    const [sx, sy] = this.nearestOpen(...this.cellOf(from.x, from.y))
    const [gx, gy] = this.nearestOpen(...this.cellOf(to.x, to.y))
    const goal = this.walkable(to.x, to.y) ? { x: to.x, y: to.y } : { x: gx * NAV + NAV / 2, y: gy * NAV + NAV / 2 }
    const key = (x, y) => y * NAV_W + x
    const g = new Map([[key(sx, sy), 0]]), came = new Map()
    const hh = (x, y) => Math.hypot(x - gx, y - gy)
    const heap = new Heap(); heap.push({ x: sx, y: sy, f: hh(sx, sy) })
    const done = new Set()
    let found = sx === gx && sy === gy
    while (heap.size && !found) {
      const n = heap.pop(), nk = key(n.x, n.y)
      if (done.has(nk)) continue
      done.add(nk)
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue
        const x = n.x + dx, y = n.y + dy
        if (!this.open(x, y)) continue
        if (dx && dy && (!this.open(n.x + dx, n.y) || !this.open(n.x, n.y + dy))) continue // no corner cutting
        const k = key(x, y), cost = g.get(nk) + (dx && dy ? Math.SQRT2 : 1)
        if (cost >= (g.get(k) ?? Infinity)) continue
        g.set(k, cost); came.set(k, nk)
        if (x === gx && y === gy) { found = true; break }
        heap.push({ x, y, f: cost + hh(x, y) })
      }
    }
    if (!found) return [goal] // unreachable: fall back to walking straight
    const cells = []
    for (let k = key(gx, gy); k !== undefined; k = came.get(k)) cells.push({ x: (k % NAV_W) * NAV + NAV / 2, y: Math.floor(k / NAV_W) * NAV + NAV / 2 })
    cells.reverse()
    cells[cells.length - 1] = goal
    // string-pull: from each anchor jump to the furthest point still in clear sight
    const out = []
    let ax = from.x, ay = from.y, i = 0
    if (!this.walkable(ax, ay)) { out.push(cells[0]); ax = cells[0].x; ay = cells[0].y; i = 1 }
    while (i < cells.length) {
      let j = cells.length - 1
      while (j > i && !this.clearLine(ax, ay, cells[j].x, cells[j].y)) j--
      out.push(cells[j]); ax = cells[j].x; ay = cells[j].y; i = j + 1
    }
    return out
  }

  // A random open spot inside a house's pen, for slimes to wander to.
  penSpot(h) {
    const { x0, y0 } = h.pen
    for (let n = 0; n < 30; n++) {
      const x = x0 + T + 4 + Math.random() * (4 * T - 8), y = y0 + T + 4 + Math.random() * (2 * T - 8)
      if (this.walkable(x, y)) return { x, y }
    }
    return { x: h.cx, y: y0 + 30 }
  }

  // ---------- static scenery ----------

  buildStatic() {
    const c = document.createElement('canvas')
    c.width = W; c.height = H
    const g = c.getContext('2d')
    g.imageSmoothingEnabled = false
    const { grass, plains, decor, fences, objects } = this.img
    const r = rng(7)

    // grass
    g.fillStyle = '#4f9a7e'
    g.fillRect(0, 0, W, H)
    if (grass) for (let x = 0; x < W; x += T) for (let y = 0; y < H; y += T) g.drawImage(grass, x, y)

    // grass tufts
    for (let i = 0; i < 140; i++) {
      const x = Math.floor(r() * COLS), y = Math.floor(r() * ROWS)
      if (this.dirt[x][y] || this.inPond(x * T + 8, y * T + 8, 1.4)) continue
      if (decor) g.drawImage(decor, Math.floor(r() * 4) * T, 0, T, T, x * T, y * T, T, T)
    }

    // dirt with grass edges (9-slice from plains.png)
    const D = (x, y) => x >= 0 && y >= 0 && x < COLS && y < ROWS && this.dirt[x][y]
    for (let x = 0; x < COLS; x++) for (let y = 0; y < ROWS; y++) {
      if (!this.dirt[x][y]) continue
      let cx = !D(x - 1, y) ? 1 : !D(x + 1, y) ? 3 : 2
      let cy = !D(x, y - 1) ? 0 : !D(x, y + 1) ? 2 : 1
      if (cx === 2 && cy === 1) {
        // rounded inner corners where a diagonal neighbour is grass
        if (!D(x - 1, y - 1)) { cx = 5; cy = 1 }
        else if (!D(x + 1, y - 1)) { cx = 4; cy = 1 }
        else if (!D(x - 1, y + 1)) { cx = 5; cy = 0 }
        else if (!D(x + 1, y + 1)) { cx = 4; cy = 0 }
      }
      if (plains) g.drawImage(plains, cx * T, cy * T, T, T, x * T, y * T, T, T)
      else { g.fillStyle = '#9a6c4c'; g.fillRect(x * T, y * T, T, T) }
    }

    this.textureRoad(g, r, decor)

    // teal wash over grass and road edges
    g.fillStyle = 'rgba(20,70,95,.14)'
    g.fillRect(0, 0, W, H)

    // little flowers in the grass
    const petals = ['#e9a7d8', '#ffffff', '#b9a4f2', '#f6d36b']
    for (let i = 0; i < 70; i++) {
      const x = Math.floor(r() * W), y = Math.floor(r() * H)
      const tx = Math.floor(x / T), ty = Math.floor(y / T)
      if (this.dirt[tx]?.[ty] || this.inPond(x, y, 1.3)) continue
      g.fillStyle = petals[Math.floor(r() * petals.length)]
      g.fillRect(x, y, 2, 2)
    }

    this.drawPond(g, r)
    this.drawGarden(g, r)

    // pens
    for (const h of this.houseGeo) this.drawPen(g, h, fences)

    this.drawForest(g, objects)

    // signposts (the houses themselves are drawn each frame, see drawHouses)
    for (const h of this.houseGeo) {
      if (objects) g.drawImage(objects, 0, 0, T, T, h.cx + 36, h.doorY - 14, T, T)
    }

    // props: rocks, stumps, bench, trees (nothing on the roads: slimes walk there)
    if (objects) {
      g.drawImage(objects, 0, 16, T, T, 3 * T + 8, 12 * T + 2, T, T)
      g.drawImage(objects, 0, 16, T, T, 26 * T + 4, 16 * T + 2, T, T)
      g.drawImage(objects, 160, 0, 32, T, this.me.x - 16, this.me.y + 9, 32, T) // table, right in front of Me's feet (me.y + 8)
      g.drawImage(objects, 160, 112, 32, 32, 14 * T - 4, 15 * T + 10, 32, 32)
      g.drawImage(objects, 160, 112, 32, 32, 25 * T + 10, 3 * T + 8, 32, 32)
      g.drawImage(objects, 96, 112, 32, 32, 5 * T - 2, 3 * T + 4, 32, 32)
    }

    this.staticLayer = c
  }

  // Packed-dirt texture for the roads, plaza and pen floors (not the farm plot):
  // soft mottling, grain, small stones and clods, all kept back from the grass
  // edge, plus the pack's dark blotches on tiles fully surrounded by road.
  textureRoad(g, r, decor) {
    const farm = new Set(this.farmCells.map(([x, y]) => x + ',' + y))
    const roadTile = (tx, ty) => tx >= 0 && ty >= 0 && tx < COLS && ty < ROWS && this.dirt[tx][ty] && !farm.has(tx + ',' + ty)
    const img = g.getImageData(0, 0, W, H), d = img.data
    const isDirt = i => d[i] > d[i + 1] + 18 && d[i] > 90

    // distance (in px, chessboard) from each road pixel to the nearest non-road pixel
    const dist = new Uint8Array(W * H)
    const q = []
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x
      if (roadTile(Math.floor(x / T), Math.floor(y / T)) && isDirt(p * 4)) dist[p] = 255
      else q.push(p)
    }
    for (let h = 0; h < q.length; h++) {
      const p = q[h], x = p % W, y = (p - x) / W
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
        const n = ny * W + nx
        if (dist[n] === 255) { dist[n] = Math.min(254, dist[p] + 1); q.push(n) }
      }
    }
    const deep = (x, y, k) => x >= 0 && y >= 0 && x < W && y < H && dist[y * W + x] >= k

    // 1. mottling: smooth value noise on a 10px lattice, light and dark patches
    const LW = Math.ceil(W / 10) + 2, LH = Math.ceil(H / 10) + 2
    const lat = Float32Array.from({ length: LW * LH }, () => r() * 2 - 1)
    const sm = t => t * t * (3 - 2 * t)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const dd = dist[y * W + x]
      if (!dd) continue
      const gx = x / 10, gy = y / 10, ix = Math.floor(gx), iy = Math.floor(gy), fx = sm(gx - ix), fy = sm(gy - iy)
      const v00 = lat[iy * LW + ix], v10 = lat[iy * LW + ix + 1], v01 = lat[(iy + 1) * LW + ix], v11 = lat[(iy + 1) * LW + ix + 1]
      const v = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy
      const amt = v * 16 * Math.min(1, dd / 4)                    // fade out toward the edge
      const i = (y * W + x) * 4
      d[i] = Math.max(0, Math.min(255, d[i] + amt)); d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + amt * 0.85)); d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + amt * 0.7))
    }
    g.putImageData(img, 0, 0)

    // 2. grain: single dark and light pixels
    for (let i = 0; i < 3400; i++) {
      const x = Math.floor(r() * W), y = Math.floor(r() * H), k = r()
      if (!deep(x, y, 2)) continue
      g.fillStyle = k < 0.5 ? 'rgba(70,40,28,.42)' : k < 0.8 ? 'rgba(255,215,170,.2)' : 'rgba(45,25,18,.3)'
      g.fillRect(x, y, 1, 1)
    }

    // 3. small stones: grey with a lit top-left and a shadow underneath
    for (let i = 0, n = 0; i < 600 && n < 90; i++) {
      const x = Math.floor(r() * W), y = Math.floor(r() * H)
      if (!deep(x, y, 6) || !deep(x + 3, y + 3, 6)) continue
      n++
      const w = r() < 0.5 ? 2 : 3, tone = r()
      g.fillStyle = 'rgba(40,22,14,.45)'; g.fillRect(x, y + 2, w + 1, 1)       // shadow
      g.fillStyle = tone < 0.5 ? '#8b8580' : '#9d968f'; g.fillRect(x, y, w, 2)
      g.fillStyle = '#cfc8c0'; g.fillRect(x, y, 1, 1)                           // highlight
    }

    // 4. clods: tiny dark lumps of earth with a light edge
    for (let i = 0, n = 0; i < 400 && n < 50; i++) {
      const x = Math.floor(r() * W), y = Math.floor(r() * H)
      if (!deep(x, y, 5) || !deep(x + 3, y + 2, 5)) continue
      n++
      g.fillStyle = 'rgba(60,32,20,.55)'; g.fillRect(x, y, 3, 2)
      g.fillStyle = 'rgba(255,210,160,.25)'; g.fillRect(x, y, 2, 1)
    }

    // 5. the pack's dark blotches, only on tiles with road on all eight sides
    if (decor) for (let i = 0, n = 0; i < 400 && n < 16; i++) {
      const tx = Math.floor(r() * COLS), ty = Math.floor(r() * ROWS)
      let inner = roadTile(tx, ty)
      for (let dy = -1; dy <= 1 && inner; dy++) for (let dx = -1; dx <= 1 && inner; dx++) inner = roadTile(tx + dx, ty + dy)
      if (!inner) continue
      n++
      g.drawImage(decor, Math.floor(r() * 4) * T, 64, T, T, tx * T, ty * T, T, T)
    }
  }

  inPond(x, y, grow = 1) {
    // an irregular pond: the union of three overlapping ellipses
    const p = this.pond
    const blobs = this.pondBlobs ||= [
      [p.cx, p.cy, p.rx, p.ry],
      [p.cx - 0.42 * p.rx, p.cy - 0.28 * p.ry, 0.62 * p.rx, 0.72 * p.ry],
      [p.cx + 0.38 * p.rx, p.cy + 0.22 * p.ry, 0.66 * p.rx, 0.78 * p.ry],
    ]
    return blobs.some(([bx, by, rx, ry]) => ((x - bx) / (rx * grow)) ** 2 + ((y - by) / (ry * grow)) ** 2 <= 1)
  }

  drawPond(g, r) {
    const p = this.pond
    const x0 = Math.floor(p.cx - p.rx * 1.3), x1 = Math.ceil(p.cx + p.rx * 1.3)
    const y0 = Math.floor(p.cy - p.ry * 1.4), y1 = Math.ceil(p.cy + p.ry * 1.4)
    const q = v => v - (((v % 2) + 2) % 2)
    const wet = (x, y) => this.inPond(q(x), q(y))
    const near = (x, y, d) => wet(x - d, y) || wet(x + d, y) || wet(x, y - d) || wet(x, y + d) || wet(x - d, y - d) || wet(x + d, y + d) || wet(x - d, y + d) || wet(x + d, y - d)
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        let col = null
        if (wet(x, y)) {
          if (!wet(x, y - 2) || !wet(x - 2, y)) col = '#1b4b8a'                        // the bank's dark lip
          else if (!wet(x, y - 8) || !wet(x - 5, y)) col = '#2c66b6'                   // shadow cast by the raised grass
          else if (!wet(x, y + 3) || !wet(x + 3, y)) col = '#86c9f4'                   // bright shallows
          else if (!wet(x, y + 7) || !wet(x + 7, y)) col = '#57a2e8'
          else col = '#3b84d6'
        } else if (near(x, y, 2)) col = '#183a29'                                       // dark outline of the bank
        else if (near(x, y, 4) && wet(x, y + 4)) col = '#2a5f44'                        // the bank's front face above the water
        if (col) { g.fillStyle = col; g.fillRect(x, y, 1, 1) }
      }
    }
    // grass blades hanging over the top and left edges
    for (let i = 0; i < 160; i++) {
      const x = x0 + Math.floor(r() * (x1 - x0)), y = y0 + Math.floor(r() * (y1 - y0))
      if (wet(x, y) && (!wet(x, y - 3) || !wet(x - 3, y))) {
        g.fillStyle = r() < 0.5 ? '#3f8a5c' : '#5aa776'
        g.fillRect(x, y, 1, 1 + Math.floor(r() * 2))
      }
    }
    // a few stones along the bank
    for (let i = 0; i < 90; i++) {
      const x = x0 + Math.floor(r() * (x1 - x0)), y = y0 + Math.floor(r() * (y1 - y0))
      if (!wet(x, y) && near(x, y, 4) && !near(x, y, 2) && r() < 0.25) {
        g.fillStyle = '#5d6a6a'; g.fillRect(x, y, 3, 2)
        g.fillStyle = '#9aa6a3'; g.fillRect(x, y, 2, 1)
      }
    }
    this.ripples = []
    for (let i = 0; i < 60 && this.ripples.length < 12; i++) {
      const x = Math.round(p.cx + (r() * 2 - 1) * p.rx), y = Math.round(p.cy + (r() * 2 - 1) * p.ry)
      if (this.inPond(x - 4, y - 6, 0.8) && this.inPond(x + 8, y, 0.8)) this.ripples.push({ x, y, w: 4 + Math.floor(r() * 5), ph: r() * 6.28 })
    }
    const pads = [[-0.6, -0.2, 1], [0.42, -0.4, 0], [0.62, 0.38, 1], [-0.1, 0.5, 0], [-0.25, -0.45, 0], [-0.78, 0.38, 0]]
    for (const [fx, fy, flower] of pads) {
      const x = Math.round(p.cx + fx * p.rx), y = Math.round(p.cy + fy * p.ry)
      if (!this.inPond(x, y, 0.88)) continue
      g.fillStyle = 'rgba(15,45,90,.35)'; g.fillRect(x - 3, y + 4, 8, 2)                // pad shadow on the water
      this.lilyPad(g, x, y)
      if (flower) {
        g.fillStyle = '#b8407e'; g.fillRect(x - 2, y - 3, 5, 3); g.fillRect(x - 1, y - 4, 3, 5)
        g.fillStyle = '#f7b8d8'; g.fillRect(x - 1, y - 3, 3, 2)
        g.fillStyle = '#ffe36b'; g.fillRect(x, y - 3, 1, 1)
      }
    }
    { // frog on the pad
      const fx = Math.round(p.cx - 0.1 * p.rx), fy = Math.round(p.cy + 0.5 * p.ry) - 2
      g.fillStyle = '#163d18'; g.fillRect(fx - 3, fy - 2, 7, 5)
      g.fillStyle = '#6fc04a'; g.fillRect(fx - 2, fy - 1, 5, 3)
      g.fillStyle = '#b6ec7c'; g.fillRect(fx - 1, fy, 3, 1)
      g.fillStyle = '#163d18'; g.fillRect(fx - 3, fy - 3, 2, 2); g.fillRect(fx + 2, fy - 3, 2, 2)
      g.fillStyle = '#fff'; g.fillRect(fx - 3, fy - 3, 1, 1); g.fillRect(fx + 3, fy - 3, 1, 1)
    }
    for (const [fx, h] of [[0.28, 11], [0.35, 14], [0.42, 10], [0.5, 13]]) { // cattails
      const x = Math.round(p.cx + fx * p.rx)
      let y = Math.round(p.cy - p.ry * 1.1)
      while (!this.inPond(x, y + 1) && y < p.cy) y++
      g.fillStyle = '#1f4f2a'; g.fillRect(x, y - h, 1, h + 3)
      g.fillStyle = '#3f8a46'; g.fillRect(x - 2, y - 4, 1, 6); g.fillRect(x + 2, y - 5, 1, 7)
      g.fillStyle = '#5a3018'; g.fillRect(x - 1, y - h - 4, 3, 5)
      g.fillStyle = '#8a5530'; g.fillRect(x - 1, y - h - 4, 1, 4)
    }
    { // floating log with a shadow
      const lx = Math.round(p.cx + 0.2 * p.rx), ly = Math.round(p.cy + 0.15 * p.ry)
      g.fillStyle = 'rgba(15,45,90,.4)'; g.fillRect(lx - 11, ly + 4, 24, 2)
      g.fillStyle = '#3a2215'; g.fillRect(lx - 12, ly - 3, 24, 7)
      g.fillStyle = '#9a5a35'; g.fillRect(lx - 11, ly - 2, 22, 5)
      g.fillStyle = '#c4824f'; g.fillRect(lx - 11, ly - 2, 22, 1)
      g.fillStyle = '#6f3d22'; g.fillRect(lx - 11, ly + 2, 22, 1)
      g.fillStyle = '#e0ad7c'; g.fillRect(lx + 8, ly - 2, 3, 5); g.fillStyle = '#9a5a35'; g.fillRect(lx + 9, ly - 1, 1, 3)
    }
    const o = this.img.objects
    if (o) {
      g.drawImage(o, 0, 16, T, T, Math.round(p.cx + p.rx) - 10, Math.round(p.cy + 0.35 * p.ry) - 6, T, T)
    }
  }

  lilyPad(g, x, y) {
    g.fillStyle = '#244f1d'; g.fillRect(x - 4, y - 2, 9, 6); g.fillRect(x - 3, y - 3, 7, 8)
    g.fillStyle = '#5fae43'; g.fillRect(x - 3, y - 2, 7, 5); g.fillRect(x - 2, y - 2, 5, 6)
    g.fillStyle = '#8fd86a'; g.fillRect(x - 2, y - 2, 3, 2)
    g.fillStyle = '#3d93e6'; g.fillRect(x + 1, y - 3, 1, 3); g.fillRect(x + 2, y - 3, 1, 2)
  }

  drawGarden(g, r) {
    // warm the plot's soil a little so it reads as tilled earth
    {
      // lighten only the soil pixels (not the grass edges), so the plot reads as fresh tilled earth
      const xs = this.farmCells.map(c => c[0]), ys = this.farmCells.map(c => c[1])
      const bx = Math.min(...xs) * T, by = Math.min(...ys) * T
      const bw = (Math.max(...xs) + 1) * T - bx, bh = (Math.max(...ys) + 1) * T - by
      const img = g.getImageData(bx, by, bw, bh), d = img.data
      for (let i = 0; i < d.length; i += 4) {
        const px = bx + (i / 4) % bw, py = by + Math.floor(i / 4 / bw)
        if (!this.dirt[Math.floor(px / T)][Math.floor(py / T)]) continue
        if (d[i] > d[i + 1] + 14) { d[i] = Math.min(255, d[i] * 1.16 + 10); d[i + 1] = Math.min(255, d[i + 1] * 1.12 + 6); d[i + 2] = Math.min(255, d[i + 2] * 1.05) }
      }
      g.putImageData(img, bx, by)
    }
    // plants: pumpkin bushes, plain bushes and sprouts, loosely scattered
    const spots = [[23.0, 9.6, 'pumpkin'], [24.2, 9.4, 'bush'], [25.3, 9.7, 'pumpkin'],
      [21.6, 10.5, 'sprout'], [23.2, 10.6, 'pumpkin'], [24.9, 10.45, 'sprout'], [26.3, 10.5, 'bush'],
      [22.1, 11.55, 'bush'], [24.0, 11.5, 'pumpkin'], [25.4, 11.45, 'sprout']]
    for (const [tx, ty, kind] of spots) this.crop(g, kind, Math.round(tx * T + (r() * 4 - 2)), Math.round(ty * T + (r() * 2 - 1)), r)

    // stump-post fences (from the pack): top right, left side, bottom left
    const f = this.img.fences
    if (f) {
      const row = (y, xs) => xs.forEach((x, i) => g.drawImage(f, (i === 0 ? 1 : i === xs.length - 1 ? 3 : 2) * T, 3 * T, T, T, x, y, T, T))
      row(9 * T - 17, [22 * T + 6, 23 * T + 6, 24 * T + 6])
      row(12 * T + 2, [22 * T + 4, 23 * T + 4, 24 * T + 4])
      g.drawImage(f, 0, 0, T, T, 20 * T + 1, 10 * T, T, T)
      g.drawImage(f, 0, 2 * T, T, T, 20 * T + 1, 11 * T, T, T)
    }
    // big flowering bushes on the corners
    const o = this.img.objects
    if (o) {
      for (const [bx, by] of [[20 * T + 2, 8 * T + 1], [26 * T + 1, 8 * T + 1], [25 * T + 14, 11 * T]]) {
        g.drawImage(o, 96, 112, 32, 32, bx, by, 32, 32)
        for (let n = 0; n < 4; n++) {
          const fx = bx + 7 + Math.floor(r() * 18), fy = by + 6 + Math.floor(r() * 12)
          g.fillStyle = '#7a3a6a'; g.fillRect(fx, fy + 1, 2, 1)
          g.fillStyle = n % 2 ? '#f2b6e2' : '#ffffff'; g.fillRect(fx, fy, 2, 1)
        }
      }
    }

    // small flowers around the plot
    const flower = (fx, fy, c, dark) => {
      g.fillStyle = '#2d6a3a'; g.fillRect(fx + 1, fy + 2, 1, 4)
      g.fillStyle = dark; g.fillRect(fx - 1, fy - 1, 5, 4); g.fillRect(fx, fy - 2, 3, 6)
      g.fillStyle = c; g.fillRect(fx, fy - 1, 3, 3)
      g.fillStyle = '#fff3a0'; g.fillRect(fx + 1, fy, 1, 1)
    }
    flower(20 * T + 6, 12 * T + 4, '#b07fe6', '#5d3a8a')
    flower(21 * T + 2, 12 * T + 9, '#ff6b6b', '#8a2a2a')
    flower(27 * T + 6, 10 * T + 8, '#b07fe6', '#5d3a8a')
    flower(25 * T + 6, 12 * T + 6, '#f2b6e2', '#8a3a6a')
    flower(25 * T + 8, 8 * T + 6, '#f2b6e2', '#8a3a6a')
  }

  crop(g, kind, x, y, r) {
    const px = (c, ax, ay, w = 1, hh = 1) => { g.fillStyle = c; g.fillRect(x + ax, y + ay, w, hh) }
    if (kind === 'sprout') {
      px('rgba(70,35,20,.3)', -3, 2, 7, 1)
      px('#3a7a32', 0, -2, 1, 4)
      px('#2b5e2a', -4, -4, 4, 3); px('#2b5e2a', 1, -5, 4, 3)
      px('#7ccf5a', -3, -4, 3, 2); px('#9be36a', 2, -5, 3, 2)
      px('#c6f59a', -3, -4, 1, 1); px('#c6f59a', 2, -5, 1, 1)
      return
    }
    // round leafy bush: soft outline, body, shaded underside, bright top-left
    px('rgba(70,35,20,.32)', -6, 4, 13, 2)
    px('#2b5e2a', -6, -4, 13, 8); px('#2b5e2a', -5, -6, 11, 11); px('#2b5e2a', -3, -7, 7, 13)
    px('#4fa548', -5, -4, 11, 7); px('#4fa548', -4, -5, 9, 9); px('#4fa548', -2, -6, 5, 11)
    px('#3a8a3c', -4, 2, 9, 2); px('#3a8a3c', 3, -3, 2, 5)
    px('#79c95c', -4, -4, 5, 3); px('#79c95c', -2, -5, 4, 2)
    px('#b4ec8c', -3, -4, 2, 1)
    px('#2b5e2a', -1, -2, 1, 2); px('#2b5e2a', 1, 0, 2, 1)       // leaf veins
    if (kind === 'pumpkin') {
      px('#6b2f0a', 0, 0, 8, 6); px('#6b2f0a', 1, -1, 6, 8)
      px('#ee8e2e', 1, 0, 6, 5); px('#ee8e2e', 2, -1, 4, 7)
      px('#c4651a', 3, 0, 1, 5); px('#c4651a', 5, 0, 1, 4)
      px('#ffc277', 1, 0, 1, 2); px('#ffdcae', 2, -1, 1, 1)
      px('#4a2c12', 3, -2, 2, 2); px('#79c95c', 5, -2, 2, 1)
    }
  }

  drawPen(g, h, f) {
    if (!f) return
    const { x0, y0 } = h.pen
    const piece = (cx, cy, x, y) => g.drawImage(f, cx * T, cy * T, T, T, x, y, T, T)
    for (let i = 0; i < 6; i++) {
      const x = x0 + i * T
      // top row with a two-post gate gap in the middle
      if (i === 0) piece(1, 0, x, y0)
      else if (i === 5) piece(3, 0, x, y0)
      else if (i === 1) piece(3, 3, x, y0)
      else if (i === 4) piece(1, 3, x, y0)
      // bottom row
      const yb = y0 + 3 * T
      if (i === 0) piece(1, 2, x, yb)
      else if (i === 5) piece(3, 2, x, yb)
      else piece(2, 3, x, yb)
    }
    for (let j = 1; j < 3; j++) {
      piece(0, 1, x0, y0 + j * T)
      piece(0, 1, x0 + 5 * T, y0 + j * T)
    }
  }

  drawForest(g, objects) {
    const r = rng(42)
    const clearTop = 2 * T + 6, clearBottom = 18 * T + 10, clearLeft = 3 * T - 6, clearRight = 29 * T + 6
    g.fillStyle = '#21452f'
    g.fillRect(0, 0, W, clearTop - 10); g.fillRect(0, clearBottom + 8, W, H)
    g.fillRect(0, 0, clearLeft - 10, H); g.fillRect(clearRight + 8, 0, W, H)
    if (!objects) return
    const trees = []
    for (let y = -44; y < H + 10; y += 15) {
      for (let x = -34; x < W + 20; x += 24) {
        const tx = x + (r() * 12 - 6) + ((Math.round(y / 15) % 2) * 12), ty = y + (r() * 6 - 3)
        const foot = ty + 54, mid = tx + 24
        const border = foot < clearTop || ty > clearBottom - 6 || mid < clearLeft || mid > clearRight
        if (border) trees.push([tx, ty])
      }
    }
    trees.sort((a, b) => a[1] - b[1])
    for (const [x, y] of trees) g.drawImage(objects, 0, 80, 48, 64, Math.round(x), Math.round(y), 48, 64)
  }

  // Where a house's sprite starts (top-left y), and where its parts land on the map
  houseTop(h) { return h.doorY - this.house.ay * this.house.scale }
  houseAt(h, lx, ly) { const s = this.house; return [h.cx + (lx - s.ax) * s.scale, h.doorY + (ly - s.ay) * s.scale] }

  drawHouses(g) {
    if (!this.img) return
    const s = this.house
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high'
    for (const h of this.houseGeo) {
      const [x, y] = this.houseAt(h, 0, 0)
      g.drawImage(this.houseHi(h.roof || '#c96a3a'), x, y, s.w * s.scale, s.h * s.scale)
    }
    g.imageSmoothingEnabled = false
  }

  // The house sprite blown up HOUSE_HI times with hard pixel edges, as the
  // source for drawing it smaller than the map grid.
  houseHi(roof) {
    this.houseHiCache ||= new Map()
    if (this.houseHiCache.has(roof)) return this.houseHiCache.get(roof)
    const src = this.img.cuteHouse ? this.cuteHouseRoofed(roof) : this.houseSprite(roof)
    const c = document.createElement('canvas')
    c.width = src.width * HOUSE_HI; c.height = src.height * HOUSE_HI
    const g = c.getContext('2d')
    g.imageSmoothingEnabled = false
    g.drawImage(src, 0, 0, c.width, c.height)
    this.houseHiCache.set(roof, c)
    return c
  }

  // The Cute Fantasy house with its teal roof shingles recoloured to `roof`,
  // keeping their light and shade. The bright blue window glass has no red at
  // all, which is how it's told apart from the (dark, slightly red) roof.
  cuteHouseRoofed(roof) {
    const im = this.img.cuteHouse
    const c = document.createElement('canvas')
    c.width = im.width; c.height = im.height
    const g = c.getContext('2d')
    g.drawImage(im, 0, 0)
    const n = parseInt(roof.slice(1), 16), rr = n >> 16, rg = (n >> 8) & 255, rb = n & 255
    const img = g.getImageData(0, 0, c.width, c.height), d = img.data
    const lum = (r, gg, b) => 0.3 * r + 0.59 * gg + 0.11 * b
    const top = lum(0x2b, 0x6e, 0x5d) // the roof's brightest shade
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], gg = d[i + 1], b = d[i + 2]
      if (!d[i + 3] || r === 0 || b <= r + 10 || gg <= r + 10 || Math.max(r, gg, b) >= 0x80) continue
      const k = Math.min(1.08, lum(r, gg, b) / top) * 0.95
      d[i] = Math.min(255, rr * k); d[i + 1] = Math.min(255, rg * k); d[i + 2] = Math.min(255, rb * k)
    }
    g.putImageData(img, 0, 0)
    return c
  }

  houseSprite(roof) {
    this.houseCache ||= new Map()
    if (this.houseCache.has(roof)) return this.houseCache.get(roof)
    const c = document.createElement('canvas')
    c.width = DRAWN_HOUSE.w; c.height = DRAWN_HOUSE.h
    const g = c.getContext('2d')
    const px = (col, x, y, w = 1, h = 1) => { g.fillStyle = col; g.fillRect(x, y, w, h) }
    // Proportions measured from the reference cottage: a tall roof (~65% of the
    // height) shaped like a pentagon, with the front gable in its lower part.
    const R = roof, Rd = shade(roof, -0.34), Rdd = shade(roof, -0.62), Rl = shade(roof, 0.2)
    const R2 = shade(roof, -0.1), R2d = shade(roof, -0.42), R2l = shade(roof, 0.08)
    const tr = '#8a4a2c', trD = '#4f2816', trL = '#b8703f'                 // timber
    const pl = '#eaab80', plS = '#cf8f63', plL = '#f5c49c', base = '#b97650' // peach plaster
    const glass = '#1f6fd0', glassL = '#62bdf2'
    const stone = '#8d9096', stoneD = '#55585f', stoneL = '#bcc0c5'

    // ground shadow
    px('rgba(0,0,0,.25)', 3, 95, 68, 4); px('rgba(0,0,0,.12)', 1, 97, 72, 3)

    // --- roof ---
    const top = 2, shoulder = 27, eave = 69, flat = 3
    const outer = y => y >= shoulder ? 30 : Math.round(flat + (y - top) / (shoulder - top) * (30 - flat))
    const gApex = 39, gHalf = y => (y - gApex) / (eave - gApex) * 28    // front gable half-width
    for (let y = top; y <= eave; y++) {
      const ho = outer(y)
      px(Rdd, 36 - ho - 1, y, ho * 2 + 2, 1)                             // silhouette outline
      for (let x = 36 - ho; x < 36 + ho; x++) {
        if (y >= gApex && Math.abs(x + 0.5 - 36) <= gHalf(y) + 3) continue // gable + bargeboards drawn below
        const right = x >= 36
        // staggered 5x4 tiles, each marked with a small light chevron (^) over
        // a dark course line, like the reference's tile pattern
        const row = Math.floor((y - top) / 4), ry = (y - top) % 4
        const tx = ((x + (row % 2) * 3) % 5 + 5) % 5
        let col = right ? R2 : R
        if (ry === 3) col = right ? R2d : Rd
        else if ((ry === 0 && tx === 2) || (ry === 1 && (tx === 1 || tx === 3))) col = right ? R2l : Rl
        else if (ry === 2 && (tx === 0 || tx === 4)) col = right ? R2d : Rd
        if (y === eave) col = Rdd
        px(col, x, y)
      }
    }
    px(Rdd, 36 - flat - 1, top - 1, flat * 2 + 2, 1)                      // top edge
    // ridge cap from the top down to the gable apex
    px(trD, 34, top, 5, gApex - top + 1)
    px(tr, 35, top, 3, gApex - top); px(trL, 35, top, 1, gApex - top - 1)

    // --- chimney: narrow stone stack just right of the ridge ---
    px(stoneD, 46, 18, 9, 20)
    px(stone, 47, 19, 7, 18)
    for (let y = 21; y < 37; y += 3) px(stoneD, 47, y, 7, 1)
    for (let y = 19; y < 34; y += 6) { px(stoneD, 50, y, 1, 2); px(stoneD, 52, y + 3, 1, 2) }
    px(stoneL, 47, 19, 2, 17)
    px(stoneD, 45, 15, 11, 4); px(stone, 46, 16, 9, 2); px(stoneL, 46, 16, 9, 1)

    // --- front gable: plaster triangle framed by thick bargeboards ---
    for (let y = gApex; y <= eave; y++) {
      const hg = gHalf(y)
      for (let x = Math.floor(36 - hg - 4); x <= Math.ceil(36 + hg + 3); x++) {
        const d = Math.abs(x + 0.5 - 36) - hg                             // distance outside the gable edge
        if (d < 0) px(pl, x, y)
        else if (d < 1) px(trL, x, y)
        else if (d < 2.5) px(tr, x, y)
        else if (d < 3.5) px(trD, x, y)
      }
    }
    px(plS, 9, eave - 1, 54, 1)
    // gable window: brown frame, four blue panes
    px(trD, 29, 50, 15, 15); px(tr, 30, 51, 13, 13); px(trL, 30, 51, 13, 1)
    px(glass, 32, 53, 4, 4); px(glass, 37, 53, 4, 4); px(glass, 32, 58, 4, 4); px(glass, 37, 58, 4, 4)
    px(glassL, 32, 53, 2, 1); px(glassL, 37, 53, 2, 1); px(glassL, 32, 58, 1, 2); px(glassL, 37, 58, 1, 2)
    px(trD, 28, 65, 17, 2); px(tr, 29, 65, 15, 1)                         // sill

    // beam between the gable and the ground floor
    px(trD, 4, 69, 64, 4); px(tr, 5, 70, 62, 2); px(trL, 5, 70, 62, 1)

    // --- ground floor ---
    px(trD, 7, 73, 58, 23)
    px(pl, 8, 73, 56, 23)
    px(plS, 8, 73, 56, 2)                                                 // shadow under the beam
    px(tr, 8, 73, 2, 23); px(tr, 62, 73, 2, 23)                           // corner posts
    px(base, 10, 91, 52, 5); px(shade(base, -0.25), 10, 91, 52, 1)        // skirting

    // arched door with a light timber surround
    px(trD, 20, 77, 16, 19); px(trD, 21, 75, 14, 2); px(trD, 23, 74, 10, 1)
    px(trL, 21, 78, 14, 18); px(trL, 22, 76, 12, 2); px(trL, 24, 75, 8, 1)
    px(trD, 23, 78, 10, 18); px(trD, 24, 77, 8, 1)
    px('#9a5c34', 24, 79, 8, 17); px('#9a5c34', 25, 78, 6, 1)
    px('#7a4426', 27, 78, 1, 18); px('#7a4426', 30, 79, 1, 17)
    px('#b8774a', 24, 79, 1, 16)
    px('#c9ccd1', 31, 87, 1, 1)

    // small window
    px(trD, 45, 78, 12, 12); px(tr, 46, 79, 10, 10)
    px(glass, 47, 80, 3, 3); px(glass, 51, 80, 3, 3); px(glass, 47, 84, 3, 4); px(glass, 51, 84, 3, 4)
    px(glassL, 47, 80, 1, 1); px(glassL, 51, 80, 1, 1)

    // planter of greenery in front of the right wall
    px(trD, 38, 91, 25, 7); px('#8a5530', 39, 92, 23, 5); px('#a86a3e', 39, 92, 23, 1)
    for (const x of [45, 52, 58]) px('#6a3d20', x, 93, 1, 4)
    for (let i = 0; i < 6; i++) {
      const lx = 38 + i * 4
      px('#24542a', lx, 87, 5, 5); px('#3e8f3e', lx + 1, 86, 3, 5); px('#6fc05a', lx + 1, 86, 2, 2)
    }

    // pink flowers in a pot (left) and a barrel (right)
    px(trD, 3, 91, 13, 8); px('#9a5130', 4, 92, 11, 6); px('#c06a3c', 4, 92, 11, 1)
    px('#2f6b36', 3, 85, 13, 7)
    for (const [fx, fy] of [[3, 83], [7, 80], [11, 83], [5, 86], [9, 85], [13, 86], [8, 83]]) {
      px('#a03a8a', fx, fy, 3, 3); px('#e070c8', fx, fy, 2, 2); px('#fbd0f0', fx, fy, 1, 1)
    }
    px(trD, 63, 78, 9, 13); px('#8a5530', 64, 79, 7, 11); px('#a86a3e', 64, 79, 2, 11)
    px('#4a4d52', 64, 81, 7, 1); px('#4a4d52', 64, 87, 7, 1); px('#2a1a10', 64, 79, 7, 1)

    this.houseCache.set(roof, c)
    return c
  }

  // ---------- simulation ----------

  targetFor(a, sim) {
    const h = this.houseOf(a)
    if (isWaiting(a)) return { zone: 'queue', ...this.queueSlot(a) }
    if (isOut(a)) return { zone: 'pen' }
    const home = this.agents.filter(x => !isOut(x) && !isWaiting(x) && x.house === a.house)
    const k = home.findIndex(x => x.pane === a.pane)
    const off = k === 0 ? 0 : (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 20
    return { zone: 'home', point: this.snap({ x: h.cx - 22 + off, y: h.doorY + 16 }) } // centre line of the top road
  }

  // Slimes that need you line up beside Me, longest-waiting closest: up to three
  // each side (alternating right, left), then a second row just above. Each spot
  // is snapped onto walkable road. `face` is which way the slime looks once there.
  queueSlot(a) {
    const q = this.agents.filter(isWaiting).sort((u, v) => (u.statusSince || 0) - (v.statusSince || 0) || (u.pane < v.pane ? -1 : 1))
    const k = Math.max(0, q.findIndex(x => x.pane === a.pane)), me = this.me
    if (k < 6) {
      const side = k % 2 ? -1 : 1, n = k >> 1
      return { point: this.snap({ x: me.x + side * (24 + n * 16), y: me.y + 2 }), face: side > 0 ? 'left' : 'right' }
    }
    const j = k - 6, side = j % 2 ? -1 : 1, n = j >> 1
    return { point: this.snap({ x: me.x + side * (8 + n * 16), y: me.y - 36 }), face: 'down' }
  }

  // The point itself if a slime can stand there, else the nearest open cell's centre
  snap(p) {
    if (this.walkable(p.x, p.y)) return p
    const [cx, cy] = this.nearestOpen(...this.cellOf(p.x, p.y))
    return { x: cx * NAV + NAV / 2, y: cy * NAV + NAV / 2 }
  }

  step(dt) {
    for (const a of this.agents) {
      const s = this.sims.get(a.pane)
      if (!s) continue
      const tgt = this.targetFor(a, s)
      const h = this.houseOf(a)
      if (s.zone !== tgt.zone || s.house !== h.name) {
        s.zone = tgt.zone; s.house = h.name
        s.path = this.route(s, tgt.point || { x: h.cx, y: h.pen.y0 + 30 })
        s.wait = 0
      } else if (!s.path.length) {
        if (tgt.zone === 'pen') {
          s.wait -= dt
          if (s.wait <= 0) {
            s.path = this.route(s, this.penSpot(h))
            s.wait = 1 + Math.random() * 3
          }
        } else if (Math.hypot(tgt.point.x - s.x, tgt.point.y - s.y) > 1) {
          s.path = this.route(s, tgt.point)
        }
      }
      s.moving = false
      if (s.path.length) {
        const p = s.path[0]
        const dx = p.x - s.x, dy = p.y - s.y, d = Math.hypot(dx, dy)
        const speed = isWaiting(a) ? 32 : 26 // hurrying over to you
        if (d < 1) { s.x = p.x; s.y = p.y; s.path.shift() }
        else {
          const k = Math.min(1, speed * dt / d)
          s.x += dx * k; s.y += dy * k; s.moving = true
          if (Math.abs(dx) > Math.abs(dy)) { s.dir = 'side'; s.flip = dx < 0 } else s.dir = dy < 0 ? 'up' : 'down'
        }
      }
      // in line and standing still: look at Me
      if (tgt.zone === 'queue' && !s.path.length) {
        if (tgt.face === 'down') s.dir = 'down'
        else { s.dir = 'side'; s.flip = tgt.face === 'left' }
      }
    }
    // mini slimes ease after their parent, each to its own spot beside it
    for (const m of this.minis.values()) {
      const p = this.sims.get(m.parent)
      if (!p) continue
      const [ox, oy] = MINI_OFFSETS[m.idx % MINI_OFFSETS.length]
      const dx = p.x + ox - m.x, dy = p.y + oy - m.y
      const k = Math.min(1, dt * 5)
      m.x += dx * k; m.y += dy * k
      m.moving = Math.hypot(dx, dy) > 0.8
      if (m.moving) { if (Math.abs(dx) > Math.abs(dy)) { m.dir = 'side'; m.flip = dx < 0 } else m.dir = dy < 0 ? 'up' : 'down' }
      else { m.dir = p.dir; m.flip = p.flip }
    }
  }

  // ---------- drawing ----------

  draw() {
    const g = this.ctx
    if (!this.houseGeo) return
    if (!this.staticLayer && this.img) this.buildStatic()
    g.setTransform(1, 0, 0, 1, 0, 0)
    g.fillStyle = '#1b3a28'
    g.fillRect(0, 0, this.canvas.width, this.canvas.height)
    const s = this.scale * this.dpr
    g.setTransform(s, 0, 0, s, this.ox * this.dpr, this.oy * this.dpr)
    g.imageSmoothingEnabled = false
    if (this.staticLayer) g.drawImage(this.staticLayer, 0, 0)
    this.drawHouses(g)

    // animated pond bits
    const p = this.pond
    for (const rp of this.ripples || []) {
      const a = (Math.sin(this.t * 1.3 + rp.ph) + 1) / 2
      if (a < 0.25) continue
      g.fillStyle = `rgba(200,236,255,${(a * 0.7).toFixed(2)})`
      const shift = Math.round(Math.sin(this.t * 0.6 + rp.ph) * 2)
      g.fillRect(rp.x + shift, rp.y, rp.w, 1)
      g.fillRect(rp.x + shift + 2, rp.y + 2, Math.max(2, rp.w - 3), 1)
    }
    const dx = Math.round(p.cx - 0.2 * p.rx + Math.sin(this.t / 5) * p.rx * 0.35)
    const dy = Math.round(p.cy - 0.05 * p.ry + Math.sin(this.t / 2.3) * 2)
    const flip = Math.cos(this.t / 5) < 0
    this.drawDuck(g, dx, dy, flip)

    // chimney smoke: three puffs drifting up and right, fading as they rise
    for (const h of this.houseGeo) {
      const [ox, oy] = this.houseAt(h, this.house.chimney.x, this.house.chimney.y)
      for (let i = 0; i < 3; i++) {
        const k = (this.t * 0.35 + i / 3 + (h.tx % 7) / 7) % 1
        const sz = Math.round(2 + k * 4)
        const x = Math.round(ox + Math.sin(k * 5 + i) * 1.5 + k * 6 - sz / 2), y = Math.round(oy - k * 20 - sz / 2)
        g.fillStyle = `rgba(225,228,234,${((1 - k) * 0.55).toFixed(2)})`
        g.fillRect(x, y, sz, sz); g.fillRect(x - 1, y + 1, sz + 2, sz - 2)
      }
    }

    // darken the scenery a touch; characters and labels are drawn after, so they stay bright
    g.fillStyle = SCENE_DIM; g.fillRect(0, 0, W, H)

    // characters sorted by depth
    const actors = [{ kind: 'me', y: this.me.y }]
    for (const a of this.agents) { const sim = this.sims.get(a.pane); if (sim) actors.push({ kind: 'agent', a, sim, y: sim.y }) }
    for (const m of this.minis.values()) { const p = this.sims.get(m.parent); if (p) actors.push({ kind: 'mini', m, hue: p.hue, y: m.y }) }
    actors.sort((u, v) => u.y - v.y)
    for (const act of actors) {
      if (act.kind === 'me') this.drawPlayer(g)
      else if (act.kind === 'mini') this.drawMini(g, act.m, act.hue)
      else this.drawSlime(g, act.a, act.sim)
    }

    // labels in screen space for crisp text
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    this.drawLabels(g)
  }

  drawDuck(g, x, y, flip) {
    const px = (c, ax, ay, w = 1, h = 1) => { g.fillStyle = c; g.fillRect(flip ? x - ax - w : x + ax, y + ay, w, h) }
    px('#1c2a33', -4, 0, 9, 4)
    px('#8a5a3a', -3, 0, 7, 3)
    px('#b07a52', -2, 0, 4, 1)
    px('#2f6b3a', 2, -3, 3, 3)
    px('#f0b030', 5, -2, 2, 1)
    px('#111', 3, -2, 1, 1)
  }

  drawPlayer(g) {
    const im = this.img.player
    if (!im) return
    const f = Math.floor(this.t * 6) % 6
    g.drawImage(im, f * 48, 0, 48, 48, Math.round(this.me.x - 24), Math.round(this.me.y - 34), 48, 48)
  }

  drawSlime(g, a, s) {
    const sheet = this.slimeTints[s.hue] || this.img.slime
    if (!sheet) return
    const rowBase = s.moving ? 3 : 0
    const row = rowBase + (s.dir === 'side' ? 1 : s.dir === 'up' ? 2 : 0)
    const frames = s.moving ? 6 : 4
    const f = Math.floor((this.t + s.phase) * (s.moving ? 9 : 5)) % frames
    const x = Math.round(s.x - 16), y = Math.round(s.y - 24)
    const sel = this.selected === a.pane
    if (sel || this.hover === a.pane) {
      // white ring on the ground under the slime (its feet are 1px above s.y)
      const k = sel ? 1 + Math.sin(this.t * 4) * 0.07 : 1
      g.beginPath(); g.ellipse(s.x, s.y - 1, 11 * k, 4.5 * k, 0, 0, Math.PI * 2)
      g.fillStyle = sel ? 'rgba(255,255,255,.22)' : 'rgba(255,255,255,.1)'; g.fill()
      g.lineWidth = sel ? 1.4 : 1; g.strokeStyle = sel ? 'rgba(255,255,255,.95)' : 'rgba(255,255,255,.55)'; g.stroke()
    }
    if (s.flip && s.dir === 'side') {
      g.save(); g.translate(x + 32, y); g.scale(-1, 1)
      g.drawImage(sheet, f * 32, row * 32, 32, 32, 0, 0, 32, 32)
      g.restore()
    } else g.drawImage(sheet, f * 32, row * 32, 32, 32, x, y, 32, 32)
  }

  // A subagent: the parent's slime in miniature. Drawn from a 4x nearest-neighbour
  // copy of the tinted sheet with smoothing on, so it stays crisp when shrunk.
  drawMini(g, m, hue) {
    const base = this.slimeTints[hue] || this.img.slime
    if (!base) return
    this.miniSheets ||= new Map()
    let sheet = this.miniSheets.get(hue)
    if (!sheet) {
      sheet = document.createElement('canvas'); sheet.width = base.width * 4; sheet.height = base.height * 4
      const sg = sheet.getContext('2d'); sg.imageSmoothingEnabled = false; sg.drawImage(base, 0, 0, sheet.width, sheet.height)
      this.miniSheets.set(hue, sheet)
    }
    const row = (m.moving ? 3 : 0) + (m.dir === 'side' ? 1 : m.dir === 'up' ? 2 : 0)
    const frames = m.moving ? 6 : 4
    const f = Math.floor((this.t + m.phase) * (m.moving ? 11 : 6)) % frames
    const w = 32 * MINI_SCALE
    if (this.hoverMini === m) {
      g.beginPath(); g.ellipse(m.x, m.y - 0.5, 6.5, 2.6, 0, 0, Math.PI * 2)
      g.fillStyle = 'rgba(255,255,255,.12)'; g.fill(); g.lineWidth = 0.8; g.strokeStyle = 'rgba(255,255,255,.6)'; g.stroke()
    }
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high'
    g.save(); g.translate(m.x, m.y - 24 * MINI_SCALE) // feet sit 1px above the frame's anchor, like the big slime
    if (m.flip && m.dir === 'side') g.scale(-1, 1)
    g.drawImage(sheet, f * 128, row * 128, 128, 128, -w / 2, 0, w, w)
    g.restore()
    g.imageSmoothingEnabled = false
  }

  toScreen(x, y) { return [this.ox + x * this.scale, this.oy + y * this.scale] }

  box(g, x, y, lines, { center = true, border = 'rgba(255,255,255,.14)', borderW = 1, bg = 'rgba(28,29,32,.9)' } = {}) {
    const fs = Math.max(12, Math.min(15, this.scale * 5.2))
    const fonts = lines.map((l, i) => `${i === 0 ? 700 : 500} ${i === 0 ? fs : fs - 1.5}px "Segoe UI", system-ui, sans-serif`)
    let w = 0
    lines.forEach((l, i) => { g.font = fonts[i]; w = Math.max(w, g.measureText(l).width) })
    const lh = fs + 2, padX = 6, padY = 3
    const bw = w + padX * 2, bh = lines.length * lh + padY * 2 - 1
    // keep every label inside the visible map: the village fills its panel by
    // cropping, so on wide or short windows the top and bottom rows are cut off
    const vw = this.canvas.width / this.dpr, vh = this.canvas.height / this.dpr, m = 4
    const bx = Math.round(Math.max(m, Math.min(vw - bw - m, center ? x - bw / 2 : x)))
    const by = Math.round(Math.max(m, Math.min(vh - bh - m, y - bh)))
    g.fillStyle = bg; g.strokeStyle = border; g.lineWidth = borderW
    g.beginPath(); g.roundRect(bx, by, bw, bh, 3); g.fill(); g.stroke()
    lines.forEach((l, i) => {
      g.font = fonts[i]; g.fillStyle = i === 0 ? '#fff' : '#d6d6d6'; g.textBaseline = 'top'
      g.fillText(l, bx + padX, by + padY + i * lh)
    })
    return { bx, by, bw, bh }
  }

  drawLabels(g) {
    const now = Date.now() + this.clockSkew
    // houses
    for (const h of this.houseGeo) {
      const mine = this.agents.filter(a => a.house === h.name)
      const out = mine.filter(isOut).length, wait = mine.filter(isWaiting).length, inn = mine.length - out - wait
      const sub = !mine.length ? 'no sessions'
        : [inn && `${inn} in`, out && `${out} out`, wait && `${wait} need${wait === 1 ? 's' : ''} you`].filter(Boolean).join(' · ')
      // name box sits on the upper roof (its bottom ~40% down the sprite), clear of the gable window and door
      const [sx, sy] = this.toScreen(h.cx, this.houseTop(h) + 0.4 * this.house.h * this.house.scale)
      this.box(g, sx, sy - 2, [h.name, sub])
      // pen name just under the pen's bottom fence, in a darker box
      const [px, py] = this.toScreen(h.cx, h.pen.y1 + 1)
      this.box(g, px, py, [h.name], { bg: 'rgba(12,13,15,.93)', border: 'rgba(255,255,255,.1)' })
    }
    // me
    const [mx, my] = this.toScreen(this.me.x, this.me.y - 21)
    g.font = `700 ${Math.max(10, this.scale * 3.6)}px "Segoe UI", system-ui, sans-serif`
    const mw = g.measureText('Me').width + 10, mh = Math.max(14, this.scale * 5)
    g.fillStyle = '#e0703a'; g.beginPath(); g.roundRect(mx - mw / 2, my - mh, mw, mh, 2); g.fill()
    g.fillStyle = '#fff'; g.textBaseline = 'middle'; g.textAlign = 'center'; g.fillText('Me', mx, my - mh / 2 + 1); g.textAlign = 'left'
    // slimes waiting for you: a bouncing "!" bubble, coloured by how long they've waited
    for (const a of this.agents) {
      const s = this.sims.get(a.pane)
      if (!s || !isWaiting(a)) continue
      this.alertBubble(g, s, waitColor(now - (a.statusSince || now)))
    }
    // finished agents you haven't looked at yet: a green checkmark
    for (const a of this.agents) {
      const s = this.sims.get(a.pane)
      if (s && isFresh(a)) this.checkMark(g, s)
    }
    // agents out working, plus whichever is selected or hovered (waiting slimes
    // show just their "!" so a queue doesn't turn into a stack of boxes)
    for (const a of this.agents) {
      const s = this.sims.get(a.pane)
      if (!s) continue
      const sel = this.selected === a.pane
      if (!isOut(a) && !sel && this.hover !== a.pane) continue
      const name = a.name.length > 26 ? a.name.slice(0, 25) + '…' : a.name
      const el = fmtElapsed(now - a.statusSince)
      const helpers = (a.subagents || []).length
      let sub = a.status === 'blocked' ? `needs you · ${el}` : a.status === 'failed' ? `${a.bgState === 'crashed' ? 'crashed' : 'failed'} · ${el}` : a.status === 'working' ? (a.tool ? `${el} · using ${a.tool}` : `in progress · ${el}`) : isFresh(a) ? `completed · ${el}` : `idle at home · ${el}`
      if (helpers) sub = `${sub.length > 30 ? sub.slice(0, 29) + '…' : sub} · +${helpers} helper${helpers === 1 ? '' : 's'}`
      const [ax, ay] = this.toScreen(s.x, s.y - 24)
      const opts = sel ? { border: '#ffffff', borderW: 2 } : isWaiting(a) ? { border: '#ff6b5b', borderW: 2 } : {}
      this.box(g, ax, ay - 2, [name, sub.length > 44 ? sub.slice(0, 43) + '…' : sub], opts)
    }
    // a hovered subagent: what it's doing
    const hm = this.hoverMini
    if (hm && this.minis.has(hm.parent + '|' + hm.sub.id)) {
      const d = hm.sub.description || 'working'
      const [mx2, my2] = this.toScreen(hm.x, hm.y - 14)
      this.box(g, mx2, my2 - 2, [hm.sub.type, d.length > 40 ? d.slice(0, 39) + '…' : d], { bg: 'rgba(28,29,32,.94)' })
    }
  }

  // A plain green checkmark floating above a finished slime's head (no bubble)
  checkMark(g, s) {
    const float = Math.sin(this.t * 2 + s.phase) * Math.max(1, this.scale * 0.5)
    const [x, y0] = this.toScreen(s.x, s.y - 17)
    const w = Math.max(12, this.scale * 5), h = w * 0.75
    const cx = x, cy = y0 - h / 2 - float
    const path = () => {
      g.beginPath()
      g.moveTo(cx - w * 0.45, cy)
      g.lineTo(cx - w * 0.12, cy + h * 0.45)
      g.lineTo(cx + w * 0.5, cy - h * 0.5)
    }
    g.lineCap = 'round'; g.lineJoin = 'round'
    path(); g.lineWidth = Math.max(5, w * 0.36); g.strokeStyle = 'rgba(20,16,12,.85)'; g.stroke()   // dark outline so it reads on grass
    path(); g.lineWidth = Math.max(3, w * 0.22); g.strokeStyle = '#5fd36f'; g.stroke()
    g.lineCap = 'butt'; g.lineJoin = 'miter'
  }

  // Speech-bubble "!" above a slime's head, in screen space so it stays crisp
  alertBubble(g, s, color) {
    const bounce = Math.abs(Math.sin(this.t * 4 + s.phase)) * Math.max(2, this.scale * 1.2)
    const [x, y0] = this.toScreen(s.x, s.y - 15)
    const w = Math.round(Math.max(14, this.scale * 5.5)), h = Math.round(w * 1.2), tail = Math.round(w * 0.3)
    const bx = Math.round(x - w / 2), by = Math.round(y0 - h - tail - bounce)
    g.beginPath()
    g.roundRect(bx, by, w, h, Math.round(w * 0.3))
    g.moveTo(x - tail, by + h - 1); g.lineTo(x, by + h + tail); g.lineTo(x + tail, by + h - 1)
    g.fillStyle = color; g.fill()
    g.lineWidth = 2; g.strokeStyle = 'rgba(20,16,12,.9)'; g.stroke()
    g.fillStyle = color; g.fillRect(x - tail + 1, by + h - 3, tail * 2 - 2, 3)   // hide the outline where the tail joins
    g.font = `900 ${Math.round(h * 0.78)}px "Segoe UI", system-ui, sans-serif`
    g.textAlign = 'center'; g.textBaseline = 'middle'
    g.fillStyle = 'rgba(0,0,0,.35)'; g.fillText('!', x + 1, by + h / 2 + 2)
    g.fillStyle = '#fff'; g.fillText('!', x, by + h / 2 + 1)
    g.textAlign = 'left'
  }

  // The mini slime under the pointer, if any (they're small, so a tight radius)
  hitMini(e) {
    if (!this.scale || !this.minis.size) return null
    const r = this.canvas.getBoundingClientRect()
    const x = (e.clientX - r.left - this.ox) / this.scale, y = (e.clientY - r.top - this.oy) / this.scale
    let best = null, bd = 7
    for (const m of this.minis.values()) {
      const d = Math.hypot(m.x - x, m.y - 5 - y)
      if (d < bd) { bd = d; best = m }
    }
    return best
  }

  hitTest(e) {
    if (!this.scale) return null
    const r = this.canvas.getBoundingClientRect()
    const x = (e.clientX - r.left - this.ox) / this.scale
    const y = (e.clientY - r.top - this.oy) / this.scale
    let best = null, bd = 14
    for (const a of this.agents) {
      const s = this.sims.get(a.pane)
      if (!s) continue
      let d = Math.hypot(s.x - x, s.y - 10 - y)
      if (isWaiting(a) || isFresh(a)) d = Math.min(d, Math.hypot(s.x - x, s.y - 30 - y)) // its "!" or checkmark is clickable too
      if (d < bd) { bd = d; best = a.pane }
    }
    return best
  }
}
