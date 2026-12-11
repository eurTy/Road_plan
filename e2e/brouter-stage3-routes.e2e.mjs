import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { lineString, nearestPointOnLine } from '@turf/turf'
import { _electron as electron } from 'playwright-core'

const [executable, externalTileDirectory, reportFile, ...flags] = process.argv.slice(2)
assert(executable && externalTileDirectory && reportFile,
  'Usage: node e2e/brouter-stage3-routes.e2e.mjs <exe> <extra .rd5 directory> <report.json> [--expect-stage3] [--crossing-evidence] [--expect-stage3-delta] [--against-baseline <file.json>] [--slope-only] [--slope-fixtures <file.json>]')
const final = flags.includes('--expect-stage3')
const delta = flags.includes('--expect-stage3-delta')
const captureCrossings = flags.includes('--crossing-evidence') || delta
const baselineFlagIndex = flags.indexOf('--against-baseline')
const baselineRoutes = baselineFlagIndex > -1 ? JSON.parse(fs.readFileSync(flags[baselineFlagIndex + 1], 'utf8')).routes : []
const slopeOnly = flags.includes('--slope-only')
const root = fileURLToPath(new URL('../', import.meta.url))
const testSpec = fs.readFileSync(path.join(root, 'docs', 'analysis', 'RoadPlan-Studio-跨城多途经点实网复测.md'), 'utf8')
const coordinates = /## 复测坐标[\s\S]*?```text\r?\n([\s\S]*?)\r?\n```/.exec(testSpec)?.[1]
assert(coordinates, 'Historical waypoint list is missing')
const multi = coordinates.trim().split(/\r?\n\s*\r?\n/).map((test) => {
  const [label, line] = test.split(/\r?\n/)
  return { label, variant: '多点', points: line.split(' | ').map((p) => p.split(',').map(Number)) }
})
const pairs = [...new Map(multi.map(({ label, points }) => {
  const ends = [points[0], points.at(-1)]
  return [JSON.stringify(ends), { label: label.replace('隧道内指定点', '周边').replace('周边周边', '周边'), variant: '起终点', points: ends }]
})).values()]
const cases = [...pairs, ...multi]
assert.equal(cases.length, 11)
const eastSea = { label: '东海隧道两侧', variant: '追加风控', points: [[118.644674, 24.878072], [118.618064, 24.896949]] }
const slopeFixtureIndex = flags.indexOf('--slope-fixtures')
const slopeCases = slopeFixtureIndex >= 0 ? JSON.parse(fs.readFileSync(flags[slopeFixtureIndex + 1], 'utf8')) : [
  { label: '三明市区南向北', points: [[117.601, 26.224], [117.637, 26.276]] },
  { label: '三明市区南段', points: [[117.601, 26.224], [117.636, 26.257]] },
  { label: '福州市区', points: [[119.282, 26.107], [119.296, 26.112]] },
  { label: '厦门西南至岛内', points: [[118.0871593, 24.4596357], [118.1140308, 24.4983442]] }
]
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const tempRoot = fs.realpathSync(os.tmpdir())
const profile = fs.mkdtempSync(path.join(tempRoot, 'roadplan-stage3-e2e-'))
const userTiles = path.join(profile, 'brouter', 'segments4')
fs.mkdirSync(userTiles, { recursive: true })
fs.copyFileSync(path.join(externalTileDirectory, 'E110_N20.rd5'), path.join(userTiles, 'E110_N20.rd5'))
const resourceTiles = path.join(path.dirname(path.resolve(executable)), 'resources', 'routing-core', 'segments4')
const tileHashes = Object.fromEntries(['E110_N20.rd5', 'E115_N20.rd5', 'E115_N25.rd5'].map((name) =>
  [name, sha256(fs.readFileSync(path.join(name === 'E110_N20.rd5' ? userTiles : resourceTiles, name)))]))

const positionKey = ([lon, lat]) => `${Math.round(lon * 1e6)},${Math.round(lat * 1e6)}`
const edgeKey = (a, b) => `${positionKey(a)}>${positionKey(b)}`

function collectCrossingEvidence(route, responses) {
  const finalLine = route.coordinates
  const profiles = new Map()
  for (const { profile, startIndex, endIndex } of route.parts ?? []) {
    for (let i = startIndex + 1; i <= endIndex; i++) profiles.set(edgeKey(finalLine[i - 1], finalLine[i]), profile)
  }
  const traces = responses.map(({ profile, geometry, messages }) => {
    const edges = new Map()
    const keys = geometry.map(positionKey)
    let from = 0
    for (const [rawLon, rawLat, , distanceM, , , , , , tags] of messages.slice(1)) {
      if (!(Number(distanceM) > 0)) continue
      const to = keys.indexOf(`${rawLon},${rawLat}`, from + 1)
      if (to < 0) continue
      if (typeof tags === 'string' && tags) {
        for (let i = from + 1; i <= to; i++) edges.set(edgeKey(geometry[i - 1], geometry[i]), tags)
      }
      from = to
    }
    return { profile, edges, overlap: [...edges.keys()].filter((key) => profiles.has(key)).length }
  }).sort((a, b) => b.overlap - a.overlap)

  return (route.risks ?? []).filter(({ access }) => access).map((risk) => {
    const matchedTags = new Set()
    let matchedEdges = 0
    for (let i = 1; i < risk.coordinates.length; i++) {
      const key = edgeKey(risk.coordinates[i - 1], risk.coordinates[i])
      const preferred = traces.find((trace) => trace.profile === profiles.get(key) && trace.edges.has(key))
      const chosen = preferred ?? traces.find((trace) => trace.edges.has(key))
      if (chosen) {
        matchedEdges++
        matchedTags.add(chosen.edges.get(key))
      }
    }
    return {
      kind: risk.kind, access: risk.access, label: risk.label, distanceM: risk.distanceM,
      requiresExportReview: risk.requiresExportReview ?? false,
      start: risk.coordinates[0]?.slice(0, 2), end: risk.coordinates.at(-1)?.slice(0, 2),
      shape: risk.coordinates.map((point) => point.slice(0, 2)),
      matchedEdges, totalEdges: risk.coordinates.length - 1, wayTags: [...matchedTags]
    }
  })
}

function compareCrossingGeometry(baseline, route, currentRisks) {
  if (!baseline) return undefined
  const comparisonTargets = currentRisks.map(({ shape }) => lineString(shape))
  const trace = route.coordinates.length >= 2 ? lineString(route.coordinates) : undefined
  const within = (target, point) => nearestPointOnLine(target, point, { units: 'meters' }).properties.dist <= 4
  return baseline.risks.map(({ start, end, kind, shape }) => {
    let samples = 0, traversed = 0, stillFlagged = 0
    const similar = comparisonTargets.filter((_, index) => currentRisks[index].kind === kind)
    for (let i = 1; i < shape.length; i++) {
      const dx = shape[i][0] - shape[i - 1][0], dy = shape[i][1] - shape[i - 1][1]
      const count = Math.max(1, Math.ceil(Math.hypot(dx, dy) * 111_320 / 35))
      for (let j = 0; j < count; j++) {
        const fraction = (j + 0.5) / count
        const point = [shape[i - 1][0] + dx * fraction, shape[i - 1][1] + dy * fraction]
        samples++
        if (trace && within(trace, point)) traversed++
        if (similar.some((segment) => within(segment, point))) stillFlagged++
      }
    }
    return { kind, start, end, samples, traversed, stillFlagged }
  })
}

let app
try {
  const env = { ...process.env, ROADPLAN_ALLOW_MULTI_INSTANCE: '1', AMAP_WEB_SERVICE_KEY: '' }
  delete env.ROADPLAN_HIDDEN_FIXTURE
  delete env.ELECTRON_RENDERER_URL
  app = await electron.launch({ executablePath: path.resolve(executable), env,
    args: [`--user-data-dir=${profile}`, '--offline-routing', '--proxy-server=http://127.0.0.1:1'] })
  const isolation = await app.evaluate(({ app, dialog, net, session }, capture) => {
    const fs = process.getBuiltinModule('node:fs')
    const path = process.getBuiltinModule('node:path')
    globalThis.stage3 = { netCalls: 0, dialogs: [], save: false, confirm: 0, traces: [] }
    net.fetch = async () => { globalThis.stage3.netCalls++; throw new Error('External traffic blocked during offline acceptance') }
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) =>
      callback({ cancel: new URL(details.url).hostname !== '127.0.0.1' }))
    dialog.showSaveDialog = async (...args) => {
      const options = args.at(-1)
      globalThis.stage3.dialogs.push({ type: 'save', title: options.title })
      if (!globalThis.stage3.save) return { canceled: true }
      const directory = path.join(app.getPath('userData'), 'exports')
      fs.mkdirSync(directory, { recursive: true })
      return { canceled: false, filePath: path.join(directory, path.basename(options.defaultPath)) }
    }
    dialog.showMessageBox = async (...args) => {
      const { title, message, detail, buttons, defaultId } = args.at(-1)
      globalThis.stage3.dialogs.push({ type: 'review', title, message, detail, buttons, defaultId })
      return { response: globalThis.stage3.confirm }
    }
    if (capture) {
      const http = process.getBuiltinModule('node:http')
      const get = http.get
      http.get = (url, options, callback) => get(url, options, (response) => {
        if (url.hostname === '127.0.0.1' && url.pathname === '/brouter' && response.statusCode === 200) {
          const chunks = []
          response.on('data', (chunk) => chunks.push(chunk))
          response.once('end', () => {
            try {
              const first = JSON.parse(Buffer.concat(chunks).toString('utf8')).features?.[0]
              if (Array.isArray(first?.properties?.messages) && first.geometry?.type === 'LineString') {
                globalThis.stage3.traces.push({ profile: url.searchParams.get('profile'), geometry: first.geometry.coordinates,
                  messages: first.properties.messages })
              }
            } catch {
              // A response other than a GeoJSON route is not crossing evidence.
            }
          })
        }
        callback(response)
      })
    }
    return { profile: app.getPath('userData'), amapKeyPresent: Boolean(process.env.AMAP_WEB_SERVICE_KEY) }
  }, captureCrossings)
  assert.equal(isolation.profile, profile)
  assert.equal(isolation.amapKeyPresent, false)
  const win = await app.firstWindow()
  await win.waitForFunction(async () => !!window.roadplan && (await window.roadplan.getLocalRoutingStatus()).running)
  await win.evaluate(() => window.roadplan.openDefaultProject())
  const exportAttempt = ({ label, points }, route, formats) => win.evaluate(async ({ label, points, route, formats }) => {
    const waypoints = points.map(([lon, lat], index) => ({ id: String(index), lon, lat }))
    const plan = { id: 'fixture', name: label, waypoints,
      legs: [{ ...route, id: 'fixture-leg', mode: 'cycle-main', fromIndex: 0, toIndex: waypoints.length - 1,
        isDirectFallback: route.source === 'direct' || undefined, viaCoords: points.slice(1, -1) }], cuePoints: [],
      totalDistanceM: route.distanceM, totalAscentM: route.ascentM, totalDescentM: route.descentM }
    const decisions = {}
    for (const format of formats) {
      try {
        const result = await window.roadplan.exportRoute(plan, format)
        decisions[format] = { state: result?.savedPath ? 'saved' : 'dialog', file: result?.savedPath }
      } catch (error) {
        decisions[format] = { state: 'blocked', reason: error.message }
      }
    }
    return decisions
  }, { label, points, route, formats })

  async function verifyDeltaExports(test, route) {
    async function attempt(format, confirm) {
      await app.evaluate((electron, decision) => {
        Object.assign(globalThis.stage3, { confirm: decision, save: true, dialogs: [] })
      }, confirm)
      const { [format]: result } = await exportAttempt(test, route, [format])
      const dialogs = await app.evaluate(() => globalThis.stage3.dialogs)
      const { file, state, ...evidence } = result
      const saved = file ? fs.readFileSync(file) : undefined
      if (saved && format === 'gpx') assert.match(saved.toString('utf8'), /<gpx\b/)
      if (saved && format === 'fit') assert.equal(saved.subarray(8, 12).toString('ascii'), '.FIT')
      return { state, dialogs, ...evidence, ...(format === 'geojson' && saved ? {
        draftOnly: JSON.parse(saved.toString('utf8')).features.some(({ properties }) => properties?.draftOnly)
      } : {}) }
    }
    const results = {}
    for (const format of ['gpx', 'fit']) {
      const cancel = await attempt(format, 0)
      const confirm = await attempt(format, 1)
      const needsReview = cancel.dialogs.some(({ type }) => type === 'review')
      if (needsReview) {
        assert.equal(cancel.state, 'dialog')
        assert.deepEqual(cancel.dialogs.map(({ type }) => type), ['review'])
        assert.equal(cancel.dialogs[0].defaultId, 0)
        assert.equal(cancel.dialogs[0].title, '核验路线桥隧通行')
        const listedRisks = (route.risks ?? []).filter(({ requiresExportReview, access }) =>
          requiresExportReview && access === 'unverified')
        assert(listedRisks.length > 0)
        for (const { label } of listedRisks) assert(cancel.dialogs[0].detail.includes(label))
        assert.equal(confirm.state, 'saved')
        assert.deepEqual(confirm.dialogs.map(({ type }) => type), ['review', 'save'])
      } else if (confirm.state === 'saved') {
        assert.equal(cancel.state, 'saved')
        assert.deepEqual(confirm.dialogs.map(({ type }) => type), ['save'])
      } else {
        assert.equal(cancel.state, 'blocked')
        assert.equal(confirm.state, 'blocked')
        assert.deepEqual(confirm.dialogs, [])
      }
      if (route.risks?.some(({ access }) => access === 'prohibited')) assert.equal(confirm.state, 'blocked')
      results[format] = { navigation: needsReview ? 'confirmed' : confirm.state === 'saved' ? 'direct' : 'draft-only', cancel, confirm }
    }
    assert.equal(results.gpx.navigation, results.fit.navigation)
    results.geojson = await attempt('geojson', 0)
    assert.equal(results.geojson.state, 'saved')
    return results
  }

  async function verify(definition, mode = 'cycle-main', climbPreference = 'balanced') {
    if (captureCrossings) await app.evaluate(() => { globalThis.stage3.traces = [] })
    const start = performance.now()
    const route = await win.evaluate(({ points, mode, climbPreference }) =>
      window.roadplan.computeRoute(points, mode, { climbPreference, onlineFallback: 'never' }), { ...definition, mode, climbPreference })
    const elapsedMs = Math.round(performance.now() - start)
    assert(!route.aborted)
    const { coordinates: line, distanceM, ascentM, descentM, warning, source, routingIssue, strategyEvaluation } = route
    const risks = captureCrossings ? collectCrossingEvidence(route, await app.evaluate(() => globalThis.stage3.traces)) :
      (route.risks ?? []).filter(({ access }) => access).map(({ access, kind, label, distanceM }) => ({ access, kind, label, distanceM }))
    const { gpx } = delta ? {} : await exportAttempt(definition, route, ['gpx'])
    return { route, metrics: { ...definition, mode, climbPreference, source, distanceM, ascentM, descentM, elapsedMs,
      pointsInRoute: line.length, geometryHash: sha256(JSON.stringify(line)), routingIssue, warning,
      navigation: gpx?.state === 'dialog' ? 'allowed' : gpx?.state, risks, strategyEvaluation } }
  }

  const report = { offline: true, amapKeyPresent: false, tileHashes }
  if (slopeOnly) {
    const generated = path.join(profile, 'brouter', 'profiles2')
    report.climbProfiles = Object.fromEntries(['main-road', 'frontage-first'].flatMap((mode) =>
      ['flat', 'balanced', 'climber'].map((pref) => {
        const name = `cycling-${mode}${pref === 'balanced' ? '' : `-${pref}`}`
        const file = path.join(generated, `${name}.brf`)
        if (!fs.existsSync(file)) return [name, null]
        const content = fs.readFileSync(file, 'utf8')
        const fields = Object.fromEntries(['uphillcost', 'uphillcutoff', 'downhillcost', 'downhillcutoff'].map((field) => {
          const value = new RegExp(`^assign ${field} *= *([0-9.]+)`, 'm').exec(content)?.[1]
          return [field, value === undefined ? null : Number(value)]
        }))
        if (final) assert.deepEqual(Object.values(fields), {
          flat: [145, 0.8, 60, 1.2], balanced: [65, 1.5, 40, 1.5], climber: [18, 3.5, 15, 2.5]
        }[pref])
        return [name, fields]
      })))
    if (final) assert(Object.values(report.climbProfiles).every(Boolean), 'Missing one of the six generated cycling profiles')
    report.climb = []
    for (const test of slopeCases) for (const mode of ['cycle-main', 'cycle-frontage']) {
      const runs = []
      for (const pref of ['flat', 'balanced', 'climber']) {
        const { route, metrics } = await verify(test, mode, pref)
        runs.push({ ...metrics, profiles: [...new Set(route.parts?.map((part) => part.profile).filter(Boolean))] })
      }
      report.climb.push({ ...test, mode, runs })
      console.log(`${test.label} ${mode} ${runs.map(({ distanceM, ascentM, geometryHash }) => `${distanceM}m↑${ascentM}m (${geometryHash.slice(0, 8)})`).join(' / ')}`)
    }
    if (final && slopeFixtureIndex < 0) {
      for (const mode of ['cycle-main', 'cycle-frontage']) {
        assert(report.climb.some((entry) => entry.mode === mode &&
          new Set(entry.runs.filter(({ source }) => source === 'local-brouter').map(({ geometryHash }) => geometryHash)).size > 1),
        `No distinct offline geometry was returned for ${mode}`)
      }
    }
  } else {
    const measured = []
    for (const test of cases) {
      const result = await verify(test)
      measured.push(result)
      if (delta) {
        result.metrics.exports = await verifyDeltaExports(test, result.route)
        result.metrics.navigation = result.metrics.exports.gpx.navigation
        const baseline = baselineRoutes.find(({ label, variant }) => label === test.label && variant === test.variant)
        result.metrics.previousCrossings = compareCrossingGeometry(baseline, result.route, result.metrics.risks)
      }
      console.log(`${test.label} ${test.variant} ${result.metrics.distanceM}m ${result.metrics.navigation} ${result.metrics.elapsedMs}ms`)
    }
    const focus = await verify(eastSea)
    if (delta) {
      focus.metrics.exports = await verifyDeltaExports(eastSea, focus.route)
      focus.metrics.navigation = focus.metrics.exports.gpx.navigation
    }
    const interior = [[118.6376633, 24.8821101], [118.635606, 24.8836902], [118.6289234, 24.8874901]]
    if (focus.route.coordinates.length >= 2) {
      const line = lineString(focus.route.coordinates)
      focus.metrics.closestBoreInteriorM = Math.round(Math.min(...interior.map((point) =>
        nearestPointOnLine(line, point, { units: 'meters' }).properties.dist)))
      if (final) assert(focus.metrics.closestBoreInteriorM > 15, 'Route passed directly through the registered East Sea tunnel')
    }
    console.log(`${eastSea.label} ${focus.metrics.distanceM}m ${focus.metrics.navigation} ${focus.metrics.elapsedMs}ms`)
    report.routes = measured.map(({ metrics }) => metrics)
    report.eastSea = focus.metrics
    if (delta) {
      assert(measured.some(({ metrics }) => metrics.navigation === 'confirmed'), 'No historical route offered a crossing review')
      assert(measured.some(({ metrics }) => metrics.navigation === 'direct'), 'No historical route offered direct navigation export')
    } else if (final) {
      const flagged = measured.find(({ metrics }) => metrics.source === 'local-brouter' &&
        metrics.risks.some((risk) => risk.access === 'unverified' && /未标明骑行通道/.test(risk.label)))
      assert(flagged, 'No real routed unmarked crossing was found in the historical fixtures')
      await app.evaluate(() => { globalThis.stage3.save = true })
      const attempts = await exportAttempt(flagged.metrics, flagged.route, ['gpx', 'fit', 'geojson'])
      assert.equal(attempts.gpx.state, 'blocked')
      assert.equal(attempts.fit.state, 'blocked')
      assert.equal(attempts.geojson.state, 'saved', JSON.stringify(attempts.geojson))
      const draft = JSON.parse(fs.readFileSync(attempts.geojson.file, 'utf8'))
      assert(draft.features.some(({ properties }) => properties?.draftOnly))
      report.realDraftGate = { label: flagged.metrics.label, variant: flagged.metrics.variant,
        gpx: attempts.gpx.state, fit: attempts.fit.state, geojson: attempts.geojson.state }
    }
  }
  report.externalRoutingCalls = await app.evaluate(() => globalThis.stage3.netCalls)
  assert.equal(report.externalRoutingCalls, 0)
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n')
} finally {
  if (app) await app.close()
  assert.equal(path.dirname(fs.realpathSync(profile)), tempRoot)
  assert.match(path.basename(profile), /^roadplan-stage3-e2e-[\w-]+$/)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
