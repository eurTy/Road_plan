import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { along, distance, length, lineSliceAlong, pointToLineDistance } from '@turf/turf'
import { _electron as electron } from 'playwright-core'
import gcoord from 'gcoord'

// The optional replay JSON supplies private point sequences without storing them in the repository.
// A disposable profile and an independent Java port keep a running roadbook intact.
const [exe, sourceProfile, output, onlyCase, capture, previousRoutes, replayFile] = process.argv.slice(2)
assert(exe && sourceProfile && output, 'Expected the executable, installed user-data directory and output directory')
const ferryTest = capture === '--ferry-crossings'
const randomTest = capture === '--random-domestic'
const randomManifest = randomTest ? JSON.parse(fs.readFileSync(previousRoutes, 'utf8')) : undefined
assert(!capture || (['--waypoint-bends', '--badge-layout'].includes(capture) && onlyCase === 'shantou') ||
  (['--register-map', '--street-paths'].includes(capture) && onlyCase === 'beijing') ||
  randomTest || (ferryTest && ['ferries', 'shantou', 'shantou-reverse', 'shantou-nearby', 'shantou-nearby-reverse',
    'shantou-bridge','shantou-bridge-reverse','shanghai', 'shanghai-reverse', 'shanghai-dongjin'].includes(onlyCase)), 'Unknown map capture')
if (ferryTest) assert(previousRoutes && fs.existsSync(previousRoutes), 'Provide the independently downloaded OSM facilities')
if (capture === '--badge-layout') assert(previousRoutes && fs.existsSync(previousRoutes), 'Provide the previous real Shantou routes for comparison')
const beijing = onlyCase === 'beijing' && capture === '--street-paths' ?
  JSON.parse(fs.readFileSync(previousRoutes, 'utf8')) : undefined
const shantouStreets = [[116.6802356, 23.3539396], [116.6725139, 23.3417767]]
const shantouBridge = [[116.659730, 23.354907], [116.660958, 23.333047]]
const nanluStreets = [[121.5005679, 31.2104677], [121.5023028, 31.2033966]]
const replay = replayFile ? JSON.parse(fs.readFileSync(replayFile, 'utf8')) : {}
for (const name of ['quanzhou', 'shantou']) {
  if (replay[name] === undefined) continue
  assert(Array.isArray(replay[name]) && replay[name].length >= 2 && replay[name].every(
    (point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite) &&
      Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90
  ), 'Replay points must be WGS 84 longitude/latitude pairs')
}
const shantouPoints = replay.shantou ?? shantouStreets
const quanzhouFixture = new URL('../docs/test-plan/fixtures/2026-12-11-xiamen-quanzhou.json', import.meta.url)
const quanzhouPoints = replay.quanzhou ?? JSON.parse(fs.readFileSync(quanzhouFixture, 'utf8')).cases
  .find((test) => test.name === 'quanzhou-06-main').points
if (['--badge-layout', '--waypoint-bends'].includes(capture)) {
  assert(replay.shantou?.length >= 4, 'Pass a replay file with at least four Shantou points for this test')
}
const cases = randomTest ? randomManifest.cases.filter((test) => !onlyCase || test.region === onlyCase || test.name === onlyCase) : [
  { name: 'quanzhou', points: quanzhouPoints, origin: replay.quanzhou ? '指定的复测点位' : '泉州跨晋江公共道路样本' },
  { name: 'shantou', points: shantouPoints, origin: replay.shantou ? '指定的复测点位' : '广礐轮渡两岸公共道路样本' },
  ...(ferryTest ? [
    { name: 'shantou-reverse', points: shantouPoints.toReversed(), origin: '汕头复测点逆向' },
    { name: 'shantou-nearby', points: shantouStreets, origin: '汕头广场北岸博爱路至礐石南岸南滨路' },
    { name: 'shantou-nearby-reverse', points: shantouStreets.toReversed(), origin: '汕头南滨路至博爱路' },
    { name: 'shantou-bridge', points: shantouBridge, origin: '汕头礐石大桥南北进路，从北往南' },
    { name: 'shantou-bridge-reverse', points: shantouBridge.toReversed(), origin: '汕头礐石大桥南北进路，从南往北' },
    { name: 'shanghai', points: nanluStreets, origin: '南陆线两岸的外马路和南码头路实际路网点' },
    { name: 'shanghai-reverse', points: nanluStreets.toReversed(), origin: '南陆线两岸街道逆向' },
    { name: 'shanghai-dongjin', points: [[121.4889614, 31.2346608], [121.4986053, 31.2319107]], origin: '禁止携车的东金线两岸码头' }
  ] : []),
  { name: 'beijing', points: beijing?.points ?? [], origin: beijing?.origin ?? '由用户截图和相同底图配准反推的近似点位' }
].filter((c) => onlyCase === 'ferries' ? ['shantou','shanghai','shanghai-dongjin'].includes(c.name) : onlyCase ? c.name === onlyCase : c.name !== 'beijing')
assert(cases.length)
fs.mkdirSync(output, { recursive: true })
const electronDevelopment = /^electron(?:\.exe)?$/i.test(path.basename(exe))
const hiddenFerryDev = (ferryTest || randomTest) && electronDevelopment && !process.env.ROADPLAN_QA_PRIVATE_DESKTOP
const tempPrefix = hiddenFerryDev ? 'roadplan-e2e-ud-ferry-ui-' : 'roadplan-real-review-'
const temp = fs.mkdtempSync(path.join(os.tmpdir(), tempPrefix))
const save = (name, data) => fs.writeFileSync(path.join(output, name), JSON.stringify(data, null, 2))
const metres = (line) => Math.round(length(line, { units: 'meters' }))
const gap = (a, b) => distance(a, b, { units: 'meters' })
const xy = (p) => p.slice(0, 2)

async function waitForData(ready, timeout, message) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await ready()) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw Error(message)
}

function prepareProfile() {
  const copy = (relative) => {
    const destination = path.join(temp, relative)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.copyFileSync(path.join(sourceProfile, relative), destination)
  }
  copy('brouter/brouter.jar')
  copy('brouter/profiles2/lookups.dat')
  const segments = path.join(temp, 'brouter', 'segments4')
  fs.mkdirSync(segments, { recursive: true })
  const tiles = randomTest ? randomManifest.tiles : ferryTest ? ['E115_N20.rd5', 'E120_N30.rd5'] : onlyCase === 'beijing' ? ['E115_N35.rd5'] : ['E115_N20.rd5', 'E115_N25.rd5']
  for (const tile of tiles) {
    assert(/^[EW]\d{1,3}_[NS]\d{1,2}\.rd5$/.test(tile), 'Invalid graph tile')
    const installed = path.join(sourceProfile, 'brouter', 'segments4', tile)
    const cached = path.join(os.tmpdir(), 'roadplan-real-rd5', tile)
    fs.copyFileSync(fs.existsSync(installed) ? installed : cached, path.join(segments, tile))
  }
  if (!process.env.AMAP_WEB_SERVICE_KEY) {
    // Chromium reads its own settings in the private throwaway profile. The credential
    // stays off command lines and out of the runner, measurements and screenshots.
    const local = 'Local Storage/leveldb'
    for (const name of fs.readdirSync(path.join(sourceProfile, local))) {
      if (/^(CURRENT|MANIFEST-\d+|\d+\.(?:log|ldb))$/.test(name)) copy(path.join(local, name))
    }
  }
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function getLines(win) {
  const data = await win.evaluate(async () => {
    const m = window.__roadplanMap
    const main = await m.getSource('planner-route').getData()
    const pale = await m.getSource('planner-route-review').getData()
    return { main: main.features, pale: pale.features }
  })
  assert(data.main.length && data.main.every((f) => !f.properties.isPending && !f.properties.isDirectFallback))
  const legs = new Map()
  for (const feature of data.main) {
    const id = feature.properties.legIndex
    const coordinates = legs.get(id) ?? []
    for (const p of feature.geometry.coordinates) {
      if (!coordinates.length || gap(coordinates.at(-1), p) > 0.001) coordinates.push(xy(p))
    }
    legs.set(id, coordinates)
  }
  const active = [...legs].sort(([a], [b]) => a - b).map(([legIndex, coordinates]) => ({
    type: 'Feature', properties: { legIndex }, geometry: { type: 'LineString', coordinates }
  }))
  return { active, pale: data.pale }
}

async function placeMap(win, line, zoom) {
  await win.evaluate(({ points, level }) => {
    const m = window.__roadplanMap
    const xs = points.map((p) => p[0]), ys = points.map((p) => p[1])
    m.stop()
    if (level) m.jumpTo({ center: points[0], zoom: level })
    else m.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 88, duration: 0 })
  }, { points: line, level: zoom })
  await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
}

async function mapClick(win, coord, choiceId) {
  const pos = await win.evaluate(({ point, id }) => {
    const m = window.__roadplanMap, p = m.project(point), box = m.getCanvas().getBoundingClientRect()
    const x = box.left + p.x, y = box.top + p.y
    if (document.elementFromPoint(x, y) !== m.getCanvas()) return null
    if (id !== undefined) {
      const hits = m.queryRenderedFeatures(p, { layers: ['planner-route-review-line', 'planner-route-line'] })
      const visible = hits.some((hit) => hit.properties?.choiceId === id) && !hits.some((hit) => hit.layer.id === 'planner-route-line')
      if (!visible || (id && hits[0]?.properties?.choiceId !== id)) return null
    }
    return { x, y }
  }, { point: coord, id: choiceId })
  if (!pos) return false
  await win.mouse.click(pos.x, pos.y)
  return true
}

async function clickPaleLine(win, line, otherLines) {
  const coords = line.geometry.coordinates, stride = Math.max(1, Math.floor((coords.length - 1) / 65))
  const points = []
  for (let i = 1; i < coords.length; i += stride) {
    const a = coords[i - 1], b = coords[i]
    const p = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
    const relevant = line.properties.choiceId === '' ? otherLines.filter((l) => Number.isInteger(l.properties.legIndex)) : otherLines
    const clearance = Math.min(...relevant.map((other) => pointToLineDistance(p, other, { units: 'meters', method: 'planar' })))
    points.push({ p, clearance })
  }
  for (const { p } of points.sort((a, b) => b.clearance - a.clearance).slice(0, 12)) {
    await placeMap(win, [p], 15)
    if (await mapClick(win, p, line.properties.choiceId)) return
  }
  throw Error('A distinct pale road could not be clicked: ' + line.properties.choiceId)
}

function junctions(original, alternate) {
  const a = original.geometry.coordinates, b = alternate.geometry.coordinates
  assert.deepEqual(xy(a[0]), xy(b[0]), 'Start on the original road')
  assert.deepEqual(xy(a.at(-1)), xy(b.at(-1)), 'End on the original road')
  let start = 0, end = 0, common = Math.min(a.length, b.length)
  while (start < common && gap(a[start], b[start]) < 0.20) start++
  while (end < common - start && gap(a.at(-1 - end), b.at(-1 - end)) < 0.20) end++
  assert(start < common && end > 0 && start > 0, 'Distinct roads with connected ends')
  return { split: a[start - 1], join: a[a.length - end], prefixVertices: start, suffixVertices: end }
}

function compareEarlierRoads(previous, initial) {
  const old = JSON.parse(fs.readFileSync(previous, 'utf8')).features
  const before = old.filter((f) => f.properties.choiceId)
  const sameRoad = (a, b) => a.geometry.coordinates.length === b.geometry.coordinates.length &&
    a.geometry.coordinates.every((p, i) => gap(p, b.geometry.coordinates[i]) < 1)
  const base = old.find((f) => f.properties.legIndex === 0)
  assert(base && sameRoad(base, initial.active[0]), 'Original road stays on the same real geometry')
  const similar = before.find((f) => f.properties.choiceId === '5-alternate')
  assert(similar && metres(similar) - metres(base) === 2, 'Previous run contains the two-metre street variant')
  assert(!initial.pale.some((f) => sameRoad(similar, f)), 'Nearly identical route is still offered')
  const retained = before.filter((f) => f !== similar).map((f) => ({
    previousId: f.properties.choiceId, distanceM: metres(f),
    currentId: initial.pale.find((candidate) => sameRoad(f, candidate))?.properties.choiceId
  }))
  assert(retained.every((f) => f.currentId), 'A distinct road was lost: ' + JSON.stringify(retained))
  return { removed: { previousId: similar.properties.choiceId, distanceM: metres(similar) }, retained }
}

/** Measure the actual DOM buttons against the active and pale road geometry in CSS
 * pixels, independently of the app's badge placement and option picking code. */
async function measureBadgeClearance(win) {
  return win.evaluate(async () => {
    const map = window.__roadplanMap, canvas = map.getCanvas().getBoundingClientRect()
    const sources = ['planner-route', 'planner-route-review']
    const roads = (await Promise.all(sources.map(async (source) => {
      const data = await map.getSource(source).getData()
      return data.features.map((f) => ({ source, points: f.geometry.coordinates.map((p) => map.project(p)) }))
    }))).flat()
    const result = []
    for (const button of document.querySelectorAll('[data-testid="route-choice-badge"]')) {
      const rect = button.getBoundingClientRect(), cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2
      if (!rect.width || !rect.height || cx < canvas.left || cy < canvas.top || cx >= canvas.right || cy >= canvas.bottom) continue
      const x = cx - canvas.left, y = cy - canvas.top, radius = Math.max(rect.width, rect.height) / 2
      const marker = button.closest('.maplibregl-marker')
      const clearance = { 'planner-route': Infinity, 'planner-route-review': Infinity }
      const blocked = new Set()
      for (const { source, points } of roads) {
        for (let i = 1; i < points.length; i++) {
          const a = points[i - 1], b = points[i], dx = b.x - a.x, dy = b.y - a.y
          const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)))
          const px = a.x + t * dx, py = a.y + t * dy, d = Math.hypot(x - px, y - py)
          clearance[source] = Math.min(clearance[source], d - radius)
          if (d > radius + 60) continue
          // Probe the closest point in the seven-pixel selectable corridor on the actual DOM.
          const toward = Math.min(1, 7 / (d || 1))
          const target = document.elementFromPoint(canvas.left + px + (x - px) * toward, canvas.top + py + (y - py) * toward)
          if (target && (target.closest('[data-testid="route-choice-badge"]') === button || marker?.contains(target))) blocked.add(source)
        }
      }
      result.push({ id: button.dataset.choiceId, number: button.textContent.trim(), radius,
        activeClearancePx: clearance['planner-route'], paleClearancePx: clearance['planner-route-review'],
        blocked: [...blocked], clickable: document.elementFromPoint(cx, cy)?.closest('[data-testid="route-choice-badge"]') === button })
    }
    return { zoom: map.getZoom(), center: map.getCenter().toArray(), badges: result }
  })
}

async function exposeBadge(win, badge, initial, line, preferredView) {
  const reachable = () => badge.count().then((count) => count > 0 && badge.evaluate((button) => {
    const r = button.getBoundingClientRect()
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('button') === button
  }))
  if (await reachable()) return
  const settled = async () => {
    await win.waitForFunction(() => {
      const map = window.__roadplanMap
      return !map.isMoving() && map.isSourceLoaded('planner-route') && map.isSourceLoaded('planner-route-review')
    })
    const deadline = Date.now() + 1800
    do {
      if (await reachable()) return true
      await win.waitForTimeout(100)
    } while (Date.now() < deadline)
    return false
  }
  if (preferredView) {
    await preferredView()
    if (await settled()) return
  }
  const original = initial.active.find((a) => a.geometry.coordinates[0].every((v, i) => v === line.geometry.coordinates[0][i]))
  const overlap = junctions(original, line)
  const branch = line.geometry.coordinates.slice(overlap.prefixVertices - 1, line.geometry.coordinates.length - overlap.suffixVertices + 1)
  await placeMap(win, branch)
  if (await settled()) return
  const mid = branch[Math.floor(branch.length / 2)]
  await placeMap(win, [mid], 15)
  await waitForData(reachable, 2000, 'Reachable badge on the distinct branch ' + line.properties.choiceId)
}

async function compareOrdinaryBicycle(app, from, to) {
  const encode = (point) => gcoord.transform(xy(point), gcoord.WGS84, gcoord.GCJ02).map((n) => n.toFixed(6)).join(',')
  const raw = await app.evaluate(async ({ BrowserWindow, net }, { origin, destination }) => {
    const key = process.env.AMAP_WEB_SERVICE_KEY || await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript("localStorage.getItem('roadplan_amap_key')")
    if (!key) return { error: '普通自行车 Web 服务未配置' }
    const query = new URLSearchParams({ origin, destination, key, alternative_route: '3', show_fields: 'polyline,cost,navi' })
    try {
      const response = await net.fetch('https://restapi.amap.com/v5/direction/bicycling?' + query, {signal: AbortSignal.timeout(15000)})
      if (!response.ok) return { error: 'HTTP ' + response.status }
      const body = await response.json()
      return { code: String(body.infocode), count: body.count, paths: (body.route?.paths ?? []).map((path) => ({
        distanceM: Number(path.distance),
        steps: (path.steps ?? []).map((s) => ({
          road: s.road_name, instruction: s.instruction, metres: s.step_distance,
          walkType: s.navi?.walk_type ?? s.walk_type, polyline: s.polyline
        }))
      })) }
    } catch { return { error: '高德请求超时或连接失败' } }
  }, { origin: encode(from), destination: encode(to) })
  const paths = (raw.paths ?? []).map((candidate) => {
    const coordinates = []
    const steps = candidate.steps.map(({ polyline, ...s }) => {
      const start = Math.max(0, coordinates.length - 1)
      for (const pair of (polyline ?? '').split(';').filter(Boolean)) {
        const point = gcoord.transform(pair.split(',').map(Number), gcoord.GCJ02, gcoord.WGS84)
        if (!coordinates.length || gap(coordinates.at(-1), point) > 0.1) coordinates.push(point)
      }
      return { ...s, start, end: coordinates.length - 1 }
    })
    return { distanceM: candidate.distanceM, coordinates, steps, ferrySteps: steps.filter((s) => String(s.walkType) === '30') }
  })
  return { code: raw.code, count: raw.count, error: raw.error, paths }
}

async function testRandomRoutes(app, win, test) {
  const { name, points, mode = 'cycle-main' } = test
  assert(/^[\w.-]+$/.test(name) && ['cycle-main','cycle-frontage'].includes(mode) && points.length >= 2)
  assert(points.every((p) => p.length === 2 && p.every(Number.isFinite)))
  if (await win.locator('[data-waypoint-index]').count()) await win.getByTitle('清空路线').click()
  const modeControl = win.locator('select').filter({ has: win.locator('option[value="cycle-main"]') }).first()
  await modeControl.selectOption(mode)
  await app.evaluate(() => { globalThis.sampledRoadResponses = []; globalThis.routeReviewMeasures = []; globalThis.roadResponses = [] })
  for (const [index, coord] of points.entries()) {
    await placeMap(win, [coord], 19)
    assert(await mapClick(win, coord), name + ': waypoint click did not reach the map')
    await win.locator('[data-waypoint-index="' + index + '"]').waitFor()
  }
  await waitForData(async () => {
    const calls = await app.evaluate(() => globalThis.sampledRoadResponses.map((c) => c.waypoints)).catch((error) => {
      if (String(error).includes('promise was garbage collected')) return []
      throw error
    })
    return points.slice(1).every((destination, i) => calls.some((w) =>
      w.length >= 2 && gap(points[i], w[0]) < 5 && gap(destination, w.at(-1)) < 5))
  }, 180000, name + ': no completed route calculation for all submitted waypoint pairs')
  await win.waitForFunction((count) => {
    const buttons = [...document.querySelectorAll('[data-testid^="retry-leg-"]')]
    return buttons.length === count && buttons.every((b) => b.getAttribute('aria-busy') !== 'true')
  }, points.length - 1, { timeout: 180000 })
  const { calls, apiQueries } = await app.evaluate(() => ({ calls: globalThis.sampledRoadResponses, apiQueries: globalThis.routeReviewMeasures }))
  const legs = []
  for (const [i, to] of points.slice(1).entries()) {
    const from = points[i]
    const { result } = calls.findLast((c) => c.waypoints.length >= 2 && gap(from,c.waypoints[0]) < 5 && gap(to,c.waypoints.at(-1)) < 5)
    const alternatives = result.review?.alternatives ?? []
    const navigable = result.source !== 'direct' && result.coordinates.length >= 2 && (result.parts ?? []).every((p) => p.source !== 'direct')
    const waterParts = (result.parts ?? []).filter((part) => part.ferry && part.source !== 'direct')
    const water = waterParts.map((part) => ({
      bicycle: part.ferry.bicycle, name: part.ferry.name, source: part.source,
      distanceM: metres({ type:'LineString', coordinates:result.coordinates.slice(part.startIndex,part.endIndex + 1) })
    }))
    legs.push({ from, to, source: result.source, navigable, distanceM: result.distanceM, vertices: result.coordinates.length,
      water, alternativeCount: alternatives.length, warning: result.warning, result })
  }
  const drawn = await win.evaluate(async () => (await window.__roadplanMap.getSource('planner-route').getData()))
  const summary = { name, region: test.region, kind: test.kind, mode, points, seed: randomManifest.seed,
    shownDistance: await win.getByTestId('plan-distance').innerText(), routingRequests: apiQueries, legs }
  save(name + '-map.geojson', drawn)
  save(name + '-results.json', summary)
  if (process.env.ROADPLAN_QA_ROUTE_DIAGNOSTICS === '1') save(name + '-graph-queries.json', await app.evaluate(() => globalThis.roadResponses))
  if (process.env.ROADPLAN_QA_DATA_ONLY !== '1') {
    const bounds = [...points, ...drawn.features.flatMap((f) => f.geometry.coordinates)]
    await placeMap(win, bounds)
    await win.waitForFunction(() => !window.__roadplanMap.isMoving() && window.__roadplanMap.queryRenderedFeatures()
      .some((f) => !String(f.layer.id).startsWith('planner-') && ['LineString','MultiLineString'].includes(f.geometry.type)), null, {timeout: 20000})
    await win.waitForFunction(() => window.__roadplanMap.areTilesLoaded(), null, {timeout: 6500}).catch(() => {})
    await win.screenshot({path:path.join(output,name+'-map.png')})
  }
  for (const leg of legs) {
    leg.amap = await compareOrdinaryBicycle(app, leg.from, leg.to)
    if (leg.amap.error || leg.amap.code !== '10000') {
      const first = {error:leg.amap.error,code:leg.amap.code}
      await new Promise((done) => setTimeout(done,1200))
      leg.amap = { ...await compareOrdinaryBicycle(app, leg.from, leg.to), firstAttempt:first }
    }
    save(name+'-results.json',summary)
  }
  console.log(JSON.stringify({ name,mode,legs:legs.map((leg) => ({m:leg.distanceM,water:leg.water,source:leg.source,
    code:leg.amap.code,referenceM:leg.amap.paths?.map((p) => p.distanceM)})) }))
}

async function testFerryCrossing(app, win, { name, points, origin }) {
  const crossingIndex = name === 'shantou-reverse' ? points.length - 2 : 0
  const shantou = name.startsWith('shantou')
  const nanlu = name === 'shanghai' || name === 'shanghai-reverse'
  const statusId = 'ferry-status-' + crossingIndex, offerId = 'choose-ferry-' + crossingIndex
  await app.evaluate(() => { globalThis.realFerryResponses = []; globalThis.routeReviewMeasures = [] })
  if (await win.locator('[data-waypoint-index]').count()) await win.getByTitle('清空路线').click()
  for (const [index, coordinate] of points.entries()) {
    await placeMap(win, [coordinate], 19)
    assert(await mapClick(win, coordinate))
    await win.locator('[data-waypoint-index="' + index + '"]').waitFor()
  }
  await waitForData(async () => {
    const completed = await app.evaluate(() => globalThis.realFerryResponses.length).catch((err) => {
      if (String(err).includes('promise was garbage collected')) return 0
      throw err
    })
    return completed >= points.length - 1
  }, 180000, name + ': incomplete normal route compute response')
  await win.waitForFunction((legCount) => {
    const buttons = Array.from(document.querySelectorAll('[data-testid^="retry-leg-"]'))
    return buttons.length === legCount && buttons.every((b) => b.getAttribute('aria-busy') !== 'true') &&
      !document.body.innerText.includes('算路中...')
  }, points.length - 1, {timeout: 180000})
  const { responses, queries } = await app.evaluate(() => ({ responses: globalThis.realFerryResponses, queries: globalThis.routeReviewMeasures }))
  const facilities = JSON.parse(fs.readFileSync(previousRoutes,'utf8')).features
  const raw = () => win.evaluate(async () => (await window.__roadplanMap.getSource('planner-route').getData()).features)
  const saveShot = async (suffix) => {
    if (process.env.ROADPLAN_QA_DATA_ONLY === '1') return
    await win.waitForFunction(() => {
      const m = window.__roadplanMap
      return !m.isMoving() && m.queryRenderedFeatures().some((f) =>
        !String(f.layer.id).startsWith('planner-') && (f.geometry.type === 'LineString' || f.geometry.type === 'MultiLineString'))
    }, null, { timeout: 22000 })
    await win.waitForFunction(() => window.__roadplanMap.areTilesLoaded(), null, { timeout: 6000 }).catch(() => {})
    await win.mouse.move(8,56)
    if (hiddenFerryDev) {
      const png = await app.evaluate(async ({BrowserWindow}) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents
        contents.invalidate()
        return (await contents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString('base64')
      })
      fs.writeFileSync(path.join(output,name+'-'+suffix+'.png'), Buffer.from(png,'base64'))
    } else await win.screenshot({path:path.join(output, name+'-'+suffix+'.png')})
  }
  const overview = async () => {
    await placeMap(win, points)
    await saveShot('overview')
  }
  const status = await win.getByTestId(statusId).allTextContents()
  const offer = await win.getByTestId(offerId).allTextContents()
  const original = await raw()
  save(name+'-returned-routes.json', responses)
  save(name+'-default.geojson',{type:'FeatureCollection',features:original})
  if (!original.length) {
    await overview()
    throw Error(name + ': no navigable default; the actual response and map are saved')
  }
  const offsets = (line, id) => {
    const ref = facilities.find((f) => f.properties.osmWay === id)
    const km = length(ref)
    return [0.2, 0.35, 0.5, 0.65, 0.8].map((fraction) => {
      const point = along(ref, km * fraction)
      return Math.round(pointToLineDistance(point, line, { units: 'meters' }))
    })
  }
  const describe = async () => {
    const main = await raw(), { active } = await getLines(win)
    const ids = shantou ? [571732724, 116806832, 152480287] : [914661630, 44780674]
    const water = main.filter((f) => f.properties.waterStatus)
    const summary = (line) => {
      const coordinates = line.geometry.coordinates
      return { distanceM: metres(line), vertices: coordinates.length, from: coordinates[0], to: coordinates.at(-1) }
    }
    return {
      status: await win.getByTestId(statusId).allTextContents(),
      shownKm: parseFloat(await win.getByTestId('plan-distance').innerText()),
      realLegs: active.map(summary),
      water: water.map((line) => ({ ...summary(line), status: line.properties.waterStatus, color: line.properties.color })),
      offsetsM: Object.fromEntries(ids.map((id) => [id, offsets(active[crossingIndex], id)])),
      seamsM: main.slice(1).flatMap((line, i) => main[i].properties.legIndex === line.properties.legIndex
        ? [gap(main[i].geometry.coordinates.at(-1), line.geometry.coordinates[0])] : [])
    }
  }
  if (!original.length) throw Error(name+': real routing returned no navigable default; inspect saved responses and screenshot')
  const before = await describe()
  const report = { name, origin, points, status, offer, apiQueries: queries, default: before }
  const mapChoices = await win.evaluate(async () => (await window.__roadplanMap.getSource('planner-route-review').getData()).features)
  const restricted = shantou ? [571732724, 116806832] : [44780674]
  report.alternatives = mapChoices.map((line) => ({
    id: line.properties.choiceId,
    distanceM: line.properties.distanceM,
    followsRestrictedFacility: restricted.filter((id) => offsets(line, id).every((m) => m <= 80))
  }))
  save(name+'-ui-results.json',report)
  await overview()
  if (offer.length && !status.length) await win.getByTestId(offerId).click()
  if (!await win.getByTestId(statusId).count()) throw Error(name+': no ferry/default alternative offered')
  const piers = win.getByTestId(statusId).getByRole('button')
  assert(await piers.count(),'Real ferry must locate its mapped water segment')
  await piers.click()
  await win.waitForTimeout(550)
  await saveShot('water')
  const selected = await describe()
  report.selected=selected
  save(name+'-ui-results.json',report)
  save(name+'-ferry.geojson',{type:'FeatureCollection',features:await raw()})
  assert.equal(selected.realLegs.length,points.length-1)
  const sum=selected.realLegs.reduce((n,l)=>n+l.distanceM,0)
  assert(Math.abs(sum-selected.shownKm*1000)<=7,'Displayed total differs from independent road/water geometries')
  assert(selected.seamsM.every((v)=>v<1),'Land/water geometries disagree at the pier')
  assert.strictEqual(selected.water.length,1,'Expect exactly one water crossing and continuous dry approaches')
  assert(['allowed','dismount'].includes(selected.water[0].status),'The tested, authorised bicycle ferry lacks boarding evidence')
  assert.equal(before.water.length,1,'Expected the confirmed ferry on the default route')
  assert(report.alternatives.every((a)=>!a.followsRestrictedFacility.length),'A selectable alternative enters a disputed or prohibited crossing')
  const safe = (test) => {
    if (shantou) {
      for (const id of [571732724,116806832]) assert(Math.min(...test.offsetsM[id])>150,'Selected or default route still enters the disputed bridge/tunnel')
    }
    if (name==='shanghai-dongjin') assert(Math.max(...test.offsetsM[44780674])>150,'Selected pedestrian-only Dongjin ferry')
  }
  safe(before);safe(selected)
  assert(selected.water[0].distanceM>400)
  if (shantou) assert(Math.max(...selected.offsetsM[152480287])<=170,'Ferry is not the Guangchang–Queshi line')
  if (nanlu) {
    assert(Math.max(...selected.offsetsM[914661630])<55)
    assert(['allowed','dismount'].includes(selected.water[0].status))
    assert(!queries.length,'Locally confirmed Shanghai ferry should not need an Amap request')
  }
  console.log(JSON.stringify({name,defaultKm:before.shownKm,selectedKm:selected.shownKm,water:selected.water,status:selected.status,amap:queries.length}))
}

async function testCase(app, win, test) {
  const { name, points, origin } = test
  if (randomTest) return testRandomRoutes(app, win, test)
  if (ferryTest) return testFerryCrossing(app, win, test)
  if (capture === '--register-map') {
    for (const style of ['osm', 'cyclosm']) {
      await win.locator('select').filter({ has: win.locator('option[value="cyclosm"]') }).first().selectOption(style)
      await placeMap(win, [[116.432, 39.940]], 11.45)
      await win.waitForFunction(() => {
        const m = window.__roadplanMap
        return !m.isMoving() && m.queryRenderedFeatures().some((f) => f.sourceLayer === 'transportation_name')
      }, null, { timeout: 30000 })
      await win.waitForFunction(() => window.__roadplanMap.areTilesLoaded(), null, { timeout: 18000 }).catch(() => {})
      const calibration = await win.evaluate(() => {
        const m = window.__roadplanMap, r = m.getCanvas().getBoundingClientRect()
        return { center: m.getCenter().toArray(), zoom: m.getZoom(), width: r.width, height: r.height,
          west: m.unproject([0, 0]).lng, east: m.unproject([r.width, 0]).lng, north: m.unproject([0, 0]).lat }
      })
      await win.locator('.maplibregl-canvas').screenshot({ path: path.join(output, 'beijing-base-' + style + '.png') })
      save('beijing-base-' + style + '.json', calibration)
    }
    return
  }
  await app.evaluate(() => { globalThis.routeReviewMeasures = []; globalThis.roadResponses = []; globalThis.computations = [] })
  if (await win.locator('[data-waypoint-index]').count()) await win.getByTitle('清空路线').click()
  for (const [i, p] of points.entries()) {
    await placeMap(win, [p], 19)
    assert(await mapClick(win, p), 'Coordinate is clickable on the map')
    await win.locator('[data-waypoint-index="' + i + '"]').waitFor()
  }
  await win.getByTestId('plan-distance').filter({ hasText: /^\d+\.\d+\s*km$/ }).waitFor({ timeout: 180000 })
  await win.getByText('算路中...', { exact: true }).waitFor({ state: 'hidden', timeout: 180000 })
  await waitForData(() => win.evaluate(async (count) => {
    const main = await window.__roadplanMap.getSource('planner-route').getData()
    return new Set(main.features.filter((f) => !f.properties.isPending && !f.properties.isDirectFallback &&
      f.geometry.coordinates.length > 20).map((f) => f.properties.legIndex)).size === count
  }, points.length - 1), 180000, 'All waypoint legs must have returned real roads')
  const initial = await getLines(win), badges = win.getByTestId('route-choice-badge')
  assert.equal(initial.active.length, points.length - 1)
  const originalM = initial.active.reduce((sum, line) => sum + metres(line), 0)
  const assertTotal = async (expected) => {
    const shown = parseFloat(await win.getByTestId('plan-distance').innerText()) * 1000
    assert(Math.abs(shown - expected) <= 6, 'Displayed total differs from all selected road geometries')
  }
  await assertTotal(originalM)
  const status = await win.locator('[data-testid="route-review"] [data-amap-status]').evaluateAll((nodes) => nodes.map((n) => n.dataset.amapStatus))
  const { network, computations } = await app.evaluate(() => ({ network: globalThis.routeReviewMeasures, computations: globalThis.computations }))
  const measurements = { name, origin, points, originalM, originalLegs: initial.active.map((f) => ({
    index: f.properties.legIndex, distanceM: metres(f), vertices: f.geometry.coordinates.length })),
    status, network, computations, mapChoices: initial.pale.length, badgeCount: await badges.count(), alternatives: [] }
  const completeMap = [...initial.active, ...initial.pale].flatMap((f) => f.geometry.coordinates)
  const overview = () => placeMap(win, completeMap)
  const district = () => placeMap(win, [[116.690, 23.348]], 12.9)
  const screenshot = async (file) => {
    // Background contours can have a tile error while the street basemap is ready.
    // Wait for street features under the bounds as well as a settled camera.
    await win.waitForFunction(() => {
      const m = window.__roadplanMap
      return !m.isMoving() && m.queryRenderedFeatures().some((f) =>
        !String(f.layer.id).startsWith('planner-') && (f.geometry.type === 'LineString' || f.geometry.type === 'MultiLineString'))
    }, null, { timeout: 18000 })
    await win.waitForFunction(() => window.__roadplanMap.areTilesLoaded(), null, { timeout: 6000 }).catch(() => {})
    await win.screenshot({ path: path.join(output, name + '-' + file + '.png') })
  }
  if (capture === '--street-paths') {
    assert.equal(points.length, 6)
    assert.equal(initial.active.length, 5)
    measurements.roadBearingChanges = initial.active.map((leg, i) => {
      const c = leg.geometry.coordinates, chord = { type: 'LineString', coordinates: [c[0], c.at(-1)] }
      const offsetM = Math.max(...c.map((p) => pointToLineDistance(p, chord, { units: 'meters', method: 'planar' })))
      const local = computations.find((r) => r.source === 'local-brouter' && r.distanceM === metres(leg))
      assert(local, 'All five legs should come from the actual Java road graph')
      assert(c.length > 20 && offsetM >= 20, 'Road bends must be evident between every pair of stops')
      return { leg: i + 1, source: local.source, chordM: Math.round(gap(c[0], c.at(-1))), maxDepartureM: Math.round(offsetM),
        startSnapM: Math.round(gap(points[i], c[0])), endSnapM: Math.round(gap(points[i + 1], c.at(-1))) }
    })
    await overview()
    const notices = win.locator('div.absolute.top-3.right-14 > div.cursor-pointer')
    for (const notice of await notices.all()) if (await notice.isVisible()) await notice.click().catch(() => {})
    await screenshot('six-stops')
    await placeMap(win, initial.active[1].geometry.coordinates)
    await screenshot('street-bends')
    save('beijing-street-roads.geojson', { type: 'FeatureCollection', features: initial.active })
    save('beijing-results.json', measurements)
    console.log(JSON.stringify({ name, originalM, legs: measurements.originalLegs, geometry: measurements.roadBearingChanges }))
    return
  }
  const checkLayout = async (view) => {
    await win.mouse.move(12, 12)
    const notices = win.locator('div.absolute.top-3.right-14 > div.cursor-pointer')
    for (const notice of await notices.all()) if (await notice.isVisible()) await notice.click().catch(() => {})
    await win.getByTestId('route-choice-info').waitFor({ state: 'hidden', timeout: 3000 })
    await win.waitForFunction(() => {
      const map = window.__roadplanMap
      return !map.isMoving() && map.isSourceLoaded('planner-route') && map.isSourceLoaded('planner-route-review')
    })
    await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    const measured = await measureBadgeClearance(win)
    measurements.layout ??= {}
    measurements.layout[view] = measured
    save(name + '-badge-checks.json', measurements.layout)
    await screenshot('badges-' + view)
    assert(measured.badges.length >= 2, 'Several choices are visible at this scale')
    for (const item of measured.badges) {
      assert(item.clickable, 'Badge is occluded: ' + JSON.stringify(item))
      assert(item.blocked.length === 0 && Math.min(item.activeClearancePx, item.paleClearancePx) >= 6.5,
        'Badge blocks the seven-pixel route hit area: ' + JSON.stringify(item))
    }
  }
  if (initial.active.length >= 2) {
    const bends = lineSliceAlong(initial.active[1], 0, 4, { units: 'kilometers' }).geometry.coordinates
    await placeMap(win, bends)
    await screenshot('waypoint-bends')
    if (capture === '--waypoint-bends') {
      assert(network.some((r) => String(r.code) === '10000' && r.routes?.length))
      console.log(JSON.stringify({ name, points: points.length, routeM: originalM, secondLegM: metres(initial.active[1]),
        firstFourKmVertices: bends.length, screenshot: name + '-waypoint-bends.png' }))
      return
    }
  }
  save(name + '-results.json', measurements)
  await overview()
  if (capture === '--badge-layout') {
    await checkLayout('overview')
    await district()
    await checkLayout('city')
    await overview()
    measurements.previousRoads = compareEarlierRoads(previousRoutes, initial)
  }
  await screenshot('original')
  if (initial.active.length >= 2) {
    const nextLeg = initial.active[1].geometry.coordinates
    await placeMap(win, [nextLeg[Math.floor(nextLeg.length * 0.65)]], 15)
    await screenshot('second-leg-roads')
    await overview()
  }
  assert(network.some((r) => String(r.code) === '10000' && r.routes?.length), 'No live ordinary-bicycle response for ' + name)
  if (!initial.pale.length) {
    save(name + '-engine-debug.json', await app.evaluate(() => globalThis.roadResponses))
  }
  assert(initial.pale.length > 0,
    'Expected complete roads on the map: ' + JSON.stringify({ computations, lines: initial.pale.length, badges: await badges.count() }))
  assert.equal(await win.getByTestId('route-choice-info').count(), 0, 'Default view shows only the numbers')
  assert.equal(new Set(initial.pale.map((f) => f.properties.color)).size, 1)
  assert.equal(await win.locator('[data-testid="route-review"][open]').count(), 0)
  const all = { type: 'FeatureCollection', features: [...initial.active, ...initial.pale] }
  save(name + '-full-routes.geojson', all)
  const first = initial.pale[0]
  const badge = (line) => win.locator('[data-testid="route-choice-badge"][data-leg-id="' + line.properties.legId +
    '"][data-choice-id="' + line.properties.choiceId + '"]')
  const matches = (a, b) => gap(a.geometry.coordinates[0], b.geometry.coordinates[0]) < 0.01 &&
    gap(a.geometry.coordinates.at(-1), b.geometry.coordinates.at(-1)) < 0.01
  const legIndex = (line) => {
    const index = initial.active.findIndex((leg) => matches(leg, line))
    assert(index >= 0, 'Alternative has both endpoints of one original leg')
    return index
  }
  const expected = [...initial.active]
  const selected = async (line) => {
    const index = legIndex(line)
    expected[index] = line
    let routed
    await waitForData(async () => {
      routed = await getLines(win)
      return routed.active[index]?.geometry.coordinates.length === line.geometry.coordinates.length &&
        routed.active[index].geometry.coordinates.every((p, i) => p[0] === line.geometry.coordinates[i][0] && p[1] === line.geometry.coordinates[i][1])
    }, 5000, 'Click must select the actual whole leg, including when its badge is outside the viewport')
    assert.deepEqual(routed.active.map((f) => f.geometry.coordinates), expected.map((f) => f.geometry.coordinates.map(xy)))
    await assertTotal(expected.reduce((total, f) => total + metres(f), 0))
    assert.equal(await win.locator('[data-waypoint-index]').count(), points.length)
    return routed
  }
  await clickPaleLine(win, first, [...initial.active, ...initial.pale.slice(1)])
  const changed = await selected(first)
  assert.equal(await win.getByTestId('route-choice-info').count(), 0, 'Selecting a line leaves details closed')
  if (capture === '--badge-layout') {
    await district()
    await checkLayout('city-selected')
    await exposeBadge(win, badge(first), initial, first, district)
    await badge(first).click()
    await win.getByTestId('route-choice-info').waitFor()
    const totalBefore = await win.getByTestId('plan-distance').innerText()
    await win.getByRole('button', { name: '隐藏备选', exact: true }).click()
    await waitForData(async () => (await getLines(win)).pale.length === 0 && await badges.count() === 0 &&
      await win.getByTestId('route-choice-info').count() === 0, 5000, 'Hide all pale paths, badges and open details')
    assert.deepEqual((await getLines(win)).active, changed.active)
    assert.equal(await win.getByTestId('plan-distance').innerText(), totalBefore)
    await screenshot('badges-hidden')
    await win.getByRole('button', { name: '显示备选', exact: true }).click()
    await waitForData(async () => (await getLines(win)).pale.length === changed.pale.length && await badges.count() > 0,
      5000, 'Show the same recommendations again')
    assert.deepEqual((await getLines(win)).active, changed.active)
    measurements.preservedSelectionWhenHidden = { distance: totalBefore, optionsRestored: changed.pale.length }
  }
  const originalPale = changed.pale.find((f) => f.properties.choiceId === '' && f.properties.legId === first.properties.legId)
  assert(originalPale)
  assert.deepEqual(originalPale.geometry.coordinates.map(xy), initial.active[legIndex(first)].geometry.coordinates)
  const exportPath = path.resolve(output, name + '-selected.geojson')
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
  }, exportPath)
  await win.getByRole('button', { name: 'GeoJSON', exact: true }).click()
  const exportedToast = win.getByText(/^已导出 GEOJSON 至/)
  await exportedToast.waitFor()
  await exportedToast.click()
  await exportedToast.waitFor({ state: 'hidden' })
  const lineFeatures = JSON.parse(fs.readFileSync(exportPath, 'utf8')).features.filter((f) => f.geometry.type === 'LineString')
  assert.equal(lineFeatures.length, initial.active.length)
  assert.deepEqual(lineFeatures.map((f) => f.geometry.coordinates.map(xy)), expected.map((f) => f.geometry.coordinates.map(xy)))
  const exported = lineFeatures[legIndex(first)]
  assert.deepEqual(exported.geometry.coordinates.map(xy), first.geometry.coordinates.map(xy))
  assert.equal(exported.properties.distanceM, first.properties.distanceM)
  measurements.exportedChoice = first.properties.choiceId
  await clickPaleLine(win, originalPale, [...changed.active, ...changed.pale.filter((f) => f !== originalPale)])
  await win.waitForFunction(() => !document.querySelector('[data-testid="route-choice-badge"][aria-pressed="true"]'))
  expected[legIndex(first)] = initial.active[legIndex(first)]
  assert.deepEqual((await getLines(win)).active, initial.active)
  measurements.originalRestored = true
  await overview()
  // The first hover shows details while leaving the original route selected.
  await exposeBadge(win, badge(first), initial, first, name === 'shantou' ? district : undefined)
  await win.mouse.move(12, 12)
  await badge(first).hover()
  if (capture === '--badge-layout') {
    await win.waitForTimeout(160)
    assert.equal(await win.getByTestId('route-choice-info').count(), 0, 'Brief hover stays quiet')
  }
  await win.getByTestId('route-choice-info').waitFor({ timeout: 3000 })
  assert.equal(await badge(first).getAttribute('aria-pressed'), 'false')
  measurements.hoverPreviewPreservesOriginal = true
  let crossingShown = false
  for (const alt of initial.pale) {
    const { choiceId, distanceM } = alt.properties
    assert(Math.abs(metres(alt) - distanceM) <= 2, 'Whole-leg geodesic metres agree')
    const index = legIndex(alt), overlap = junctions(initial.active[index], alt)
    await exposeBadge(win, badge(alt), initial, alt, name === 'shantou' ? district : undefined)
    await badge(alt).click()
    await selected(alt)
    const info = win.getByTestId('route-choice-info')
    try {
      await info.waitFor({ timeout: 5000 })
    } catch {
      const state = await badge(alt).evaluateAll((nodes) => nodes.map((n) => ({
        number: n.textContent, pressed: n.getAttribute('aria-pressed'), expanded: n.getAttribute('aria-expanded')
      })))
      save(name + '-selection-error.json', { choiceId, distanceM, state, completed: measurements.alternatives, map: await measureBadgeClearance(win) })
      await screenshot('selection-error')
      throw Error('Click selected the real road but its badge detail was lost: ' + JSON.stringify({ choiceId, distanceM, state }))
    }
    const text = (await info.innerText()).replace(/\n/g, ' ')
    assert(text.includes((distanceM / 1000).toFixed(2)) && !/分钟|小时|同偏好/.test(text))
    measurements.alternatives.push({ legIndex: index, choiceId, distanceM, vertices: alt.geometry.coordinates.length, ...overlap, detail: text })
    save(name + '-results.json', measurements)
    if (alt === first) {
      await screenshot('selected')
      await placeMap(win, [overlap.split], 15)
      await screenshot('junction')
      await placeMap(win, [overlap.join], 15)
      await screenshot('rejoin')
      await overview()
    }
    if (initial.active.length > 1 && !crossingShown && choiceId.endsWith('-verified')) {
      const branch = (line) => line.geometry.coordinates.slice(overlap.prefixVertices - 1,
        line.geometry.coordinates.length - overlap.suffixVertices + 1)
      await placeMap(win, [...branch(initial.active[index]), ...branch(alt)])
      await screenshot('crossing-choices')
      await placeMap(win, [overlap.split], 14.5)
      await screenshot('crossing-junction')
      await overview()
      crossingShown = true
    }
  }
  if (capture === '--badge-layout') {
    const before = await getLines(win), countBefore = await app.evaluate(() => globalThis.computations.length)
    const untouched = (map) => map.active.filter((f) => f.properties.legIndex !== 1)
    const choiceBefore = before.pale.map((f) => [f.properties.legId, f.properties.choiceId, f.properties.distanceM])
    const retry = win.getByTestId('retry-leg-1')
    const pending = win.locator('[data-testid="retry-leg-1"][aria-busy="true"]').waitFor({ state: 'attached', timeout: 15000 })
    await retry.click()
    await pending
    assert.deepEqual(untouched(await getLines(win)), untouched(before), 'Adjacent roads stay intact during recalculation')
    await win.locator('[data-testid="retry-leg-1"][aria-busy="false"]').waitFor({ state: 'attached', timeout: 180000 })
    await waitForData(async () => (await getLines(win)).active.length === points.length - 1, 8000, 'The middle street route returns')
    const after = await getLines(win)
    assert.deepEqual(untouched(after), untouched(before), 'Adjacent roads keep their selected geometry and distance')
    assert.deepEqual(after.pale.map((f) => [f.properties.legId, f.properties.choiceId, f.properties.distanceM]), choiceBefore)
    assert.deepEqual(after.active[0].geometry.coordinates, expected[0].geometry.coordinates.map(xy))
    const completed = await app.evaluate((_electron, count) => globalThis.computations.slice(count), countBefore)
    assert.equal(completed.length, 1, 'Retry recomputes only one leg')
    assert.equal(completed[0].source, 'local-brouter')
    assert.equal(completed[0].distanceM, metres(after.active[1]))
    await assertTotal(after.active.reduce((sum, line) => sum + metres(line), 0))
    measurements.retryMiddleLeg = { busyCycle: [false, true, false], computeCount: completed.length, source: completed[0].source,
      distanceM: completed[0].distanceM, adjacentM: untouched(after).map(metres), preservedFirstChoice: expected[0].properties.choiceId }
  }
  save(name + '-results.json', measurements)
  console.log(JSON.stringify({ name, originalM, alternatives: measurements.alternatives.map((a) => a.distanceM), restored: true,
    export: first.properties.distanceM, successfulCyclingQueries: network.filter((n) => n.code === '10000').length }))
}

let app
try {
  prepareProfile()
  const port = await freePort()
  const entry = electronDevelopment ? [path.resolve('out/main/index.js'), ...(hiddenFerryDev ? ['--roadplan-hidden-fixture'] : [])] : []
  app = await electron.launch({ executablePath: exe, args: [...entry, '--local-routing', '--user-data-dir=' + temp],
    env: { ...process.env, ...(hiddenFerryDev ? { ROADPLAN_HIDDEN_FIXTURE: '1' } : {}),
      ROADPLAN_ALLOW_MULTI_INSTANCE: '1', ROADPLAN_LOCAL_PORT: String(port) } })
  const win = await app.firstWindow()
  if (hiddenFerryDev) assert(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused())))
  await win.setViewportSize({ width: 1640, height: 1040 })
  await win.locator('.maplibregl-canvas').waitFor()
  await win.waitForFunction(() => Boolean(window.__roadplanMap?.getSource('planner-route')))
  await waitForData(() => win.evaluate(async (port) => {
    const s = await window.roadplan.getBRouterStatus()
    return s.localRunning && new URL(s.localUrl).port === String(port)
  }, port), 18000, 'Independent Java engine must be listening')
  await app.evaluate(({ net, ipcMain }, modes) => {
    const fetch = net.fetch.bind(net)
    globalThis.routeReviewMeasures = []
    globalThis.roadResponses = []
    globalThis.computations = []
    const channel = 'route:compute', compute = ipcMain._invokeHandlers.get(channel)
    ipcMain._invokeHandlers.set(channel, async (...args) => {
      const r = await compute(...args)
      if (modes.ferryTest) (globalThis.realFerryResponses ??= []).push(r)
      if (modes.randomTest) (globalThis.sampledRoadResponses ??= []).push({ waypoints: args[1], mode: args[2], result: r })
      globalThis.computations.push({ source: r.source, distanceM: r.distanceM, status: r.review?.amapCheck?.status,
        alternatives: r.review?.alternatives?.map((c) => ({ id: c.id, metres: c.path.distanceM, vertices: c.path.coordinates.length })) })
      return r
    })
    net.fetch = async (input, options) => {
      const url = new URL(String(input))
      if (url.hostname === '127.0.0.1' && url.pathname === '/brouter') {
        const response = await fetch(input, options)
        if (response.ok) {
          const feature = (await response.clone().json()).features?.[0]
          if (feature) globalThis.roadResponses.push({ submitted: url.searchParams.get('lonlats'), profile: url.searchParams.get('profile'),
            alternative: url.searchParams.get('alternativeidx'), nogos: url.searchParams.get('nogos'), m: feature.properties['track-length'],
            ferryEdges: (feature.properties.messages ?? []).filter((row) => typeof row[9] === 'string' && /(?:^| )route=ferry(?: |$)/.test(row[9]))
              .map((row) => ({to:[+row[0]/1e6, +row[1]/1e6], metres:+row[3], tags:row[9]})),
            coords: feature.geometry.coordinates.map((p) => p.slice(0, 2)) })
        }
        return response
      }
      if (url.hostname !== 'restapi.amap.com' || url.pathname !== '/v5/direction/bicycling') return fetch(input, options)
      const measurement = {}
      globalThis.routeReviewMeasures.push(measurement)
      const response = await fetch(input, options)
      const data = await response.clone().json()
      measurement.code = String(data.infocode)
      measurement.routes = data.route?.paths?.map((p) => ({ metres: Number(p.distance), steps: p.steps?.length }))
      return response
    }
  }, {ferryTest, randomTest})
  await win.locator('select').filter({ has: win.locator('option[value="cycle-main"]') }).first().selectOption('cycle-main')
  await win.locator('select').filter({ has: win.locator('option[value="cyclosm"]') }).first().selectOption(onlyCase === 'beijing' ? 'osm' : 'cyclosm')
  for (const test of cases) await testCase(app, win, test)
} finally {
  try {
    if (app) await app.close()
  } finally {
    // Remove only the mkdtemp directory created by this run.
    const actual = fs.realpathSync(temp), tempRoot = fs.realpathSync(os.tmpdir())
    assert(path.dirname(actual).toLowerCase() === tempRoot.toLowerCase() && path.basename(actual).startsWith(tempPrefix))
    fs.rmSync(actual, { force: true, recursive: true, maxRetries: 8, retryDelay: 250 })
  }
}
