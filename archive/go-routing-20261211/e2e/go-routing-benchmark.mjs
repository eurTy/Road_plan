// node e2e/go-routing-benchmark.mjs <recorded-results.json|line.geojson> <report.json> [both|electron|go] [rounds]
// Replays the recorded road shape with explicitly synthetic access tags and a fixed loopback delay.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright-core'

const [input, output, selection = 'both', roundsText = '3'] = process.argv.slice(2)
const rounds = Number(roundsText)
assert(input && output && ['both', 'electron', 'go'].includes(selection) && Number.isInteger(rounds) && rounds > 0 && rounds <= 20,
  'Specify recorded-results.json, report.json, engine (both/electron/go) and optional rounds (1…20)')
const root = fileURLToPath(new URL('../', import.meta.url))
const workerFile = path.join(root, 'dist/engine', process.platform === 'win32' ? 'roadplan-router.exe' : 'roadplan-router')
const archive = await fs.readFile(input)
const hash = (value) => createHash('sha256').update(value).digest('hex')
const captured = JSON.parse(archive)
const coords = captured.legs?.[0]?.result?.coordinates ?? captured.features?.find((f) => f.geometry?.type === 'LineString')?.geometry.coordinates
  ?? captured.geometry?.coordinates ?? captured.coordinates
assert(Array.isArray(coords) && coords.length >= 90 && coords.every((p) => Array.isArray(p) && p.length >= 2 && p.slice(0, 2).every(Number.isFinite)),
  'The fixture requires a captured, continuous road shape with at least 90 vertices')
const xy = (point) => point.slice(0, 2)
const metres = (a, b) => {
  const rad = Math.PI / 180
  const h = Math.sin((a[1] - b[1]) * rad / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin((a[0] - b[0]) * rad / 2) ** 2
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)))
}
const cumulative = [0]
for (let i = 1; i < coords.length; i++) cumulative.push(cumulative.at(-1) + metres(coords[i - 1], coords[i]))
const indexAt = (distanceM) => Math.max(0, cumulative.findIndex((d) => d >= distanceM))
const sampleM = Math.min(28000, cumulative.at(-1) * 0.75)
const sampleStart = Math.min(300, cumulative.at(-1) * 0.02)
const stops = Array.from({ length: 7 }, (_, i) => xy(coords[indexAt(sampleStart + i * sampleM / 6)]))
assert.equal(new Set(stops.map(JSON.stringify)).size, stops.length)
const mode = 'cycle-main'
const record = {
  generatedAt: new Date().toISOString(), archive: path.basename(input), archiveSha256: hash(archive),
  applicationSha256: hash(await fs.readFile(path.join(root, 'out/main/index.js'))),
  workerSha256: await fs.readFile(workerFile).then(hash).catch(() => null), platform: process.platform + '-' + process.arch,
  mode, rounds, coordinatesInArchive: coords.length, orderedStops: stops, engines: {},
  measurement: 'Renderer preload → production Electron main → loopback BRouter-shaped HTTP reply. Access tags and RTT are controlled fixtures. No external basemap, BRouter or AMap requests.'
}
const rounded = (n) => Math.round(n * 10) / 10
const median = (values) => {
  const v = [...values].sort((a, b) => a - b), m = Math.floor(v.length / 2)
  return rounded(v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2)
}
const flush = async () => {
  await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true })
  await fs.writeFile(output, JSON.stringify(record, null, 2))
}

const responseCache = new Map()
function reply(lonlats) {
  if (responseCache.has(lonlats)) return responseCache.get(lonlats)
  const points = lonlats.split('|').map((p) => p.split(',').slice(0, 2).map(Number))
  assert(points.length >= 2 && points.every((p) => p.length === 2 && p.every(Number.isFinite)))
  const indices = points.map((point) => {
    let closest = 0, gap = Infinity
    for (let i = 0; i < coords.length; i++) {
      const value = metres(point, coords[i])
      if (value < gap) { gap = value; closest = i }
    }
    return closest
  })
  const line = [coords[indices[0]]]
  for (let i = 1; i < indices.length; i++) {
    const from = indices[i - 1], to = indices[i], step = Math.sign(to - from)
    if (step) for (let j = from + step; j !== to + step; j += step) line.push(coords[j])
  }
  const messages = [['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags']]
  let distance = 0
  for (let i = 1; i < line.length; i++) {
    const [x, y, z] = line[i], d = metres(line[i - 1], line[i]); distance += d
    messages.push([Math.round(x * 1e6), Math.round(y * 1e6), Math.round(z ?? 0), Math.round(d),
      1000, 0, 0, 0, 0, 'highway=secondary bicycle=yes'].map(String))
  }
  const payload = JSON.stringify({ type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { messages, 'track-length': String(Math.round(distance)) }, geometry: { type: 'LineString', coordinates: line } },
    ...points.map((p) => ({ type: 'Feature', properties: { type: 'via' }, geometry: { type: 'Point', coordinates: p } }))
  ] })
  responseCache.set(lonlats, payload)
  return payload
}

function newStage(delayMs) { return { delayMs, requests: 0, active: 0, peak: 0, aborted: 0, userAgents: [], http: [] } }
let stage = newStage(0)
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (req.method !== 'GET' || url.hostname !== '127.0.0.1' || url.pathname !== '/brouter' || !url.searchParams.has('lonlats')) {
    res.writeHead(404); res.end(); return
  }
  const current = stage
  current.requests++; current.active++; current.peak = Math.max(current.peak, current.active)
  const started = performance.now()
  const request = { waypointCount: url.searchParams.get('lonlats').split('|').length, serviceMs: null, aborted: false }
  current.http.push(request)
  const agent = req.headers['user-agent'] || ''
  if (!current.userAgents.includes(agent)) current.userAgents.push(agent)
  const timer = setTimeout(() => {
    if (res.destroyed) return
    try {
      const payload = reply(url.searchParams.get('lonlats'))
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(payload)
    } catch { res.writeHead(400); res.end() }
  }, current.delayMs)
  res.once('close', () => {
    clearTimeout(timer); current.active--; request.serviceMs = rounded(performance.now() - started)
    request.aborted = !res.writableFinished
    if (request.aborted) current.aborted++
  })
})
// This endpoint also acts as a rejecting proxy for any incidental non-loopback service.
server.on('connect', (_req, socket) => { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n') })
await new Promise((resolve, reject) => { server.on('error', reject); server.listen(0, '127.0.0.1', resolve) })
const origin = 'http://127.0.0.1:' + server.address().port

async function measure(page, groups, key) {
  const raw = await page.evaluate(async ({ groups, mode, key }) => {
    const start = performance.now()
    const items = await Promise.all(groups.map(async (points, i) => {
      const t = performance.now()
      const route = await window.roadplan.computeRoute(points, mode, { requestKey: key + i })
      return { ipcMs: performance.now() - t, route }
    }))
    return { items, batchMs: performance.now() - start }
  }, { groups, mode, key })
  const legs = raw.items.map(({ ipcMs, route }, i) => {
    assert.equal(route.source, 'online-brouter', JSON.stringify({ key, source: route.source, warning: route.warning }))
    assert(!route.aborted && route.coordinates.length > 2 && route.parts?.every((p) => p.source === 'online-brouter'))
    let last = -1
    for (const p of groups[i]) {
      const next = route.coordinates.findIndex((c, n) => n > last && metres(c, p) <= 1)
      assert(next > last, key + ': prescribed waypoint lost/reordered'); last = next
    }
    return { source: route.source, distanceM: route.distanceM, vertices: route.coordinates.length,
      orderedWaypoints: groups[i].length, sha256: hash(JSON.stringify(route.coordinates)), ipcMs: rounded(ipcMs) }
  })
  return { batchMs: rounded(raw.batchMs), legs, network: { ...stage } }
}
const waitUntil = async (condition, label, timeout = 5000) => {
  const start = performance.now()
  while (!(await condition())) { assert(performance.now() - start < timeout, label); await sleep(15) }
}

async function dragAndCancel(page) {
  const source = () => page.evaluate(async () => (await window.__roadplanMap.getSource('planner-route').getData()).features)
  const result = {}
  const from = stops[0], to = stops[1]
  stage = newStage(15)
  // Center each click independently so the search bar and markers cannot occlude it.
  for (const [i, p] of [from, to].entries()) {
    const at = await page.evaluate((c) => {
      const m = window.__roadplanMap; m.jumpTo({ center: c, zoom: 14 }); const b = m.getCanvas().getBoundingClientRect()
      if (document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) !== m.getCanvas()) throw Error('Map center is covered')
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
    }, p)
    if (i === 0) await page.mouse.dblclick(at.x, at.y)
    else await page.mouse.click(at.x, at.y)
    await page.waitForFunction((count) => document.querySelectorAll('[data-waypoint-id]').length === count, i + 1)
  }
  await waitUntil(async () => (await source()).some((f) =>
    !f.properties.isPending && !f.properties.isDirectFallback && f.geometry.coordinates.length > 2), 'Committed road missing before drag', 10000)
  const before = await source(), road = before.find((f) => f.geometry.coordinates.length > 2).geometry.coordinates
  const center = road[Math.floor(road.length / 2)]
  await page.evaluate((p) => window.__roadplanMap.jumpTo({ center: p, zoom: 16 }), center)
  const view = await page.waitForFunction((p) => {
    const m = window.__roadplanMap, pixel = m.project(p), b = m.getCanvas().getBoundingClientRect()
    const x = b.left + pixel.x, y = b.top + pixel.y
    return document.elementFromPoint(x, y) === m.getCanvas() && m.queryRenderedFeatures(pixel, { layers: ['planner-route-line'] }).length ? { x, y } : null
  }, center)
  const hit = await view.jsonValue()
  stage = newStage(2300)
  await page.mouse.move(hit.x, hit.y); await page.mouse.down()
  try {
    await page.mouse.move(hit.x + 35, hit.y + 24, { steps: 4 })
    await page.locator('[data-bending=true]').waitFor()
    await waitUntil(() => stage.active > 0, 'Pointer drag must start an actual slow routing HTTP request')
    const inFlight = stage.http.filter((r) => r.serviceMs === null)
    const start = performance.now()
    await page.keyboard.press('Escape')
    await waitUntil(() => page.evaluate(async () => !document.querySelector('[data-bending=true]') &&
      !(await window.__roadplanMap.getSource('planner-preview').getData()).features.length), 'Canceled preview still drawn')
    result.clearPreviewMs = rounded(performance.now() - start)
    await waitUntil(() => stage.active === 0, 'Canceled preview did not release its HTTP requests', 3500)
    result.releaseNetworkMs = rounded(performance.now() - start)
    result.requestsInFlightAtEscape = inFlight.length
    result.underlyingRequestsAborted = inFlight.length > 0 && inFlight.every((r) => r.aborted)
    assert(result.underlyingRequestsAborted, 'Escape must abort every HTTP request still in flight for the preview')
  } finally { await page.mouse.up() }
  assert.deepEqual(await source(), before, 'Escape changed the committed route')
  assert.equal(await page.locator('[data-waypoint-id]').count(), 2)
  result.network = { ...stage }
  result.committedGeometryUnchanged = true; result.waypointsAfterCancel = 2
  stage = newStage(15)
  result.nextLeg = await measure(page, [[stops[1], stops[2]]], 'after-cancel')
  return result
}

async function cancelOneCaller(page, engine, expected) {
  stage = newStage(600)
  const points = [stops[1], stops[5]]
  await page.evaluate(({ mode, points }) => {
    window.benchSharedCalls = Promise.all(['drop-one', 'keep-one'].map((requestKey) =>
      window.roadplan.computeRoute(points, mode, { requestKey })))
  }, { mode, points })
  await waitUntil(() => stage.active > 0, 'Shared graph request did not start')
  // Leave time for both IPC handlers to join the in-flight solve before dropping one consumer.
  await sleep(50)
  await page.evaluate(() => window.roadplan.cancelRoute('drop-one'))
  const [canceled, retained] = await page.evaluate(() => window.benchSharedCalls)
  assert(canceled.aborted && !canceled.coordinates.length, 'Canceled consumer published a stale route')
  assert.equal(retained.source, expected.source)
  assert.equal(retained.distanceM, expected.distanceM)
  assert.equal(hash(JSON.stringify(retained.coordinates)), expected.sha256, 'Canceling one consumer changed its neighbor')
  if (engine === 'go') {
    assert.equal(stage.requests, 1)
    assert.equal(stage.aborted, 0, 'Another consumer still needed the shared upstream request')
  }
  return { canceledVertices: canceled.coordinates.length, retainedDistanceM: retained.distanceM,
    retainedVertices: retained.coordinates.length, geometryUnchanged: true, network: { ...stage } }
}

async function run(engine) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'roadplan-e2e-ud-go-bench-'))
  const env = { ...process.env, ROADPLAN_ENGINE: engine, ROADPLAN_BROUTER_URL: origin + '/brouter',
    ROADPLAN_ALLOW_MULTI_INSTANCE: '1', ROADPLAN_HIDDEN_FIXTURE: '1', AMAP_WEB_SERVICE_KEY: '',
    ELECTRON_RENDERER_URL: pathToFileURL(path.join(root, 'out/renderer/index.html')).href,
    HTTP_PROXY: origin, HTTPS_PROXY: origin, NO_PROXY: '127.0.0.1,localhost' }
  let app
  try {
    app = await electron.launch({ args: [path.join(root, 'out/main/index.js'), '--roadplan-hidden-fixture', '--proxy-server=' + origin,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', '--user-data-dir=' + profile], env })
    const page = await app.firstWindow(); page.setDefaultTimeout(12000)
    await app.evaluate(({ app, BrowserWindow, net }, { profile, origin }) => {
      if (app.getPath('userData') !== profile || BrowserWindow.getAllWindows().some((w) => w.isVisible() || w.isFocusable())) throw Error('Unisolated benchmark window')
      const real = net.fetch.bind(net); globalThis.benchElectronGraph = 0
      net.fetch = (input, options) => {
        const url = new URL(String(input))
        if (url.origin !== origin) return Promise.resolve(new Response(null, { status: 503 }))
        if (url.pathname === '/brouter') globalThis.benchElectronGraph++
        return real(input, options)
      }
    }, { profile, origin })
    await app.context().route(/^https?:\/\//, (r) => r.fulfill({ status: 204 }))
    await page.waitForFunction(() => window.roadplan && window.__roadplanMap?.getSource('planner-route'))
    // The GPKG must be opened before production IPC allows online routing.
    await page.evaluate(() => window.roadplan.openDefaultProject())
    const results = record.engines[engine] = { scenarios: {}, drag: null }
    const status = () => page.evaluate(async () => {
      const { routingBackend, workerStats } = await window.roadplan.getBRouterStatus()
      return { routingBackend, workerStats }
    })
    results.engineBefore = await status()
    assert.equal(results.engineBefore.routingBackend, engine, 'Actual routing backend did not match selection')
    for (const [label, delay] of [['fast', 20], ['slow', 300]]) {
      for (const [name, groups] of [['single', [[stops[0], stops.at(-1)]]], ['seven-stops', [stops]],
          ['six-concurrent-legs', stops.slice(1).map((p, i) => [stops[i], p])],
          ['six-identical', Array.from({ length: 6 }, () => [stops[1], stops[5]])]]) {
        const samples = []
        stage = newStage(delay)
        const warmup = await measure(page, groups, [engine, label, name, 'warmup'].join('-'))
        for (let i = 0; i < rounds; i++) {
          stage = newStage(delay)
          const sample = await measure(page, groups, [engine, label, name, i].join('-'))
          samples.push(sample)
          results.scenarios[label + '-' + name] = { warmup, samples }
          if (name === 'six-identical') {
            assert.equal(new Set(sample.legs.map((l) => l.sha256)).size, 1, 'Concurrent identical inputs returned different routes')
            assert.equal(sample.network.requests, engine === 'go' ? 1 : 6, 'Concurrent equivalent IPC calls did not produce the expected upstream requests')
          }
        }
        results.scenarios[label + '-' + name] = { warmup, medianBatchMs: median(samples.map((s) => s.batchMs)), samples }
        console.log(engine, label, name, results.scenarios[label + '-' + name].medianBatchMs + 'ms')
        await flush()
      }
    }
    results.cancelOneCaller = await cancelOneCaller(page, engine, results.scenarios['slow-six-identical'].samples[0].legs[0])
    results.drag = await dragAndCancel(page)
    results.engineAfter = await status()
    results.electronGraphRequests = await app.evaluate(() => globalThis.benchElectronGraph)
    assert.equal(results.electronGraphRequests === 0, engine === 'go', 'The requested transport was not used')
    if (engine === 'go') {
      assert(results.engineAfter.workerStats?.graphsDecoded > 0 && results.engineAfter.workerStats?.merged >= 5)
      assert.equal(results.engineAfter.workerStats?.amapRequests, 0, 'External AMap services must stay unused')
    }
    await flush()
  } finally {
    if (app) await app.close()
    if (path.dirname(path.resolve(profile)) === path.resolve(os.tmpdir()) && path.basename(profile).startsWith('roadplan-e2e-ud-go-bench-'))
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  }
}
try {
  for (const engine of selection === 'both' ? ['electron', 'go'] : [selection]) await run(engine)
  if (selection === 'both') {
    record.comparison = {}
    for (const [key, first] of Object.entries(record.engines.electron.scenarios)) {
      const second = record.engines.go.scenarios[key]
      const signature = (sample) => sample.legs.map(({ ipcMs, ...leg }) => leg)
      const expected = signature(first.samples[0])
      for (const sample of [...first.samples, ...second.samples]) assert.deepEqual(signature(sample), expected, key + ': route parity failed')
      record.comparison[key] = { electronMs: first.medianBatchMs, goMs: second.medianBatchMs,
        goMinusElectronMs: rounded(second.medianBatchMs - first.medianBatchMs), geometryAndStopsIdentical: true }
    }
  }
  await flush()
} catch (error) {
  record.failure = String(error.stack ?? error); await flush(); throw error
} finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) }
