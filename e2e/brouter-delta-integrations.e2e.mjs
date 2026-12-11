import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import gcoord from 'gcoord'
import { _electron as electron } from 'playwright-core'
import { PbfWriter } from 'pbf'

const [exe, reportFile] = process.argv.slice(2)
assert(exe, 'Usage: node e2e/brouter-delta-integrations.e2e.mjs <staged.exe> [report.json]')
const root = fs.realpathSync(os.tmpdir())
const profile = fs.mkdtempSync(path.join(root, 'roadplan-delta-integrations-'))
const reviewPoints = [[119.506960, 26.155284], [119.497476, 26.273060]]
const missingPoints = [[116.380, 39.900], [116.400, 39.900]]
const mockKey = 'route-review-fixture-key'

function labeledTiles(coordinates) {
  const tiles = {}
  const extent = 4096
  function project([lon, lat], z) {
    return [(lon + 180) / 360 * 2 ** z, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * 2 ** z]
  }
  const zigzag = (value) => value < 0 ? -2 * value - 1 : 2 * value
  for (let zoom = 8; zoom <= 12; zoom++) {
    const [x, y] = project(coordinates[0], zoom).map(Math.floor)
    const points = coordinates.map((point) => project(point, zoom).map((v, i) => Math.round((v - [x, y][i]) * extent)))
      .filter((point, i, values) => i === 0 || point.some((value, axis) => value !== values[i - 1][axis]))
    const geometry = [9, ...points[0].map(zigzag), (points.length - 1) * 8 + 2]
    for (let i = 1; i < points.length; i++) {
      geometry.push(...points[i].map((value, axis) => zigzag(value - points[i - 1][axis])))
    }
    const tile = new PbfWriter()
    tile.writeMessage(3, (_, layer) => {
      layer.writeStringField(1, 'transportation_name')
      layer.writeMessage(2, (_, feature) => {
        feature.writeVarintField(1, 1)
        feature.writePackedVarint(2, [0, 0])
        feature.writeVarintField(3, 2)
        feature.writePackedVarint(4, geometry)
      })
      layer.writeStringField(3, 'ref')
      layer.writeMessage(4, (_, value) => value.writeStringField(1, 'G104'))
      layer.writeVarintField(5, extent)
      layer.writeVarintField(15, 2)
    })
    // The synthetic corridor fits the tile's buffered coordinates. The
    // same fixture is provided once per possible lookup zoom.
    tiles[`${zoom}/${x}/${y}`] = Buffer.from(tile.finish()).toString('base64')
  }
  return tiles
}

let app
try {
  const env = { ...process.env, ROADPLAN_ALLOW_MULTI_INSTANCE: '1', AMAP_WEB_SERVICE_KEY: '' }
  delete env.ROADPLAN_HIDDEN_FIXTURE
  delete env.ELECTRON_RENDERER_URL
  app = await electron.launch({ executablePath: path.resolve(exe), env,
    args: [`--user-data-dir=${profile}`, '--proxy-server=http://127.0.0.1:1'] })
  await app.evaluate(({ net, session }, fakeKey) => {
    const state = globalThis.integrationFixture = { calls: [], defaultFetches: 0, tiles: {}, gcjLine: [], tileMode: 'fail' }
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, respond) =>
      respond({ cancel: new URL(request.url).hostname !== '127.0.0.1' }))
    globalThis.fetch = async () => { state.defaultFetches++; throw new Error('Outbound test traffic denied') }

    function valhallaShape(points) {
      let previous = [0, 0], shape = ''
      for (const { lat, lon } of points) {
        const rounded = [lat, lon].map((value) => Math.round(value * 1e6))
        for (const [i, value] of rounded.entries()) {
          const delta = value - previous[i]
          let encoded = delta < 0 ? -2 * delta - 1 : 2 * delta
          while (encoded >= 32) {
            shape += String.fromCharCode(63 + 32 + (encoded % 32))
            encoded = Math.floor(encoded / 32)
          }
          shape += String.fromCharCode(63 + encoded)
        }
        previous = rounded
      }
      return shape
    }

    const requestPoint = (url, name) => url.searchParams.get(name).split(',').map(Number)
    const near = (point, line) => line.reduce((closest, candidate, i) => {
      const distance = (a) => Math.hypot(point[0] - a[0], point[1] - a[1])
      return distance(candidate) < distance(line[closest]) ? i : closest
    }, 0)
    net.fetch = async (address, options) => {
      const url = new URL(String(address))
      if (url.hostname === 'tiles.openfreemap.org') {
        if (url.pathname === '/planet') {
          state.calls.push({ type: 'tilejson' })
          return Response.json({ tiles: ['https://tiles.openfreemap.org/planet/fixture/{z}/{x}/{y}.pbf'] })
        }
        const tileName = url.pathname.match(/^\/planet\/fixture\/(\d+\/\d+\/\d+)\.pbf$/)?.[1]
        const data = state.tiles[tileName]
        state.calls.push({ type: 'national-road-tile', hasLabel: Boolean(data) })
        return new Response(Buffer.from(data ?? '', 'base64'))
      }
      if (url.hostname === 'restapi.amap.com' && url.pathname === '/v5/direction/bicycling') {
        state.calls.push({ type: 'amap', acceptsConfiguredKey: url.searchParams.get('key') === fakeKey })
        const a = requestPoint(url, 'origin'), b = requestPoint(url, 'destination')
        const first = near(a, state.gcjLine), last = near(b, state.gcjLine)
        const inside = first <= last ? state.gcjLine.slice(first, last + 1) : state.gcjLine.slice(last, first + 1).reverse()
        const geometry = [a, ...inside, b]
        const distance = Math.round(geometry.slice(1).reduce((m, p, index) =>
          m + Math.hypot((p[0] - geometry[index][0]) * Math.cos(p[1] * Math.PI / 180), p[1] - geometry[index][1]) * 111_132, 0))
        return Response.json({ status: '1', count: '1', route: { paths: [{ distance, steps: [{ polyline: geometry.join(';') }] }] } })
      }
      if (url.hostname === 'brouter.de' && url.pathname.endsWith('.rd5')) {
        state.calls.push({ type: 'rd5', mode: state.tileMode })
        if (state.tileMode === 'fail') return new Response('missing tile in fixture', { status: 503 })
        return new Promise((_, reject) => {
          const stop = () => reject(options.signal.reason)
          if (options.signal.aborted) stop()
          else options.signal.addEventListener('abort', stop, { once: true })
        })
      }
      if (url.hostname === 'valhalla1.openstreetmap.de' && url.pathname === '/route') {
        const { locations, costing } = JSON.parse(options.body)
        state.calls.push({ type: 'valhalla', mode: costing })
        return Response.json({ trip: { status: 0, legs: locations.slice(1).map((point, i) =>
          ({ shape: valhallaShape([locations[i], point]) })) } })
      }
      state.calls.push({ type: 'unexpected', origin: url.origin, path: url.pathname })
      throw new Error('Outbound test traffic denied')
    }
  }, mockKey)

  const win = await app.firstWindow()
  await win.waitForFunction(() => Boolean(window.roadplan?.getLocalRoutingStatus))
  await win.evaluate(() => window.roadplan.openDefaultProject())
  const compute = (points, mode, options) => win.evaluate(({ points, mode, options }) =>
    window.roadplan.computeRoute(points, mode, options), { points, mode, options })
  const network = () => app.evaluate(() => ({ calls: globalThis.integrationFixture.calls, defaultFetches: globalThis.integrationFixture.defaultFetches }))

  const local = await compute(reviewPoints, 'cycle-shortest', { requestKey: 'local-only', onlineFallback: 'never' })
  assert.equal(local.source, 'local-brouter')
  const tiles = labeledTiles(local.coordinates)
  const gcjLine = local.coordinates.map(([lon, lat]) => gcoord.transform([lon, lat], gcoord.WGS84, gcoord.GCJ02))
  await app.evaluate((_electron, { tiles, gcjLine }) => Object.assign(globalThis.integrationFixture, { tiles, gcjLine }), { tiles, gcjLine })
  const reviewed = await compute(reviewPoints, 'cycle-main', { requestKey: 'amap-review', amapReviewKey: mockKey })
  const withKey = (await network()).calls
  const nationalTiles = withKey.filter(({ type }) => type === 'national-road-tile')
  assert(withKey.some(({ type }) => type === 'tilejson'))
  assert(nationalTiles.some(({ hasLabel }) => hasLabel))
  assert(withKey.filter(({ type }) => type === 'amap').length > 0, JSON.stringify({ calls: withKey, risks: reviewed.risks }))
  assert(withKey.filter(({ type }) => type === 'amap').every(({ acceptsConfiguredKey }) => acceptsConfiguredKey))
  const reviews = reviewed.review ? [reviewed.review, ...reviewed.review.otherSections ?? []] : []
  const outcomes = reviews.map(({ reason, amapCheck }) => [reason, amapCheck?.status])
  assert(outcomes.some(([, status]) => status === 'corroborated' || status === 'detour' || status === 'uncertain'), JSON.stringify(outcomes))
  assert.equal(reviewed.source, 'local-brouter')

  const rd5Failure = await compute(missingPoints, 'cycle-main', { requestKey: 'rd5-failure', amapReviewKey: mockKey })
  assert.equal(rd5Failure.source, 'online-valhalla')
  await app.evaluate(() => { globalThis.integrationFixture.tileMode = 'wait' })
  const skipPending = compute(missingPoints, 'cycle-main', { requestKey: 'rd5-skip', amapReviewKey: mockKey })
  const limit = performance.now() + 6000
  while (!(await network()).calls.some(({ type, mode }) => type === 'rd5' && mode === 'wait')) {
    assert(performance.now() < limit, 'A pending mainland tile download never started')
    await delay(25)
  }
  assert.equal(await win.evaluate(() => window.roadplan.useOnlineRouting('rd5-skip')), true)
  const rd5Skipped = await skipPending
  assert.equal(rd5Skipped.source, 'online-valhalla')
  const final = await network()
  assert.deepEqual(final.calls.slice(withKey.length), [
    { type: 'rd5', mode: 'fail' }, { type: 'valhalla', mode: 'bicycle' },
    { type: 'rd5', mode: 'wait' }, { type: 'valhalla', mode: 'bicycle' }
  ])
  assert.equal(final.defaultFetches, 0)
  assert(!final.calls.some(({ type }) => type === 'unexpected'))
  const report = { providersMocked: true, externalRequests: 0,
    nationalRoad: { tilejsonCalls: withKey.filter(({ type }) => type === 'tilejson').length,
      tileCalls: nationalTiles.length, fixtureLabelTiles: nationalTiles.filter(({ hasLabel }) => hasLabel).length,
      roadRefsOnSelectedRoute: [...new Set(reviewed.parts.flatMap(({ roadRef }) => roadRef ? [roadRef] : []))] },
    localRoad: { source: reviewed.source, distanceM: reviewed.distanceM, reviewCalls: withKey.filter(({ type }) => type === 'amap').length,
      reviewStatuses: outcomes, reviewedAlternatives: reviewed.review?.alternatives?.length ?? 0 },
    mainlandMissingWithKey: { failedDownloadSource: rd5Failure.source, skippedDownloadSource: rd5Skipped.source,
      fallbackCalls: final.calls.slice(withKey.length) } }
  console.log(JSON.stringify(report, null, 2))
  if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n')
} finally {
  if (app) await app.close()
  assert.equal(path.dirname(fs.realpathSync(profile)), root)
  assert.match(path.basename(profile), /^roadplan-delta-integrations-[\w-]+$/)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
