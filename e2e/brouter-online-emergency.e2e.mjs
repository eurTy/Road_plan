import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright-core'

const [exe, ...args] = process.argv.slice(2)
assert(exe, 'Usage: node e2e/brouter-online-emergency.e2e.mjs <staged.exe> [--live] [--tiles <segments4>] [--report <file.json>]')
const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined
const live = args.includes('--live')
const reportFile = value('--report')
const tiles = value('--tiles')
const fixtureDirectory = tiles && path.resolve(tiles)
const tempRoot = fs.realpathSync(os.tmpdir())
const profile = fs.mkdtempSync(path.join(tempRoot, 'roadplan-emergency-e2e-'))
const berlin = [[13.36924, 52.52508], [13.37770, 52.51627]]
const helsinki = [[24.941, 60.1712], [24.952, 60.164]]
const crossTile = [[119.68927, 29.79302], [119.72698, 30.23915], [120.15681, 30.26062]]
const joinTiles = ['E115_N30.rd5', 'E120_N30.rd5']

let app
try {
  const env = { ...process.env, ROADPLAN_ALLOW_MULTI_INSTANCE: '1', AMAP_WEB_SERVICE_KEY: '' }
  delete env.ROADPLAN_HIDDEN_FIXTURE
  delete env.ELECTRON_RENDERER_URL
  app = await electron.launch({ executablePath: path.resolve(exe), args: [`--user-data-dir=${profile}`], env })
  await app.evaluate(({ net, session }, { live, fixtureDirectory, joinTiles }) => {
    const nodeFs = process.getBuiltinModule('node:fs')
    const nodePath = process.getBuiltinModule('node:path')
    const { Readable } = process.getBuiltinModule('node:stream')
    const fetch = net.fetch.bind(net)
    globalThis.emergencyTest = { scenario: 'skip', events: [], headers: [], liveRequests: 0 }
    const state = globalThis.emergencyTest
    const endpoint = (url) => url.hostname === 'valhalla1.openstreetmap.de' && url.pathname === '/route' ? 'valhalla' :
      url.hostname === 'routing.openstreetmap.de' && url.pathname.startsWith('/routed-bike/route/v1/') ? 'osrm' : undefined
    const publicHost = (details) => {
      const service = endpoint(new URL(details.url))
      return live && (service === 'valhalla' && state.scenario === 'skip' || service === 'osrm' && state.scenario === 'timeout')
    }
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      callback({ cancel: new URL(details.url).hostname !== '127.0.0.1' && !publicHost(details) })
    })
    session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['https://valhalla1.openstreetmap.de/*', 'https://routing.openstreetmap.de/*'] }, (details, callback) => {
      const keys = Object.fromEntries(Object.entries(details.requestHeaders).map(([name, value]) => [name.toLowerCase(), value]))
      state.headers.push({ service: endpoint(new URL(details.url)), agent: keys['user-agent'], clientId: keys['x-client-id'] })
      callback({ requestHeaders: details.requestHeaders })
    })

    const encode = (points) => {
      let lastLat = 0, lastLon = 0
      let shape = ''
      const add = (delta) => {
        let value = delta < 0 ? -delta * 2 - 1 : delta * 2
        while (value >= 32) {
          shape += String.fromCharCode((value % 32 | 32) + 63)
          value = Math.floor(value / 32)
        }
        shape += String.fromCharCode(value + 63)
      }
      for (const { lat, lon } of points) {
        const y = Math.round(lat * 1e6), x = Math.round(lon * 1e6)
        add(y - lastLat)
        add(x - lastLon)
        lastLat = y
        lastLon = x
      }
      return shape
    }

    net.fetch = async (address, options) => {
      const url = new URL(String(address))
      const service = endpoint(url)
      if (url.hostname === 'brouter.de' && url.pathname.startsWith('/brouter/segments4/')) {
        const tile = nodePath.posix.basename(url.pathname)
        state.events.push({ type: 'tile', tile, at: performance.now() })
        if (state.scenario === 'skip') {
          return new Promise((_, reject) => {
            const cancelled = () => {
              state.events.push({ type: 'tile-cancelled', tile, at: performance.now() })
              reject(options.signal.reason)
            }
            if (options.signal.aborted) cancelled()
            else options.signal.addEventListener('abort', cancelled, { once: true })
          })
        }
        if (state.scenario === 'timeout') throw new DOMException('模拟瓦片下载超时', 'TimeoutError')
        if (!fixtureDirectory || !joinTiles.includes(tile)) return new Response(null, { status: 404 })
        const file = nodePath.join(fixtureDirectory, tile)
        const length = nodeFs.statSync(file).size
        if (state.scenario === 'cross-drop' && tile === joinTiles[1]) {
          const body = new ReadableStream({
            start(controller) {
              const head = Buffer.alloc(4096)
              const fd = nodeFs.openSync(file, 'r')
              try { nodeFs.readSync(fd, head) } finally { nodeFs.closeSync(fd) }
              controller.enqueue(head)
              setTimeout(() => controller.error(new Error('模拟传输中断')), 100)
            }
          })
          return new Response(body, { headers: { 'content-length': String(length) } })
        }
        return new Response(Readable.toWeb(nodeFs.createReadStream(file)), { headers: { 'content-length': String(length) } })
      }
      if (!service) throw new Error('Unexpected outbound request in isolated routing acceptance')
      const event = { type: service, at: performance.now(), status: 0 }
      state.events.push(event)
      if (live && (service === 'valhalla' && state.scenario === 'skip' || service === 'osrm' && state.scenario === 'timeout')) {
        if (++state.liveRequests > 2) throw new Error('Unexpected public routing request')
        const response = await fetch(address, options)
        event.status = response.status
        event.httpHeadersMs = Math.round(performance.now() - event.at)
        return response
      }
      if (service === 'valhalla' && state.scenario === 'timeout') {
        event.status = 429
        return new Response(null, { status: 429 })
      }
      event.status = 200
      if (service === 'valhalla') {
        const { locations } = JSON.parse(options.body)
        const legs = locations.slice(1).map((point, i) => ({ shape: encode([locations[i], point]) }))
        return Response.json({ trip: { status: 0, legs } })
      }
      const coordinates = url.pathname.split('/').at(-1).split(';').map((point) => point.split(',').map(Number))
      return Response.json({ code: 'Ok', waypoints: coordinates.map((location) => ({ location })),
        routes: [{ geometry: { type: 'LineString', coordinates } }] })
    }
  }, { live, fixtureDirectory, joinTiles })

  const win = await app.firstWindow()
  await win.waitForFunction(() => Boolean(window.roadplan?.getLocalRoutingStatus))
  await win.evaluate(() => window.roadplan.openDefaultProject())
  const status = () => win.evaluate(() => window.roadplan.getLocalRoutingStatus())
  const network = () => app.evaluate(() => globalThis.emergencyTest)
  const scenario = (name) => app.evaluate((_electron, name) => { globalThis.emergencyTest.scenario = name }, name)
  const compute = (points, options) => win.evaluate(async ({ points, options }) => {
    const progress = []
    const stop = window.roadplan.onRouteProgress(options.requestKey, (stage, tile) => progress.push({ stage, tile }))
    try {
      const result = await window.roadplan.computeRoute(points, 'cycle-main', { climbPreference: 'flat', ...options })
      return { result, progress }
    } finally { stop() }
  }, { points, options })

  const routeSummary = (result, source, started) => {
    assert.equal(result.source, source, JSON.stringify({ warning: result.warning, routingIssue: result.routingIssue }))
    assert(result.coordinates.length >= 2 && result.distanceM > 700)
    assert(result.parts?.every((part) => part.source === source))
    return { source, elapsedMs: Math.round(performance.now() - started), distanceM: result.distanceM,
      geometryPoints: result.coordinates.length }
  }

  const pending = compute(berlin, { requestKey: 'skip-download' })
  const waitForTile = performance.now() + 10_000
  while (!(await network()).events.some(({ type }) => type === 'tile')) {
    assert(performance.now() < waitForTile, 'The isolated app did not request its first missing tile')
    await delay(25)
  }
  const startSkip = performance.now()
  assert.equal(await win.evaluate(() => window.roadplan.useOnlineRouting('skip-download')), true)
  const first = await pending
  const valhalla = routeSummary(first.result, 'online-valhalla', startSkip)
  assert(first.progress.some(({ tile }) => tile?.canUseOnline))
  assert.equal(first.progress.at(-1)?.stage, 'routing-online')
  assert.equal(first.result.auditIncomplete, true)

  await scenario('timeout')
  const startTimeout = performance.now()
  const second = await compute(helsinki, { requestKey: 'timeout-to-osrm' })
  const osrm = routeSummary(second.result, 'online-osrm', startTimeout)
  assert.equal(second.progress.at(-1)?.stage, 'routing-online')
  assert.equal(second.result.auditIncomplete, true)
  const { events, headers, liveRequests } = await network()
  assert.deepEqual(events.map(({ type }) => type), ['tile', 'tile-cancelled', 'valhalla', 'tile', 'valhalla', 'osrm'])
  const routeRequests = events.filter(({ type }) => type === 'valhalla' || type === 'osrm')
  const intervalsMs = routeRequests.slice(1).map(({ at }, i) => Math.round(at - routeRequests[i].at))
  assert(intervalsMs.every((gapMs) => gapMs >= 1000))
  assert.deepEqual(routeRequests.map(({ status }) => status), [200, 429, 200])
  assert.equal(liveRequests, live ? 2 : 0)
  if (live) {
    assert.deepEqual(headers.map(({ service }) => service), ['valhalla', 'osrm'])
    assert(headers.every(({ agent, clientId }) => /^RoadPlanStudio\/1\.0\.3\b/.test(agent) && clientId === 'roadplan-studio'))
  }
  const report = { livePublicRouting: live, liveRequests, valhalla, osrmAfterSimulated429: osrm,
    spacingMs: intervalsMs, providerStatuses: routeRequests.map(({ status }) => status), outgoingHeaders: headers }
  if (live) report.httpHeadersMs = routeRequests.filter(({ httpHeadersMs }) => httpHeadersMs !== undefined)
    .map(({ type, httpHeadersMs }) => ({ provider: type, ms: httpHeadersMs }))

  if (fixtureDirectory) {
    const dir = path.join(profile, 'brouter', 'segments4')
    await scenario('cross-drop')
    const disconnected = await compute(crossTile, { requestKey: 'cross-drop', onlineFallback: 'never' })
    assert.equal(disconnected.result.routingIssue?.code, 'outside-coverage')
    assert(fs.existsSync(path.join(dir, joinTiles[0])))
    assert(!fs.existsSync(path.join(dir, joinTiles[1])))
    assert(!fs.readdirSync(dir).some((file) => file.endsWith('.part')))
    await scenario('cross-retry')
    const startCross = performance.now()
    const joined = await compute(crossTile, { requestKey: 'cross-retry', onlineFallback: 'never' })
    const metrics = routeSummary(joined.result, 'local-brouter', startCross)
    const cached = (await status()).segments.cached
    assert.deepEqual(cached, joinTiles)
    const attempted = (await network()).events.filter(({ type }) => type === 'tile').slice(-3).map(({ tile }) => tile)
    assert.deepEqual(attempted, [joinTiles[0], joinTiles[1], joinTiles[1]])
    report.crossTile = { ...metrics, attempted, cached, partialFilesAfterDisconnect: 0 }
  }
  console.log(JSON.stringify(report, null, 2))
  if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n')
} finally {
  if (app) await app.close()
  assert.equal(path.dirname(fs.realpathSync(profile)), tempRoot)
  assert.match(path.basename(profile), /^roadplan-emergency-e2e-[\w-]+$/)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
