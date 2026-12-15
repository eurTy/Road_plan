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
      `--user-data-dir=${profile}`, ...(network === 'offline' ? ['--offline-routing', '--proxy-server=http://127.0.0.1:1'] : [])],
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
        if (network === 'download' && (new URL(address).pathname === '/brouter' || new URL(address).pathname.startsWith('/brouter/profile/'))) return new Response('denied', { status: 403 })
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
      const result = await window.roadplan.computeRoute(points, 'cycle-shortest', { requestKey })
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

// Model a provider trace from a different real corridor. Only the initial choice list
// is supplied by the fixture. The manual reconstruction runs through the actual IPC and Java graph.
async function exerciseCorridor(app, win, original) {
  const anchor = [118.115, 24.47]
  const { result: via } = await compute(win, [xiamen[0], anchor, xiamen[1]], 'different-corridor')
  assert.equal(via.source, 'local-brouter')
  const coordinates = via.coordinates.map(([lon, lat]) => [lon, lat])
  const choice = { id: 'provider-road-review-0', section: 0, source: 'amap', reviewOnly: true, anchor,
    path: { coordinates, distanceM: via.distanceM, auditIncomplete: true, ascentM: 0, descentM: 0,
      parts: [{ source: 'amap-cycling', startIndex: 0, endIndex: coordinates.length - 1 }] } }
  await app.evaluate(({ ipcMain }, { original, choice }) => {
    ipcMain.removeHandler('route:compute')
    ipcMain.handle('route:compute', () => ({ ...original, review: {
      reason: 'structure', label: '备选路线', options: [], alternatives: [choice], amapUrl: ''
    } }))
  }, { original, choice })
  await win.waitForFunction(() => !!window.__roadplanMap?.getLayer('planner-route-line'))
  for (const [i, point] of xiamen.entries()) {
    const center = await win.evaluate(point => {
      const map = window.__roadplanMap
      map.stop().jumpTo({ center: point, zoom: 17 })
      const box = map.getCanvas().getBoundingClientRect()
      return [box.left + box.width / 2, box.top + box.height / 2]
    }, point)
    if (i) await win.mouse.click(...center)
    else await win.mouse.dblclick(...center)
    await win.locator('[data-waypoint-index="' + i + '"]').waitFor()
  }
  const card = win.getByTestId('route-review')
  await card.locator('summary').click()
  const km = metres => (metres / 1000).toFixed(2) + ' km'
  const distance = win.getByTestId('plan-distance')
  assert.equal(await distance.innerText(), km(original.distanceM))
  await card.getByTestId('sidebar-amap-choice').click()
  assert.equal(await distance.innerText(), km(via.distanceM))
  await card.getByTestId('reconstruct-corridor').click()
  const result = card.getByTestId('corridor-result')
  await result.waitFor()
  const details = await result.innerText()
  const rebuilt = details.match(/3D 路网 · (\d+\.\d+ km) · 爬升 \d+ m/)?.[1]
  assert(rebuilt, details)
  assert.equal(await distance.innerText(), km(via.distanceM))
  const toggle = card.getByTestId('switch-corridor')
  await toggle.click()
  assert.equal(await distance.innerText(), rebuilt)
  await toggle.click()
  assert.equal(await distance.innerText(), km(original.distanceM))
  await win.getByRole('button', { name: '算路与缓存', exact: true }).click()
  const log = win.getByTestId('routing-log-entry').filter({ hasText: '3D 试算' })
  await log.locator('summary').click()
  const text = await log.innerText()
  assert.match(text, /本地 BRouter/)
  assert.match(text, /全程/)
  assert(!text.includes('118.115'))
  assert.deepEqual(await app.evaluate(() => globalThis.tileNetwork.requests), [])
  return { originalM: original.distanceM, simulated2dM: via.distanceM, rebuilt, restored: true, logVerified: true }
}

async function exerciseBends(app, win, baseline) {
  // The bundled offline graph contains two spurs and a through road near the fixture.
  const actual = []
  for (const [pin, spur] of [
    [[118.100175, 24.471063], true], [[118.099244, 24.480842], true], [[118.088190, 24.468442], false]
  ]) {
    const stops = [xiamen[0], pin, xiamen[1]]
    const { result: explicit } = await compute(win, stops, 'explicit-stop')
    const edited = await win.evaluate(stops => window.roadplan.computeRoute(stops, 'cycle-shortest', {
      requestKey: 'dragged-stop', shapeIndices: [0], dragEdit: true
    }), stops)
    assert.equal(edited.source, 'local-brouter')
    assert.equal(explicit.source, 'local-brouter')
    assert.deepEqual(edited.removedShapeIndices, spur ? [0] : undefined)
    assert.deepEqual(edited.coordinates, spur ? baseline.coordinates : explicit.coordinates)
    if (spur) assert(explicit.distanceM > edited.distanceM)
    actual.push({ before: explicit.distanceM, after: edited.distanceM, removed: spur })
  }
  const distant = [xiamen[0], [118.096740, 24.480758], xiamen[1]]
  const { result: explicit } = await compute(win, distant, 'distant-stop')
  assert.equal(explicit.source, 'local-brouter')
  const dragMiss = await win.evaluate(stops => window.roadplan.computeRoute(stops, 'cycle-shortest', {
    requestKey: 'distant-drag', shapeIndices: [0], dragEdit: true
  }), distant)
  assert.equal(dragMiss.routingIssue?.code, 'no-nearby-road')
  assert.equal(dragMiss.routingIssue?.stop, 2)
  assert.equal(dragMiss.coordinates.length, 0)

  await app.evaluate(({ ipcMain, BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.setBackgroundThrottling(false)
    ipcMain.removeHandler('route:compute')
    globalThis.bendInputs = []
    ipcMain.handle('route:compute', (_, points, mode, options) => {
      globalThis.bendInputs.push({ points, mode, shapes: options?.shapeIndices ?? [] })
      const coordinates = points.map(p => [...p, 30])
      return { source: 'local-brouter', coordinates, distanceM: 1000, ascentM: 0, descentM: 0,
        parts: [{ source: 'local-brouter', startIndex: 0, endIndex: points.length - 1 }] }
    })
  })
  await win.waitForFunction(() => !!window.__roadplanMap?.getLayer('planner-route-line'))
  const [x, y] = await win.evaluate(() => {
    const map = window.__roadplanMap
    map.stop().jumpTo({ center: [118.1, 24.46], zoom: 15 })
    const box = map.getCanvas().getBoundingClientRect()
    return [Math.round(box.left + box.width * 0.6), Math.round(box.top + box.height * 0.45)]
  })
  const count = async n => {
    await win.waitForFunction(n => document.querySelectorAll('[data-testid="bend-handle"]').length === n, n, { timeout: 4500 })
    assert.equal(await win.locator('[data-waypoint-index]').count(), 2)
    // A cache hit restores a previous geometry without making another IPC request.
    const screen = await win.evaluate(async () => {
      const data = await window.__roadplanMap.getSource('planner-route').getData()
      return data.features[0].geometry.coordinates.map(p => p.slice(0, 2))
    })
    assert.equal(screen.length, 2 + n)
    const request = await app.evaluate((_, points) => globalThis.bendInputs.findLast(
      input => JSON.stringify(input.points) === JSON.stringify(points)), screen)
    assert.deepEqual(request?.shapes, Array.from({ length: n }, (_, index) => index))
    return screen
  }
  const onRoad = async (x, y) => win.waitForFunction(([x, y]) => {
    const map = window.__roadplanMap
    const box = map.getCanvas().getBoundingClientRect()
    return !!map.queryRenderedFeatures([x - box.left, y - box.top], { layers: ['planner-route-line'] }).length
  }, [x, y], { timeout: 5000 })
  const drag = async (from, to) => {
    await win.mouse.move(...from)
    await win.mouse.down()
    await win.mouse.move(...to, { steps: 5 })
    await win.mouse.up()
  }
  await win.mouse.dblclick(x - 160, y)
  await win.locator('[data-waypoint-index="0"]').waitFor()
  await win.mouse.click(x + 160, y)
  await onRoad(x, y)
  const original = await count(0)
  await drag([x, y], [x, y - 60])
  await count(1)
  const handles = win.getByTestId('bend-handle')
  const handleCenter = async () => {
    const box = await handles.first().boundingBox()
    return [box.x + box.width / 2, box.y + box.height / 2]
  }
  await drag(await handleCenter(), [x, y - 100])
  await onRoad(x, y - 100)
  await count(1)
  await drag(await handleCenter(), [x, y])
  assert.deepEqual(await count(0), original)
  await onRoad(x, y)
  await drag([x - 80, y], [x - 80, y - 60])
  await count(1)
  await onRoad(x + 40, y - 30)
  await drag([x + 40, y - 30], [x + 60, y + 60])
  const two = await count(2)
  await handles.first().click({ button: 'right' })
  await win.locator('[data-action="remove-bend"]').click()
  assert.deepEqual(await count(1), [original[0], two[2], original[1]])
  await onRoad(x - 50, y + 30)
  await win.mouse.click(x - 50, y + 30, { button: 'right' })
  await win.locator('[data-action="clear-bends"]').click()
  assert.deepEqual(await count(0), original)
  await onRoad(x, y)
  await drag([x, y], [x, y - 75])
  await count(1)
  const detail = win.getByTestId('leg-routing-details-0').locator('details')
  if (!await detail.evaluate(d => d.open)) await detail.locator('summary').click()
  await win.getByTestId('clear-bends-0').click()
  assert.deepEqual(await count(0), original)
  assert.deepEqual(await app.evaluate(() => globalThis.tileNetwork.requests), [])
  return { actual, replaced: true, returned: true, oneDeleted: true, menuCleared: true, sidebarCleared: true }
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
      if (!exe && !i && process.argv.includes('--bends')) {
        report.bends = await exerciseBends(app, win, result)
        console.log('Offline bend edits', JSON.stringify(report.bends))
      }
      if (!exe && !i && process.argv.includes('--corridor')) {
        // Bend editing installs its own compute handler and leaves a plan on the map.
        report.corridor = report.bends
          ? await withApp(newProfile(), 'offline', ({ app: freshApp, win: freshWin }) => exerciseCorridor(freshApp, freshWin, result))
          : await exerciseCorridor(app, win, result)
        console.log('Offline 3D trial', JSON.stringify(report.corridor))
      }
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
      const probeDeadline = performance.now() + 10000
      while (!(await status()).online?.startupChecks?.length) {
        assert(performance.now() < probeDeadline, 'Startup probe was not reported')
        await delay(50)
      }
      assert.equal((await status()).online.startupChecks[0].httpStatus, 403)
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
      assert.equal(result.diagnostics.attempts[0].result, 'cooldown')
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
