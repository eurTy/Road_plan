import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'

const root = fileURLToPath(new URL('../', import.meta.url))
const tempRoot = fs.realpathSync(os.tmpdir())
const flag = (name) => {
  const index = process.argv.indexOf(name)
  return index < 0 ? undefined : process.argv[index + 1]
}
const exe = flag('--exe')
const reportFile = flag('--report')
const download = process.argv.includes('--download')
const runs = Number(flag('--runs') ?? 1)
assert(Number.isInteger(runs) && runs > 0 && runs <= 10, '--runs must be an integer from 1 to 10')
if (exe) assert(fs.statSync(exe).isFile())

const xiamen = [[118.0871593, 24.4596357], [118.1140308, 24.4983442]]
const taizhou = [[121.44103, 28.65417], [121.03284, 28.21950]]
const taizhouTile = 'E120_N25.rd5'
const tileUrl = `https://brouter.de/brouter/segments4/${taizhouTile}`
const coreTiles = ['E115_N20.rd5', 'E115_N25.rd5']

const isolatedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(PATH|JAVA.*|JDK.*|_JAVA_OPTIONS|CLASSPATH|ROADPLAN_HIDDEN_FIXTURE|ELECTRON_RENDERER_URL|AMAP_WEB_SERVICE_KEY)$/i.test(key)))
const windows = process.env.SystemRoot ?? 'C:\\Windows'
Object.assign(isolatedEnv, {
  PATH: process.platform === 'win32' ? [path.join(windows, 'System32'), windows].join(path.delimiter) : '/usr/bin:/bin',
  ROADPLAN_ALLOW_MULTI_INSTANCE: '1',
  AMAP_WEB_SERVICE_KEY: ''
})
if (process.platform === 'win32') {
  const where = spawnSync(path.join(windows, 'System32', 'where.exe'), ['java'], { env: isolatedEnv, cwd: tempRoot })
  assert.equal(where.status, 1, 'System Java is visible on the test PATH')
}

const profiles = []
const newProfile = () => {
  const profile = fs.mkdtempSync(path.join(tempRoot, 'roadplan-e2e-ud-'))
  profiles.push(profile)
  return profile
}
const ms = (start) => Math.round(performance.now() - start)

async function withApp(profile, network, test) {
  const begin = performance.now()
  const app = await electron.launch({
    executablePath: exe ? path.resolve(exe) : undefined,
    args: [...(exe ? [] : [path.join(root, 'out', 'main', 'index.js'), '--roadplan-hidden-fixture']),
      `--user-data-dir=${profile}`, ...(network === 'offline' ? ['--proxy-server=http://127.0.0.1:1'] : [])],
    env: { ...isolatedEnv, ...(exe ? {} : { ROADPLAN_HIDDEN_FIXTURE: '1' }) }
  })
  try {
    const environment = await app.evaluate(({ app, net, session }, { network, tileUrl }) => {
      const fetch = net.fetch.bind(net)
      globalThis.tileNetwork = { requests: [], cancelled: 0, hold: network === 'download' }
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
        const { hostname } = new URL(details.url)
        callback({ cancel: hostname !== '127.0.0.1' && !(network === 'download' && details.url === tileUrl) })
      })
      net.fetch = async (url, options) => {
        const address = String(url)
        globalThis.tileNetwork.requests.push(address)
        if (network !== 'download' || address !== tileUrl) throw new Error('E2E network is blocked')
        if (globalThis.tileNetwork.hold) {
          return new Promise((_, reject) => {
            const cancel = () => {
              globalThis.tileNetwork.cancelled++
              reject(options.signal.reason)
            }
            if (options.signal.aborted) cancel()
            else options.signal.addEventListener('abort', cancel, { once: true })
          })
        }
        return fetch(url, options)
      }
      return { profile: app.getPath('userData'), javaHome: process.env.JAVA_HOME ?? null, packaged: app.isPackaged }
    }, { network, tileUrl })
    assert.equal(path.resolve(environment.profile), path.resolve(profile))
    assert.equal(environment.javaHome, null)
    assert.equal(environment.packaged, !!exe)
    const win = await app.firstWindow()
    await win.waitForFunction(() => Boolean(window.roadplan?.getLocalRoutingStatus), undefined, { polling: 50 })
    const status = () => win.evaluate(() => window.roadplan.getLocalRoutingStatus())
    const readyLimit = begin + 15_000
    let info = await status()
    while (!info.running && performance.now() < readyLimit) {
      await delay(25)
      info = await status()
    }
    assert.equal(info.running, true, JSON.stringify(info))
    assert.deepEqual(info.segments.bundled, coreTiles)
    return await test({ app, win, status, startupMs: ms(begin), profile })
  } finally {
    await app.close()
  }
}

function compute(win, points, requestKey, recordProgress = false) {
  return win.evaluate(async ({ points, requestKey, recordProgress }) => {
    const start = performance.now()
    const progress = []
    const unsubscribe = window.roadplan.onRouteProgress(requestKey, (stage, tile) => {
      if (recordProgress) progress.push({ stage, tile, elapsedMs: Math.round(performance.now() - start) })
    })
    try {
      const result = await window.roadplan.computeRoute(points, 'cycle-shortest', { requestKey, onlineFallback: 'never' })
      return { result, progress }
    } finally {
      unsubscribe()
    }
  }, { points, requestKey, recordProgress })
}

function routeMetrics(result, start, expectedPoints) {
  assert.equal(result.source, 'local-brouter', JSON.stringify({ warning: result.warning, routingIssue: result.routingIssue }))
  assert(result.distanceM > 1_000 && result.coordinates.length > 10)
  assert(result.parts?.every((part) => part.source === 'local-brouter'))
  const meters = ([lon, lat], [x, y]) => Math.hypot((x - lon) * Math.cos(lat * Math.PI / 180), y - lat) * 111_320
  assert(meters(expectedPoints[0], result.coordinates[0]) <= 400)
  assert(meters(expectedPoints.at(-1), result.coordinates.at(-1)) <= 400)
  return { routeMs: ms(start), distanceM: Math.round(result.distanceM), coordinateCount: result.coordinates.length, source: result.source }
}

const report = { platform: process.platform, arch: process.arch, packaged: !!exe, systemJavaOnPath: false, offlineCore: [] }
try {
  for (let i = 0; i < runs; i++) {
    const measurement = await withApp(newProfile(), 'offline', async ({ app, win, startupMs, status }) => {
      assert.deepEqual((await status()).segments.cached, [])
      const start = performance.now()
      const { result } = await compute(win, xiamen, 'core')
      const metrics = routeMetrics(result, start, xiamen)
      assert.deepEqual(await app.evaluate(() => globalThis.tileNetwork.requests), [])
      return { startupMs, ...metrics }
    })
    report.offlineCore.push(measurement)
    console.log('Offline core', JSON.stringify(measurement))
  }
  if (download) {
    const profile = newProfile()
    const file = path.join(profile, 'brouter', 'segments4', taizhouTile)
    await withApp(profile, 'download', async ({ app, win, status }) => {
      assert.deepEqual((await status()).segments.cached, [])
      const cancelKey = 'cancel-tile'
      const pending = compute(win, taizhou, cancelKey, true)
      const cancellationLimit = performance.now() + 5000
      while (!(await app.evaluate(() => globalThis.tileNetwork.requests.length))) {
        assert(performance.now() < cancellationLimit, 'Download did not start in the cancellation fixture')
        await delay(20)
      }
      await win.evaluate((requestKey) => window.roadplan.cancelRoute(requestKey), cancelKey)
      const cancelled = await pending
      assert.equal(cancelled.result.aborted, true)
      assert(cancelled.progress.some(({ tile }) => tile?.tile === taizhouTile))
      assert.equal((await app.evaluate(() => globalThis.tileNetwork.cancelled)), 1)
      assert.equal(fs.existsSync(file), false)

      await app.evaluate(() => { globalThis.tileNetwork.hold = false })
      const start = performance.now()
      const { result, progress } = await compute(win, taizhou, 'download-tile', true)
      const metrics = routeMetrics(result, start, taizhou)
      const bytes = fs.statSync(file).size
      const lastTileEvent = progress.filter(({ tile }) => tile?.tile === taizhouTile).at(-1)
      assert(bytes > 1_000_000)
      assert.equal(lastTileEvent?.tile.downloadedBytes, bytes)
      assert(progress.at(-1)?.stage === 'routing')
      assert.deepEqual((await status()).segments.cached, [taizhouTile])
      assert.deepEqual(await app.evaluate(() => globalThis.tileNetwork.requests), [tileUrl, tileUrl])
      report.liveDownload = { ...metrics, tile: taizhouTile, bytes, progressEvents: progress.length,
        coverageReadyMs: progress.at(-1).elapsedMs, cancellationVerified: true }
      console.log('Live tile and route', JSON.stringify(report.liveDownload))
    })
    report.offlineCached = await withApp(profile, 'offline', async ({ app, win, startupMs, status }) => {
      assert.deepEqual((await status()).segments.cached, [taizhouTile])
      const start = performance.now()
      const { result } = await compute(win, taizhou, 'reuse-tile')
      const metrics = routeMetrics(result, start, taizhou)
      assert.deepEqual(await app.evaluate(() => globalThis.tileNetwork.requests), [])
      assert.equal(metrics.distanceM, report.liveDownload.distanceM)
      assert.equal(metrics.coordinateCount, report.liveDownload.coordinateCount)
      return { startupMs, ...metrics }
    })
    console.log('Offline cached route', JSON.stringify(report.offlineCached))
  }
  if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n')
} finally {
  for (const profile of profiles) {
    assert.equal(path.dirname(fs.realpathSync(profile)), tempRoot)
    assert.match(path.basename(profile), /^roadplan-e2e-ud-[\w-]+$/)
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
