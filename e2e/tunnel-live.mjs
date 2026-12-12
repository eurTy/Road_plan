import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright-core'
import { lineString, pointToLineDistance } from '@turf/turf'
import gcoord from 'gcoord'

const [exe = 'node_modules/electron/dist/electron.exe', source = path.join(process.env.APPDATA, 'roadplan-studio')] = process.argv.slice(2)
const matrixVersion = process.env.ROADPLAN_ROUTING_MATRIX
const output = path.resolve(matrixVersion ? 'dist/batch-b' : 'dist/routing-safety-cache')
fs.mkdirSync(output, { recursive: true })
const stdout = path.join(output, 'tunnel-live.stdout.log')
fs.writeFileSync(stdout, '')
function emit(row) {
  const line = JSON.stringify(row)
  fs.appendFileSync(stdout, line + '\n')
  console.log(line)
}
const tmpRoot = fs.realpathSync(os.tmpdir())
const profile = fs.mkdtempSync(path.join(tmpRoot, 'roadplan-e2e-ud-tunnels-'))
const localStoragePath = path.join('Local Storage', 'leveldb')
const cases = [
  { id: 'donghai', name: '东海隧道', points: [[118.6406664, 24.8798037], [118.6211907, 24.8918872]],
    tunnelSamples: [[118.636490223,24.883011009],[118.633897701,24.884661543],[118.631207804,24.886191267],
      [118.628517840,24.887720943],[118.625827810,24.889250571]] },
  { id: 'zhonggushan', name: '钟鼓山隧道', points: [[118.0893788, 24.4557219], [118.0900073, 24.4425323]],
    tunnelSamples: [[118.088891797,24.452427288],[118.089226757,24.450791374],[118.089565320,24.449155488],
      [118.089804258,24.447505101],[118.090035228,24.445853689]] }
]
function measure(coordinates, test) {
  if (coordinates?.length < 2 || !coordinates) return
  const xy = coordinates.map((point) => point.slice(0, 2))
  const line = lineString(xy)
  const tunnelDistancesM = test.tunnelSamples.map((point) => Math.round(pointToLineDistance(point, line, { units: 'meters' })))
  return {
    vertexCount: xy.length, elevatedVertices: coordinates.filter((p) => Number.isFinite(p[2])).length,
    geometrySha256: createHash('sha256').update(JSON.stringify(xy)).digest('hex'),
    tunnelDistancesM, samplesWithin25M: tunnelDistancesM.filter((m) => m <= 25).length
  }
}
const report = { attempts: [], cases, tunnelWitness: 'Five interior points at 20%, 35%, 50%, 65% and 80% of the historical mapped motor tunnel row' }
const save = () => fs.writeFileSync(path.join(output, 'tunnel-live-raw.json'), JSON.stringify(report, null, 2) + '\n')
let app
try {
  const from = path.join(source, localStoragePath)
  const to = path.join(profile, localStoragePath)
  fs.mkdirSync(to, { recursive: true })
  for (const f of fs.readdirSync(from, { throwIfNoEntry: false }) ?? []) {
    if (/^(CURRENT|MANIFEST-\d+|\d+\.(?:log|ldb))$/.test(f)) fs.copyFileSync(path.join(from, f), path.join(to, f))
  }
  if (matrixVersion) {
    assert(['before', 'after'].includes(matrixVersion))
    const cache = path.join(profile, 'brouter', 'segments4')
    fs.mkdirSync(cache, { recursive: true })
    fs.copyFileSync('dist/brouter-stage3-data/E110_N20.rd5', path.join(cache, 'E110_N20.rd5'))
  }
  const dev = /^electron\.exe$/i.test(path.basename(exe))
  const env = { ...process.env, ROADPLAN_ALLOW_MULTI_INSTANCE: '1' }
  const environmentKey = env.AMAP_WEB_SERVICE_KEY || ''
  for (const key of ['ELECTRON_RENDERER_URL', 'ROADPLAN_BROUTER_URL', 'ROADPLAN_HIDDEN_FIXTURE', 'AMAP_WEB_SERVICE_KEY']) delete env[key]
  if (dev) env.ROADPLAN_HIDDEN_FIXTURE = '1'
  app = await electron.launch({
    executablePath: dev ? undefined : path.resolve(exe),
    args: [...(dev ? [path.resolve('out/main/index.js'), '--roadplan-hidden-fixture'] : []), '--user-data-dir=' + profile],
    env, timeout: 20000
  })
  const win = await app.firstWindow()
  await win.waitForFunction(() => typeof window.roadplan?.computeRoute === 'function')
  const keyStored = await win.evaluate(() => Boolean(localStorage.getItem('roadplan_amap_key')?.trim()))
  report.keyPresent = keyStored || Boolean(environmentKey)
  report.keySource = keyStored ? 'existing Electron Local Storage' : environmentKey ? 'existing environment' : 'absent'
  report.platform = await app.evaluate(({app, net}) => ({ electron: process.versions.electron, packagedApp: app.isPackaged, netOnline: net.isOnline() }))
  await win.evaluate(() => window.roadplan.openDefaultProject())
  await win.waitForFunction(async () => (await window.roadplan.getLocalRoutingStatus()).running, undefined, { timeout: 17000 })
  report.local = await win.evaluate(() => window.roadplan.getLocalRoutingStatus())
  await app.evaluate(({ net, session }) => {
    const fetch = net.fetch.bind(net)
    const isOnline = net.isOnline.bind(net)
    const state = globalThis.tunnelLive = { label: '', offline: false, simulate403: false, calls: [], pending: [] }
    net.isOnline = () => !state.offline && isOnline()
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, reply) =>
      reply({ cancel: state.offline && new URL(url).hostname !== '127.0.0.1' }))
    net.fetch = async (input, options) => {
      const url = new URL(String(input))
      if (state.offline && url.hostname !== '127.0.0.1') {
        state.calls.push({ label: state.label, name: 'blocked-offline', host: url.hostname })
        throw new Error('External traffic is disabled for the offline route')
      }
      const name = url.hostname === 'brouter.de' && url.pathname.startsWith('/brouter/profile/') ? 'brf-post' :
        url.hostname === 'brouter.de' && url.pathname === '/brouter' ? 'brouter-get' :
        url.hostname === 'brouter.de' && url.pathname.endsWith('.rd5') ? 'rd5' :
        url.hostname === 'restapi.amap.com' && url.pathname === '/v5/direction/bicycling' ? 'amap-bicycling' : undefined
      if (!name) return fetch(input, options)
      const start = performance.now()
      const log = { label: state.label, name, method: options?.method || 'GET' }
      if (name === 'brouter-get') log.profile = url.searchParams.get('profile')?.startsWith('custom_') ? 'custom' : 'preset'
      if (name === 'brf-post') log.bytes = Buffer.byteLength(options?.body || '')
      if (name === 'rd5') log.tile = url.pathname.split('/').at(-1)
      if (name === 'amap-bicycling') log.endsGcj02 = [url.searchParams.get('origin'), url.searchParams.get('destination')]
      state.calls.push(log)
      try {
        log.simulated = state.simulate403 && (name === 'brf-post' || name === 'brouter-get') || undefined
        const response = log.simulated ? new Response('fixture HTTP 403', { status: 403, headers: { 'Retry-After': '75' } }) :
          await fetch(input, options)
        log.http = response.status
        log.headersMs = Math.round(performance.now() - start)
        const retryAfter = response.headers.get('Retry-After')
        if (retryAfter) log.retryAfter = retryAfter
        if (name !== 'rd5') state.pending.push(response.clone().text().then((text) => {
          log.totalMs = Math.round(performance.now() - start)
          if (!response.ok) {
            if (name === 'brouter-get') log.graphError = text.trim().slice(0, 160)
            return
          }
          let data
          try { data = JSON.parse(text) } catch { log.json = false; return }
          if (name === 'brf-post') {
            log.profileAccepted = typeof data.profileid === 'string' && !data.error
            if (data.error) log.profileRejection = /unknown tag|unknown variable|not found|profile error/i.exec(String(data.error))?.[0] ?? 'server rejected profile'
          }
          if (name === 'brouter-get') log.features = data.features?.length || 0
          if (name === 'amap-bicycling') {
            log.apiStatus = data.status
            log.infocode = data.infocode
            log.pathCount = data.route?.paths?.length || 0
          }
        }).catch(() => { log.bodyReadAborted = true; log.totalMs = Math.round(performance.now() - start) }))
        return response
      } catch (err) {
        log.totalMs = Math.round(performance.now() - start)
        log.error = /net::(ERR_[A-Z_]+)/.exec(String(err))?.[1] || err.name
        log.signalReason = options?.signal?.reason?.name
        throw err
      }
    }
  })
  const setLabel = (label, simulate403 = false, offline = false) => app.evaluate((_, value) => {
    Object.assign(globalThis.tunnelLive, value)
  }, { label, simulate403, offline })
  const calls = () => app.evaluate(async () => {
    const { calls, pending } = globalThis.tunnelLive
    await Promise.all(pending.splice(0))
    return calls
  })
  if (matrixVersion) {
    const { matrix } = await import('./progressive-matrix.mjs')
    await matrix({ win, cases, measure, report, output, calls, setLabel, environmentKey, version: matrixVersion })
  } else {
  const run = async (test, kind, options) => {
    const label = test.id + '/' + kind
    await setLabel(label, Boolean(options.simulate403), Boolean(options.localOnly))
    const start = performance.now()
    const result = await win.evaluate(({ points, label, options, environmentKey }) => window.roadplan.computeRoute(points,
      options.mode || 'cycle-main', { requestKey: label, onlineFallback: options.localOnly ? 'never' : undefined,
        amapReviewKey: options.key ? localStorage.getItem('roadplan_amap_key')?.trim() || environmentKey || undefined : undefined }),
    { points: test.points, label, options, environmentKey })
    const elapsedMs = Math.round(performance.now() - start)
    const network = (await calls()).filter((row) => row.label === label)
    const row = { label, waypointsWgs84: test.points, externalTrafficDisabled: Boolean(options.localOnly), elapsedMs, result,
      geometry: measure(result.coordinates, test), network }
    report.attempts.push(row)
    save()
    emit({ label, elapsedMs, source: result.source, profile: result.parts?.[0]?.profile,
      meters: result.distanceM, ascentM: result.ascentM, auditIncomplete: !!result.auditIncomplete, geometry: row.geometry,
      review: result.review && { reason: result.review.reason, amapCheck: result.review.amapCheck?.status,
        alternatives: result.review.alternatives?.length || 0 }, network })
    return row
  }
  for (const test of cases) {
    await run(test, 'local-no-amap', { localOnly: true })
    await run(test, 'cache-first-with-amap', { key: true })
  }
  const cold = { id: 'fayet', points: [[6.3636307,43.734857],[6.3673471,43.7355092]], tunnelSamples: [] }
  assert.deepEqual(report.local.segments.cached, [])
  const outside = await run(cold, 'uncached-public', {})
  if (report.keyPresent) for (const test of cases) {
    const label = test.id + '/amap-direct'
    await setLabel(label)
    const ends = test.points.map((point) => gcoord.transform(point, gcoord.WGS84, gcoord.GCJ02).map((n) => n.toFixed(6)).join(','))
    const api = await app.evaluate(async ({ net, BrowserWindow }, { ends, environmentKey }) => {
      const key = await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript("localStorage.getItem('roadplan_amap_key')") || environmentKey
      const url = new URL('https://restapi.amap.com/v5/direction/bicycling')
      url.search = new URLSearchParams({ origin: ends[0], destination: ends[1], key: key.trim(), show_fields: 'polyline' })
      try {
        const response = await net.fetch(String(url), { signal: AbortSignal.timeout(8000) })
        const json = await response.json()
        return { http: response.status, status: json.status, infocode: json.infocode, paths: json.route?.paths?.map((p) => ({
          distanceM: Number(p.distance), steps: p.steps?.map(({ road_name, road, polyline }) => ({ road: road_name || road, polyline }))
        })) }
      } catch (err) { return { error: /net::(ERR_[A-Z_]+)/.exec(String(err))?.[1] || err.name } }
    }, { ends, environmentKey })
    for (const p of api.paths ?? []) {
      const coords = (p.steps ?? []).flatMap((step) => (step.polyline ?? '').split(';').filter(Boolean)
        .map((xy) => gcoord.transform(xy.split(',').map(Number), gcoord.GCJ02, gcoord.WGS84)))
      p.geometry = measure(coords, test)
    }
    const network = (await calls()).filter((row) => row.label === label)
    report.attempts.push({ label, api, network })
    save()
    emit({ label, service: { ...api, paths: api.paths?.map(({ distanceM, geometry }) => ({ distanceM, geometry })) }, network })
  }
  save()
  for (const row of report.attempts.filter((r) => r.result && r !== outside)) {
    assert.equal(row.result.source, 'local-brouter', row.label)
    assert(!row.result.auditIncomplete && row.result.parts.every((p) => p.source === 'local-brouter' && !p.gradeUnknown), row.label)
    assert.equal(row.geometry.samplesWithin25M, 0, row.label)
    assert.equal(row.geometry.elevatedVertices, row.geometry.vertexCount, row.label)
    assert(!row.network.some((n) => ['brf-post', 'brouter-get', 'rd5'].includes(n.name)), row.label)
    if (row.externalTrafficDisabled) assert.equal(row.network.length, 0, row.label)
    if (row.label.endsWith('with-amap')) assert(row.network.some((n) => n.name === 'amap-bicycling' && n.apiStatus === '1'), row.label)
  }
  assert(outside.network.some((n) => n.name === 'brf-post'), 'The cold run must try the public custom profile')
  assert(outside.network.filter((n) => n.name === 'brouter-get').length <= 6)
  if (outside.result.source === 'online-brouter') {
    assert(!outside.network.some((n) => n.name === 'rd5'))
    assert.deepEqual((await win.evaluate(() => window.roadplan.getLocalRoutingStatus())).segments.cached, [])
  } else {
    assert.equal(outside.result.source, 'local-brouter')
    assert(outside.network.some((n) => n.name === 'rd5' && n.http === 200))
  }
  const taizhou = { id: 'taizhou', points: [[121.44103,28.65417],[121.03284,28.21950]], tunnelSamples: [] }
  const fallback = await run(taizhou, 'controlled-403-fallback', { simulate403: true })
  assert.equal(fallback.result.source, 'local-brouter')
  assert(fallback.network.some((n) => n.name === 'rd5' && n.http === 200))
  if (outside.result.source === 'online-brouter') assert(fallback.network.some((n) => n.simulated && n.http === 403))
  const warm = await run(taizhou, 'replan-from-cache', {})
  assert.equal(warm.result.source, 'local-brouter')
  assert.equal(warm.geometry.geometrySha256, fallback.geometry.geometrySha256)
  assert(!warm.network.some((n) => ['brf-post', 'brouter-get', 'rd5'].includes(n.name)))
  }
} finally {
  if (app) await app.close()
  assert.equal(path.dirname(fs.realpathSync(profile)), tmpRoot)
  assert.match(path.basename(profile), /^roadplan-e2e-ud-tunnels-[\w-]+$/)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
