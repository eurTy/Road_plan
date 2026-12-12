import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import gcoord from 'gcoord'
import { _electron as electron } from 'playwright-core'
import { PbfWriter } from 'pbf'

const [exe, reportFile] = process.argv.slice(2)
assert(exe, 'Usage: node e2e/brouter-delta-integrations.e2e.mjs <staged.exe|electron.exe> [report.json]')
const unpackaged = path.basename(exe).toLowerCase() === 'electron.exe'
const root = fs.realpathSync(os.tmpdir())
const profile = fs.mkdtempSync(path.join(root, 'roadplan-e2e-ud-'))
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
  delete env.ROADPLAN_BROUTER_URL
  if (unpackaged) env.ROADPLAN_HIDDEN_FIXTURE = '1'
  const entry = unpackaged ? [path.resolve('out/main/index.js'), '--roadplan-hidden-fixture'] : []
  app = await electron.launch({ executablePath: path.resolve(exe), env,
    args: [...entry, `--user-data-dir=${profile}`, '--proxy-server=http://127.0.0.1:1'] })
  await app.evaluate(({ net, session }, { fakeKey, missingPoints }) => {
    const state = globalThis.integrationFixture = { calls: [], defaultFetches: 0, tiles: {}, line: [], gcjLine: [], publicStatus: 200 }
    const profiles = new Set()
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, respond) =>
      respond({ cancel: new URL(request.url).hostname !== '127.0.0.1' }))
    globalThis.fetch = async () => { state.defaultFetches++; throw new Error('Outbound test traffic denied') }

    const requestPoint = (url, name) => url.searchParams.get(name).split(',').map(Number)
    const distance = (a, b) => Math.hypot((a[0] - b[0]) * Math.cos(a[1] * Math.PI / 180), a[1] - b[1]) * 111_132
    const near = (point, line) => line.reduce((closest, candidate, i) => {
      return distance(point, candidate) < distance(point, line[closest]) ? i : closest
    }, 0)
    function between(points, line) {
      if (!line.length) return []
      const [first, last] = [near(points[0], line), near(points.at(-1), line)]
      if (distance(points[0], line[first]) > 200 || distance(points.at(-1), line[last]) > 200) return []
      return first <= last ? line.slice(first, last + 1) : line.slice(last, first + 1).reverse()
    }
    function onlineRoute(url) {
      const points = url.searchParams.get('lonlats').split('|').map((point) => point.split(',').map(Number))
      const start = [...points[0], 0], end = [...points.at(-1), 0]
      const corridor = between(points, state.line)
      const coordinates = [start, ...corridor, end].filter((point, i, list) => !i || distance(point, list[i - 1]) > 0.1)
      const messages = [['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags']]
      let trackLength = 0
      for (let i = 1; i < coordinates.length; i++) {
        const [lon, lat, elevation] = coordinates[i]
        const length = distance(coordinates[i], coordinates[i - 1])
        trackLength += length
        const bridge = i >= coordinates.length * 0.4 && i <= coordinates.length * 0.6
        const tags = bridge ? 'highway=primary oneway=yes lanes=3 bridge=yes surface=asphalt' : 'highway=primary oneway=yes lanes=3 surface=asphalt'
        messages.push([Math.round(lon * 1e6), Math.round(lat * 1e6), elevation, length, 1000, 0, 0, 0, 0, tags])
      }
      return Response.json({ type: 'FeatureCollection', features: [
        { type: 'Feature', properties: { 'track-length': trackLength, messages }, geometry: { type: 'LineString', coordinates } },
        ...points.map((point) => ({ type: 'Feature', properties: { type: 'via' }, geometry: { type: 'Point', coordinates: point } }))
      ] })
    }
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
        const a = requestPoint(url, 'origin'), b = requestPoint(url, 'destination')
        const isMissingRoute = distance(a, missingPoints[0]) < 1500 && distance(b, missingPoints[1]) < 1500
        state.calls.push({ type: 'amap', acceptsConfiguredKey: url.searchParams.get('key') === fakeKey, isMissingRoute })
        const geometry = [a, ...between([a, b], state.gcjLine), b]
        const length = Math.round(geometry.slice(1).reduce((m, p, i) => m + distance(p, geometry[i]), 0))
        return Response.json({ status: '1', count: '1', route: { paths: [{ distance: length, steps: [{ polyline: geometry.join(';') }] }] } })
      }
      if (url.hostname === 'brouter.de' && url.pathname.endsWith('.rd5')) {
        state.calls.push({ type: 'rd5' })
        return new Response('missing tile in fixture', { status: 503 })
      }
      if (url.hostname === 'brouter.de' && /^\/brouter\/profile\/[^/]+$/.test(url.pathname) && options?.method === 'POST') {
        const profileid = url.pathname.split('/').at(-1)
        const digestMatches = profileid === `custom_${process.getBuiltinModule('node:crypto').createHash('sha256').update(options.body).digest('hex')}`
        state.calls.push({ type: 'brf', digestMatches })
        profiles.add(profileid)
        return Response.json({ profileid })
      }
      if (url.hostname === 'brouter.de' && url.pathname === '/brouter') {
        const usedUploadedProfile = profiles.has(url.searchParams.get('profile'))
        state.calls.push({ type: 'online', usedUploadedProfile, status: state.publicStatus })
        if (state.publicStatus === 403) return new Response('fixture rate limit', { status: 403, headers: { 'Retry-After': '120' } })
        if (!usedUploadedProfile) return new Response('fixture requires an uploaded script', { status: 400 })
        return onlineRoute(url)
      }
      state.calls.push({ type: 'unexpected', origin: url.origin, path: url.pathname })
      throw new Error('Outbound test traffic denied')
    }
  }, { fakeKey: mockKey, missingPoints })

  const win = await app.firstWindow()
  await win.waitForFunction(() => Boolean(window.roadplan?.getLocalRoutingStatus))
  await win.evaluate(() => window.roadplan.openDefaultProject())
  const compute = (points, mode, options) => win.evaluate(({ points, mode, options }) =>
    window.roadplan.computeRoute(points, mode, options), { points, mode, options })
  const network = () => app.evaluate(() => ({ calls: globalThis.integrationFixture.calls, defaultFetches: globalThis.integrationFixture.defaultFetches }))

  await win.getByRole('button', { name: '算路与缓存', exact: true }).click()
  const logs = win.getByTestId('routing-logs')
  const check = logs.getByTestId('routing-log-entry').filter({ hasText: '启动检测' })
  await check.waitFor({ timeout: 10000 })
  assert.match(await check.innerText(), /HTTP 200/)
  await check.locator('summary').click()
  assert.match(await check.innerText(), /cycling-distance\.brf .*cycling-main-road\.brf/)
  assert(!((await logs.textContent()).includes(mockKey)))
  await win.getByRole('dialog').getByRole('button', { name: '关闭弹窗', exact: true }).click()
  const startup = (await network()).calls
  assert.deepEqual(startup.map(c => c.type), ['brf', 'online', 'brf'])
  assert(startup.filter(c => c.type === 'brf').every(c => c.digestMatches))
  await win.evaluate(() => window.roadplan.openDefaultProject())
  const local = await compute(reviewPoints, 'cycle-shortest', { requestKey: 'local-only', onlineFallback: 'never' })
  assert.equal(local.source, 'local-brouter')
  const tiles = labeledTiles(local.coordinates)
  const gcjLine = local.coordinates.map(([lon, lat]) => gcoord.transform([lon, lat], gcoord.WGS84, gcoord.GCJ02))
  await app.evaluate((_electron, state) => Object.assign(globalThis.integrationFixture, state), { tiles, gcjLine, line: local.coordinates })
  const reviewed = await compute(reviewPoints, 'cycle-main', { requestKey: 'amap-local-review', preferLocal: true, amapReviewKey: mockKey })
  const withKey = (await network()).calls.slice(startup.length)
  const nationalTiles = withKey.filter(({ type }) => type === 'national-road-tile')
  assert(withKey.some(({ type }) => type === 'tilejson'))
  assert(nationalTiles.some(({ hasLabel }) => hasLabel))
  assert(withKey.filter(({ type }) => type === 'amap').length > 0, JSON.stringify({ calls: withKey, risks: reviewed.risks }))
  assert(withKey.filter(({ type }) => type === 'amap').every(({ acceptsConfiguredKey }) => acceptsConfiguredKey))
  const reviewStatuses = ({ review }) => (review ? [review, ...review.otherSections ?? []] : [])
    .map(({ reason, amapCheck }) => [reason, amapCheck?.status])
  const outcomes = reviewStatuses(reviewed)
  assert(outcomes.some(([, status]) => status === 'corroborated' || status === 'detour' || status === 'uncertain'), JSON.stringify(outcomes))
  assert.equal(reviewed.source, 'local-brouter')
  assert(!withKey.some(({ type }) => ['online', 'brf', 'rd5'].includes(type)))

  // Use the same synthetic bridge in a different, uncached Chinese tile for the public branch.
  const shift = ([lon, lat, ...z]) => [lon - 5, lat + 5, ...z]
  const coldPoints = reviewPoints.map(shift)
  const coldLine = local.coordinates.map(shift)
  await app.evaluate((_electron, state) => Object.assign(globalThis.integrationFixture, state), {
    line: coldLine, gcjLine: coldLine.map(([x,y]) => gcoord.transform([x,y], gcoord.WGS84, gcoord.GCJ02)),
    tiles: labeledTiles(coldLine)
  })
  const online = await compute(coldPoints, 'cycle-main', { requestKey: 'amap-online-review', amapReviewKey: mockKey })
  const onlineLog = (await network()).calls.slice(startup.length + withKey.length)
  assert.equal(online.source, 'online-brouter', JSON.stringify({ calls: onlineLog, warning: online.warning }))
  assert(!onlineLog.some(({ type }) => type === 'brf'), 'Startup uploads must be reused')
  assert(onlineLog.filter(({ type }) => type === 'online').every(({ usedUploadedProfile }) => usedUploadedProfile))
  assert(!onlineLog.some(({ type }) => type === 'rd5'))
  assert(onlineLog.filter(({ type }) => type === 'online').length <= 6)
  assert(onlineLog.some(({ type }) => type === 'amap'), JSON.stringify(onlineLog))
  const onlineOutcomes = reviewStatuses(online)
  assert(onlineOutcomes.some(([reason, status]) => reason === 'carriageway' && status === 'corroborated'), JSON.stringify(onlineOutcomes))

  const beforeRepeat = (await network()).calls.length
  const repeated = await compute(coldPoints, 'cycle-main', { requestKey: 'reuse-upload', amapReviewKey: mockKey })
  const repeatLog = (await network()).calls.slice(beforeRepeat)
  assert.equal(repeated.source, 'online-brouter')
  assert(!repeatLog.some(({ type }) => type === 'brf' || type === 'rd5'), JSON.stringify(repeatLog))

  await app.evaluate(() => { globalThis.integrationFixture.publicStatus = 403 })
  const before403 = (await network()).calls.length
  const rejected = await compute(coldPoints, 'cycle-main', { requestKey: 'public-403', amapReviewKey: mockKey })
  const rejectedLog = (await network()).calls.slice(before403)
  assert.equal(rejected.source, 'amap-cycling')
  assert(rejectedLog.some(({ type }) => type === 'rd5'))
  assert(rejectedLog.some(({ type, status }) => type === 'online' && status === 403))
  const beforeCooldown = (await network()).calls.length
  const cooldown = await compute(reviewPoints, 'cycle-main', { requestKey: 'public-cooldown', amapReviewKey: mockKey })
  const cooldownLog = (await network()).calls.slice(beforeCooldown)
  assert.equal(cooldown.source, 'local-brouter')
  assert(!cooldownLog.some(({ type }) => type === 'brf' || type === 'online' || type === 'rd5'), JSON.stringify(cooldownLog))

  const beforeFailure = (await network()).calls.length
  const rd5Failure = await compute(missingPoints, 'cycle-main', { requestKey: 'rd5-failure', amapReviewKey: mockKey })
  const final = await network()
  const fallbackLog = final.calls.slice(beforeFailure)
  assert.equal(rd5Failure.source, 'amap-cycling', JSON.stringify({ calls: fallbackLog, warning: rd5Failure.warning }))
  assert(fallbackLog.some(({ type }) => type === 'rd5'))
  assert(fallbackLog.some(({ type, isMissingRoute }) => type === 'amap' && isMissingRoute))
  assert(final.calls.filter(({ type }) => type === 'amap').every(({ acceptsConfiguredKey }) => acceptsConfiguredKey))
  assert.equal(final.defaultFetches, 0)
  assert(!final.calls.some(({ type }) => type === 'unexpected'))
  const report = { providersMocked: true, externalRequests: 0,
    nationalRoad: { tilejsonCalls: withKey.filter(({ type }) => type === 'tilejson').length,
      tileCalls: nationalTiles.length, fixtureLabelTiles: nationalTiles.filter(({ hasLabel }) => hasLabel).length,
      roadRefsOnSelectedRoute: [...new Set(reviewed.parts.flatMap(({ roadRef }) => roadRef ? [roadRef] : []))] },
    localRoad: { source: reviewed.source, distanceM: reviewed.distanceM, reviewCalls: withKey.filter(({ type }) => type === 'amap').length,
      reviewStatuses: outcomes, reviewedAlternatives: reviewed.review?.alternatives?.length ?? 0 },
    onlineRoad: { source: online.source, distanceM: online.distanceM, reviewStatuses: onlineOutcomes,
      reviewedAlternatives: online.review?.alternatives?.length ?? 0, serviceCalls: onlineLog },
    repeatedRoute: { source: repeated.source, serviceCalls: repeatLog },
    public403: { source: rejected.source, serviceCalls: rejectedLog },
    publicCooldown: { source: cooldown.source, serviceCalls: cooldownLog },
    mainlandMissingWithKey: { failedDownloadSource: rd5Failure.source, fallbackCalls: fallbackLog } }
  console.log(JSON.stringify(report, null, 2))
  if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n')
} finally {
  if (app) await app.close()
  assert.equal(path.dirname(fs.realpathSync(profile)), root)
  assert.match(path.basename(profile), /^roadplan-e2e-ud-[\w-]+$/)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
