import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import assert from 'assert'
import { fileURLToPath, pathToFileURL } from 'url'
import { _electron as electron } from 'playwright-core'
import { length } from '@turf/turf'
import gcoord from 'gcoord'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const stressBaseline = process.argv.includes('--progressive-baseline')
const rootDir = path.resolve(__dirname, '..', stressBaseline ? 'dist/batch-b/baseline' : '.')
const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-e2e-ud-'))

const STUB_PBF = Buffer.alloc(0)
const STUB_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

// A connected fixture graph. All three corridors have the same two junctions
// and shared approaches. Local queries and full queries traverse the same edges.
const reviewStops = [[116.34, 39.90], [116.50, 39.90]]
function fixtureRoadPath(pairs) {
  const coordinates = [pairs[0]]
  for (let i = 1; i < pairs.length; i++) {
    const a = pairs[i - 1], b = pairs[i]
    for (let step = 1; step <= 12; step++) {
      const t = step / 12
      coordinates.push([a[0] + (b[0] - a[0]) * t + Math.sin(t * Math.PI) * .002, a[1] + (b[1] - a[1]) * t])
    }
  }
  return coordinates
}

function reviewNetworkPath(pairs, alternativeIndex) {
  const [[startX, y], [endX]] = reviewStops
  const fraction = (p) => Math.max(0, Math.min(1, (p[0] - startX) / (endX - startX)))
  const from = fraction(pairs[0]), to = fraction(pairs.at(-1))
  const full = from < 0.02 && to > 0.98
  const north = pairs.some((p) => p[1] > y + 0.00025)
  const south = pairs.some((p) => p[1] < y - 0.00025)
  const offset = north ? 0.011 : south ? -0.016 : full ? 0 : alternativeIndex === '1' ? 0.011 : -0.016
  const point = (t) => {
    const left = 9 / 24, right = 15 / 24
    const deviation = t <= left || t >= right ? 0 : offset * Math.sin((t - left) / (right - left) * Math.PI)
    return [startX + t * (endX - startX), y + deviation]
  }
  const at = (t) => {
    // Linear interpolation on the fixed edges, also for a waypoint inside an edge.
    const k = Math.min(23, Math.floor(t * 24))
    const a = point(k / 24), b = point((k + 1) / 24)
    return a.map((v, i) => v + (b[i] - v) * (t * 24 - k))
  }
  const vertices = Array.from({ length: 25 }, (_, i) => i / 24).filter((t) => t > from + 1e-9 && t < to - 1e-9)
  return { coordinates: [from, ...vertices, to].map(at), baseline: offset === 0 }
}

async function checkBadgeFootprints(win) {
  const layout = await win.evaluate(async () => {
    const map = window.__roadplanMap, box = map.getCanvas().getBoundingClientRect()
    const data = await Promise.all(['planner-route', 'planner-route-review'].map((id) => map.getSource(id).getData()))
    const buttons = [...document.querySelectorAll('[data-testid="route-choice-badge"]')]
    const bounds = buttons.map((button) => button.getBoundingClientRect())
    const blocked = []
    for (const feature of data.flatMap((fc) => fc.features)) {
      const coordinates = feature.geometry.coordinates
      for (let i = 1; i < coordinates.length; i++) {
        const a = map.project(coordinates[i - 1]), b = map.project(coordinates[i])
        const samples = Math.max(1, Math.ceil(a.dist(b) / 1.5))
        for (let k = 0; k <= samples; k++) {
          const x = box.left + a.x + (b.x - a.x) * k / samples
          const y = box.top + a.y + (b.y - a.y) * k / samples
          if (!bounds.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) continue
          const button = document.elementFromPoint(x, y)?.closest('[data-testid="route-choice-badge"]')
          if (button) { blocked.push({ road: feature.properties.choiceId ?? 'active', badge: button.dataset.choiceId }); break }
        }
      }
    }
    return {
      ids: buttons.map((el) => el.dataset.choiceId),
      sizes: buttons.map((button, i) => {
        const symbol = button.querySelector('[data-route-choice-symbol]')?.getBoundingClientRect()
        return { hitW: bounds[i].width, hitH: bounds[i].height, visualW: symbol?.width, visualH: symbol?.height }
      }),
      overlap: bounds.some((a, i) => bounds.slice(i + 1).some((b) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)),
      blocked
    }
  })
  for (const size of layout.sizes) {
    assert(size.hitW >= 24 && size.hitH >= 24, 'The full 24px target must accept a click')
    assert(Math.abs(size.visualW - 16) < 0.6 && Math.abs(size.visualH - 16) < 0.6,
      'A single-digit map number should occupy a 16px symbol')
  }
  assert.equal(layout.overlap, false, 'Two numbers may not compete for the same pointer space')
  assert.deepEqual(layout.blocked, [], 'Number targets must leave every road centerline clickable')
  return layout.ids
}

async function moveHandle(win, handle, dx, dy) {
  await handle.evaluate(async element => {
    const entering = element.closest('.island-enter, dialog, [data-testid="route-choice-prompt"]')
    await Promise.allSettled((entering?.getAnimations({ subtree: true }) ?? [])
      .filter(animation => animation.effect?.getTiming().iterations === 1).map(animation => animation.finished))
  })
  const start = await handle.boundingBox()
  const x = start.x + start.width / 2, y = start.y + start.height / 2
  await win.mouse.move(x, y)
  await win.mouse.down()
  await win.mouse.move(x + dx, y + dy, { steps: 4 })
  await win.mouse.up()
  const end = await handle.boundingBox()
  assert(end && Math.hypot(end.x - start.x - dx, end.y - start.y - dy) < 2,
    'Expected ' + handle + ' to move by ' + [dx, dy] + ', got ' + JSON.stringify({ start, end }))
}

async function main() {
  let app
  let mockBrouterServer
  let routeGate
  let releaseRouteGate
  let bridgeNeedsReview = false
  let allowBridgeBypass = false
  const progressiveStress = stressBaseline || process.argv.includes('--progressive-stress')
  let releaseReview
  const holdReview = progressiveStress ? new Promise(resolve => { releaseReview = resolve }) : undefined
  let reviewBridge = false
  let mainFerry
  let graphUnavailable = false
  let overLimitDetour = false
  let fixtureAmapRequests = 0
  let graphRequests = 0
  let bendGeometry
  const runtimeErrors = []
  try {
    const entry = path.join(rootDir, 'out/main/index.js')
    assert(fs.existsSync(entry) && fs.readFileSync(entry, 'utf8').includes('ROADPLAN_HIDDEN_FIXTURE'),
      'Build the application with fixture window isolation before running desktop tests')
    // Keep lazy chunks available if the desktop release is rebuilt during this run.
    const renderer = path.join(tmpUserData, 'fixture-renderer')
    fs.cpSync(path.join(rootDir, 'out/renderer'), renderer, { recursive: true })
    mockBrouterServer = http.createServer(async (req, res) => {
      const reqUrl = req.url || ''
      if (reqUrl.startsWith('/fixture-cycling?')) {
        fixtureAmapRequests++
        if (holdReview && fixtureAmapRequests === 1) setTimeout(releaseReview, 1500)
        if (holdReview) await holdReview
        if (res.destroyed) return
        const query = new URL(reqUrl, 'http://127.0.0.1').searchParams
        const [a, b] = ['origin', 'destination'].map((key) => gcoord.transform(query.get(key).split(',').map(Number), gcoord.GCJ02, gcoord.WGS84))
        const points = Array.from({ length: 25 }, (_, i) => a.map((v, j) => v + (b[j] - v) * i / 24))
        const polyline = (line) => line.map((p) => gcoord.transform(p, gcoord.WGS84, gcoord.GCJ02).map((v) => v.toFixed(6)).join(',')).join(';')
        const distanceM = (line) => String(Math.round(length({ type: 'LineString', coordinates: line }, { units: 'meters' })))
        const paths = [{ distance: distanceM(points), steps: [{ polyline: polyline(points) }] }]
        if (reviewBridge) {
          const ferry = reviewNetworkPath([a, b], '1').coordinates
          const board = ferry.findIndex((p) => p[0] > 116.405)
          const land = ferry.findIndex((p) => p[0] > 116.425)
          if (board > 0 && land > board && land < ferry.length - 1) paths.push({ distance: distanceM(ferry), steps: [
            { polyline: polyline(ferry.slice(0, board + 1)) },
            { polyline: polyline(ferry.slice(board, land + 1)), navi: { walk_type: '30' }, instruction: '允许携带自行车登船' },
            { polyline: polyline(ferry.slice(land)) }
          ] })
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: '1', count: String(paths.length), route: { paths } }))
        return
      }
      if (reqUrl.includes('/brouter/profile/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ profileid: 'custom_rp_e2e' }))
        return
      }
      if (reqUrl.includes('/brouter?lonlats=')) {
        graphRequests++
        if (routeGate) await routeGate
        if (res.destroyed) return
        if (graphUnavailable) { res.writeHead(503); res.end('Routing service unavailable'); return }
        const parsed = new URL(reqUrl, 'http://127.0.0.1')
        const rawLonlats = parsed.searchParams.get('lonlats') || '116.39,39.9|116.41,39.91'
        const pairs = rawLonlats.split('|').map((p) => p.split(',').map(Number))
        const farStops = process.argv.includes('--map-offset-far') ? pairs.map(p => [...p]) : undefined
        if (farStops) pairs.at(-1)[1] += .011
        if (process.argv.includes('--map-input')) pairs.at(-1)[1] += .00025
        if (process.argv.includes('--map-offset')) pairs.at(-1)[1] += .0008
        if (process.argv.includes('--port-transfer') && Math.abs(pairs[0][0] - 114.118) < .001 &&
            Math.abs(pairs.at(-1)[0] - 114.11906) < .001) {
          res.writeHead(400)
          res.end('no track found at pass=0')
          return
        }
        const network = reviewBridge ? reviewNetworkPath(pairs, parsed.searchParams.get('alternativeidx')) : null
        const pts2d = overLimitDetour ? fixtureRoadPath([pairs[0], [pairs[0][0], pairs[0][1] + 1.20],
          [pairs.at(-1)[0], pairs.at(-1)[1] + 1.20], ...pairs.slice(1)]) : network?.coordinates ?? fixtureRoadPath(pairs)
        let ele = 45
        const coords = pts2d.map((pt, i) => {
          if (i >= 4 && i <= 8) {
            const prev = pts2d[i - 1]
            const dM = Math.hypot((pt[0] - prev[0]) * 85000, (pt[1] - prev[1]) * 111000)
            ele += Math.round(Math.max(15, dM * 0.12))
          }
          return [pt[0], pt[1], ele]
        })
        if (bendGeometry && pairs.length === 3) {
          const [start, tip, end] = pairs
          const join = [tip[0], start[1]]
          const back = bendGeometry === 'hairpin' ? [tip[0] + 0.00009, start[1]] : join
          const line = [start, join, tip, back, end]
          coords.splice(0, coords.length, ...line.map(([x, y], i) => [x, y, bendGeometry === 'hairpin' ? 10 + i * 6 : 10]))
        }
        const messages = [
          [
            'Longitude',
            'Latitude',
            'Elevation',
            'Distance',
            'CostPerKm',
            'ElevCost',
            'TurnCost',
            'NodeCost',
            'InitialCost',
            'WayTags'
          ],
          ...coords.slice(1).map((c, idx) => [
            String(Math.round(c[0] * 1e6)),
            String(Math.round(c[1] * 1e6)),
            String(Math.round(c[2])),
            idx < 3 ? '260' : '220',
            '1100',
            '0',
            '0',
            '0',
            '0',
            progressiveStress && idx >= 4 && idx <= 7
              ? 'highway=primary bridge=yes estimated_river_class=6 lanes=3'
              : network?.baseline && c[0] > 116.411 && c[0] < 116.431
              ? 'highway=primary bridge=yes oneway=yes lanes=3'
              : network && c[1] > 39.905 && c[0] > 116.411 && c[0] < 116.431
                ? 'route=ferry bicycle=yes name=客渡航线'
              : mainFerry && idx >= 4 && idx <= 7
                ? 'route=ferry' + (mainFerry === 'unknown' ? '' : ' bicycle=' + mainFerry)
              : bridgeNeedsReview && idx < 3 && !(allowBridgeBypass && parsed.searchParams.has('nogos'))
                ? 'highway=primary bridge=yes bicycle=no' : 'highway=secondary'
          ])
        ]
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: { messages, 'track-length': farStops && length({ type: 'LineString', coordinates: coords }, { units: 'meters' }) },
                geometry: { type: 'LineString', coordinates: coords }
              },
              ...(farStops ?? []).map(coordinates => ({
                type: 'Feature', properties: { type: 'via' }, geometry: { type: 'Point', coordinates }
              }))
            ]
          })
        )
        return
      }
      res.writeHead(404)
      res.end('Not Found')
    })
    await new Promise((resolve) => mockBrouterServer.listen(0, '127.0.0.1', resolve))
    const mockPort = mockBrouterServer.address().port

    app = await electron.launch({
      args: [entry, '--roadplan-hidden-fixture', `--user-data-dir=${tmpUserData}`],
      env: {
        ...process.env,
        AMAP_WEB_SERVICE_KEY: '',
        ELECTRON_RENDERER_URL: pathToFileURL(path.join(renderer, 'index.html')).href,
        ROADPLAN_ALLOW_MULTI_INSTANCE: '1',
        ROADPLAN_HIDDEN_FIXTURE: '1',
        ROADPLAN_BROUTER_URL: `http://127.0.0.1:${mockPort}/brouter`,
        HTTP_PROXY: 'http://127.0.0.1:7899',
        HTTPS_PROXY: 'http://127.0.0.1:7899'
      }
    })

    await app.evaluate(({ BrowserWindow, app }) => {
      const enableFrames = win => win.webContents.setBackgroundThrottling(false)
      BrowserWindow.getAllWindows().forEach(enableFrames)
      app.on('browser-window-created', (_event, win) => enableFrames(win))
    })
    const assertIsolated = async () => {
      const state = await app.evaluate(({ app, BrowserWindow }) => ({
        profile: app.getPath('userData'),
        windows: BrowserWindow.getAllWindows().map((window) => ({ visible: window.isVisible(), focusable: window.isFocusable(),
          focused: window.isFocused() }))
      }))
      assert.equal(path.resolve(state.profile), path.resolve(tmpUserData), 'Fixture must never share the real desktop profile')
      assert(state.windows.length && state.windows.every((w) => !w.visible && !w.focused && !w.focusable),
        'All fixture windows must remain hidden and non-focusable')
    }
    await app.firstWindow()
    await assertIsolated()
    await app.evaluate(({ net, dialog, shell }, fixturePort) => {
      const unexpectedDialog = () => { throw Error('Fixture needs an explicit native dialog response') }
      dialog.showOpenDialog = unexpectedDialog
      dialog.showSaveDialog = unexpectedDialog
      shell.openExternal = async () => { throw Error('Fixture cannot launch an external page') }
      const productionFetch = net.fetch.bind(net)
      net.fetch = (url, options) => {
        if (String(url) === 'https://tiles.openfreemap.org/planet') return Promise.resolve(new Response(null, { status: 503 }))
        const parsed = new URL(String(url))
        if (parsed.hostname === 'restapi.amap.com') {
          if (parsed.pathname !== '/v5/direction/bicycling') return Promise.resolve(new Response(null, { status: 503 }))
          parsed.searchParams.delete('key')
          return productionFetch('http://127.0.0.1:' + fixturePort + '/fixture-cycling?' + parsed.searchParams, options)
        }
        if (parsed.origin === 'http://127.0.0.1:' + fixturePort) return productionFetch(url, options)
        return Promise.resolve(new Response(null, { status: 503 }))
      }
    }, mockPort)

    // Deterministic mock for BRouter/external tile endpoints in main session so E2E runs fast & offline-safe
    const ses = app.context()
    await ses.route('**/*', async (route) => {
      const url = route.request().url()
      if (url.startsWith('file://') || url.startsWith('http://localhost') || url.startsWith('blob:') || url.startsWith('data:')) {
        return route.continue()
      }
      if (url.includes('brouter.de/brouter/profile/')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ profileid: 'custom_rp_e2e' })
        })
      }
      if (url.includes('brouter.de/brouter?lonlats=')) {
        const m = url.match(/lonlats=([^&]+)/)
        const pairs = (m ? decodeURIComponent(m[1]) : '116.39,39.9|116.41,39.91')
          .split('|')
          .map((p) => p.split(',').map(Number))
        const pts2d = fixtureRoadPath(pairs)
        let ele = 45
        const coords = pts2d.map((pt, i) => {
          if (i >= 4 && i <= 8) {
            const prev = pts2d[i - 1]
            const dM = Math.hypot((pt[0] - prev[0]) * 85000, (pt[1] - prev[1]) * 111000)
            ele += Math.round(Math.max(15, dM * 0.12))
          }
          return [pt[0], pt[1], ele]
        })
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            type: 'FeatureCollection',
            features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } }]
          })
        })
      }
      // Fast stub for map tiles/sprites/fonts so MapLibre completes style.load immediately without external stalls
      if (url.includes('/planet') && !url.includes('.pbf')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            tilejson: '3.0.0',
            tiles: ['https://tiles.openfreemap.org/planet/mock/{z}/{x}/{y}.pbf'],
            minzoom: 0,
            maxzoom: 14
          })
        })
      }
      if (url.endsWith('.pbf')) {
        return route.fulfill({ status: 200, contentType: 'application/x-protobuf', body: STUB_PBF })
      }
      if (url.includes('sprites') && url.endsWith('.json')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
      }
      if (url.includes('elevation-tiles-prod')) {
        return route.fulfill({ status: 200, contentType: 'image/png', body: STUB_PNG })
      }
      if (url.endsWith('.png') || url.includes('tile')) {
        return route.fulfill({ status: 204, body: '' })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
    })

    const win = await app.firstWindow()
    win.setDefaultTimeout(15000)
    win.on('pageerror', (err) => runtimeErrors.push(`pageerror: ${err.message}`))
    win.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) {
        runtimeErrors.push(`console.error: ${msg.text()}`)
      }
    })

    await win.waitForSelector(stressBaseline ? 'text=RoadPlan Studio' : '.brand-lockup strong', { timeout: 15000 })
    await win.waitForSelector('.maplibregl-canvas', { timeout: 15000 })
    const intro = win.getByTestId('meridian-intro')
    if (process.argv.includes('--intro')) {
      await win.emulateMedia({ reducedMotion: 'no-preference' })
      await win.addInitScript(() => {
        const observer = new MutationObserver(() => {
          const panel = document.querySelector('.meridian-intro[inert]')
          if (!panel) return
          window.openingReady = {
            at: performance.now(),
            capturesInput: panel.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2))
          }
          observer.disconnect()
        })
        observer.observe(document, { subtree: true, attributeFilter: ['inert'] })
      })
      const project = await win.evaluate(() => window.roadplan.openDefaultProject())
      await app.evaluate(({ ipcMain }, value) => {
        ipcMain.removeHandler('project:open-default')
        ipcMain.handle('project:open-default', async () => {
          if (globalThis.introWait) await globalThis.introWait
          return value
        })
      }, project)
      for (const action of ['auto', 'Escape', 'click']) {
        const start = Date.now()
        await win.reload({ waitUntil: 'domcontentloaded' })
        await intro.waitFor({ state: 'visible' })
        await win.locator('.maplibregl-canvas').waitFor({ state: 'attached' })
        assert.equal(await intro.locator('img, image, .brand-icon').count(), 0)
        assert.equal(await intro.locator('.mi-name').textContent(), 'Meridian')
        assert.equal(await intro.locator('.mi-zh').textContent(), '子午线')
        if (action === 'click') await win.mouse.click(120, 310)
        if (action === 'Escape') await win.keyboard.press('Escape')
        await intro.waitFor({ state: 'detached', timeout: action === 'auto' ? 5000 : 1000 })
        if (action === 'auto') {
          const ready = await win.evaluate(() => window.openingReady)
          assert.equal(ready.capturesInput, false)
          console.log('Opening interactive at', Math.round(ready.at), 'ms')
        }
        console.log('Opening', action, Date.now() - start, 'ms')
        await win.getByTestId('map-fullscreen').waitFor()
        assert.equal(await win.locator('[data-stop-coordinates]').count(), 0)
      }
      await app.evaluate(() => {
        globalThis.introWait = new Promise(resolve => { globalThis.releaseIntroProject = resolve })
      })
      await win.reload({ waitUntil: 'domcontentloaded' })
      await win.waitForSelector('.maplibregl-canvas')
      await win.waitForTimeout(3650)
      assert.equal(await intro.isVisible(), true, 'The original fixed-duration intro would have ended early')
      assert.equal(await intro.evaluate(el => el.inert), false)
      const resume = await win.evaluate(() => performance.now())
      await app.evaluate(() => globalThis.releaseIntroProject())
      await intro.waitFor({ state: 'detached', timeout: 1500 })
      const ready = await win.evaluate(() => window.openingReady)
      assert.equal(ready.capturesInput, false)
      console.log('Delayed project released after 3650 ms, interactive in', Math.round(ready.at - resume), 'ms')
      await win.emulateMedia({ reducedMotion: 'reduce' })
      await win.reload({ waitUntil: 'domcontentloaded' })
      await win.waitForSelector('.maplibregl-canvas')
      assert.equal(await intro.count(), 0)
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: intro without icon, parallel map startup, automatic finish, Esc, click, reduced motion')
      return
    }
    await intro.waitFor({ state: 'detached' })
    // Let MapLibre initialize and complete first idle/style.load cycle
    await win.waitForTimeout(800)

    const canvas = win.locator('.maplibregl-canvas')
    const surface = await canvas.boundingBox()
    const titleHeight = stressBaseline ? 0 : await win.evaluate(() => document.querySelector('.window-grip')?.offsetHeight ?? 0)
    const box = stressBaseline ? surface : { x: 352, y: 62 + titleHeight, width: surface.width - 416, height: surface.height - 242 - titleHeight }
    assert(box && box.width > 300 && box.height > 200, 'Map canvas bounding box invalid')
    const enableFixtureAmap = () => app.evaluate(({ shell }) => {
      globalThis.reviewTestOpenedUrls = []
      shell.openExternal = async (url) => { globalThis.reviewTestOpenedUrls.push(url) }
      process.env.AMAP_WEB_SERVICE_KEY = 'fixture-local-only'
    })
    const clickReviewStops = async (points = reviewStops) => {
      for (const [index, point] of points.entries()) {
        const pixel = await win.evaluate(({ point, fixed }) => {
          const m = window.__roadplanMap
          if (!fixed) m.jumpTo({ center: point, zoom: 18 })
          const p = m.project(point), rect = m.getCanvas().getBoundingClientRect()
          return { x: rect.x + p.x, y: rect.y + p.y }
        }, { point, fixed: progressiveStress })
        if (index === 0) await win.mouse.dblclick(pixel.x, pixel.y)
        else await win.mouse.click(pixel.x, pixel.y)
        await win.locator('[data-waypoint-index="' + index + '"]').waitFor()
      }
    }
    if (process.argv.includes('--map-geoip')) {
      const reset = async () => {
        await win.addInitScript(() => {
          for (const k of Object.keys(localStorage)) if (k.startsWith('meridian_map_view_v1:')) localStorage.removeItem(k)
        })
        await win.reload({ waitUntil: 'domcontentloaded' })
        await intro.waitFor({ state: 'detached' })
        await win.waitForFunction(() => window.__roadplanMap)
      }
      await app.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('map:startup-location')
        ipcMain.handle('map:startup-location', () => [113.94, 22.53])
      })
      await reset()
      await win.waitForFunction(() => Math.abs(window.__roadplanMap.getCenter().lng - 113.94) < .00001)
      await app.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('map:startup-location')
        ipcMain.handle('map:startup-location', () => new Promise(resolve => { globalThis.finishLocation = resolve }))
      })
      await reset()
      assert(await app.evaluate(() => typeof globalThis.finishLocation === 'function'))
      await win.evaluate(() => { window.__roadplanMap.jumpTo({ center: [115, 31] }) })
      await app.evaluate(() => { globalThis.finishLocation([113, 23]) })
      await win.waitForTimeout(250)
      assert.deepEqual(await win.evaluate(() => window.__roadplanMap.getCenter().toArray()), [115, 31])
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: GeoIP centered a fresh project, late position did not override navigation')
      return
    }
    if (process.argv.includes('--map-offset-far')) {
      await clickReviewStops([[9, 49.6], [9.16, 49.6]])
      const detail = win.getByTestId('stop-road-match-1')
      await detail.getByText('采用接道点').waitFor({ state: 'visible', timeout: 12000 })
      assert.equal(await detail.getAttribute('data-level'), 'far')
      assert.match(await detail.locator('summary').innerText(), /建议重选/)
      await detail.locator('summary').click()
      assert.equal(await detail.evaluate(el => el.open), false)
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: major offsets open by default and can be collapsed')
      return
    }
    if (process.argv.includes('--map-offset')) {
      await clickReviewStops([[9, 49.6], [9.16, 49.6]])
      const detail = win.getByTestId('stop-road-match-1')
      await detail.waitFor()
      assert.equal(await detail.evaluate(el => el.open), false)
      const pin = win.locator('button.matched-stop').first()
      await pin.waitFor()
      const original = win.locator('[data-stop-coordinates]').nth(1)
      const xy = await original.getAttribute('data-stop-coordinates')
      await win.evaluate(() => window.__roadplanMap.jumpTo({ center: [9.16, 49.6004], zoom: 16 }))
      await pin.click()
      await win.waitForFunction(() => document.querySelector('.road-match[open]') && !window.__roadplanMap.isMoving())
      const visible = await win.evaluate(() => {
        const stop = document.querySelector('[data-waypoint-index="1"]')
        const pin = document.querySelector('.matched-stop')
        const left = document.querySelector('#workbench').getBoundingClientRect().right
        const bottom = document.querySelector('.elevation-island').getBoundingClientRect().top
        return [stop, pin].every(el => {
          const rect = el.getBoundingClientRect()
          return rect.left > left && rect.right < innerWidth && rect.top > 0 && rect.bottom < bottom
        })
      })
      assert(visible, 'Both the selected point and its matched road must remain visible')
      assert.equal(await original.getAttribute('data-stop-coordinates'), xy)
      assert.equal(await win.locator('[data-stop-coordinates]').count(), 2)
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: offset pin opens details and fits both points without editing stops')
      return
    }
    if (process.argv.includes('--map-input')) {
      const camera = () => win.evaluate(() => {
        const map = window.__roadplanMap
        return { center: map.getCenter().toArray(), zoom: map.getZoom(), double: !!map.doubleClickZoom.isEnabled(),
          pinch: map.touchZoomRotate.isEnabled(), wheel: map.scrollZoom.isEnabled(), pan: map.dragPan.isEnabled() }
      })
      const start = await camera()
      assert.deepEqual(start, { center: [120, 30], zoom: 11, double: false, pinch: true, wheel: true, pan: true })
      const sidebar = win.locator('#workbench')
      const north = win.getByTestId('map-north-up').locator('.maplibregl-ctrl-icon')
      assert.equal(await north.evaluate(el => getComputedStyle(el, '::before').content), '"N"')
      assert.notEqual(await sidebar.evaluate(el => getComputedStyle(el).boxShadow), 'none')
      await win.getByTitle('收起侧栏').click()
      await win.waitForFunction(() => {
        const r = document.querySelector('#workbench').getBoundingClientRect()
        return r.right > 20 && r.right < 32
      })
      assert(await win.getByTestId('elevation-island').isVisible())
      assert(await win.getByTestId('map-top-down').isVisible())
      await win.getByTitle('展开侧栏').click()
      await win.getByRole('button', { name: /手动模式，逐点连线/ }).click()
      await win.getByRole('button', { name: /手动模式已开启/ }).click()
      assert.deepEqual(await camera(), start)
      const cdp = await win.context().newCDPSession(win)
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 })
      // A hidden Electron window may deliver each emulated event a second apart.
      let stamp = Date.now() / 1000
      const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints, timestamp: stamp += .06 })
      const p = { x: Math.round(surface.width * .56), y: Math.round(surface.height * .42) }
      const tap = async point => { await touch('touchStart', point); await touch('touchEnd') }
      const pins = win.locator('[data-waypoint-index]')
      await tap(p)
      assert.equal(await pins.count(), 0)
      await tap({ ...p, y: p.y + 2 })
      await pins.first().waitFor()
      await win.waitForTimeout(400)
      assert.equal(await pins.count(), 1)
      assert.deepEqual(await camera(), start)
      await tap({ ...p, x: p.x + 90 })
      await pins.nth(1).waitFor()
      await win.waitForFunction(() => document.querySelectorAll('[data-stop-coordinates]')[1].title.includes('原始选点'))
      assert.equal(await pins.count(), 2)
      const pinned = await win.locator('[data-stop-coordinates]').nth(1).getAttribute('data-stop-coordinates')
      const match = await win.evaluate(() => {
        const pin = document.querySelector('[data-waypoint-index="1"]').getBoundingClientRect()
        const [lat, lon] = document.querySelectorAll('[data-stop-coordinates]')[1].dataset.stopCoordinates.split(',').map(Number)
        const at = window.__roadplanMap.project([lon, lat])
        return Math.hypot(pin.left + pin.width / 2 - at.x, pin.top + pin.height / 2 - at.y)
      })
      assert(match < 1.5, 'Marker should sit on the confirmed road endpoint')
      await tap({ ...p, x: p.x + 160, y: p.y + 84 })
      await pins.nth(2).waitFor()
      await win.waitForFunction(() => document.querySelectorAll('[data-stop-coordinates]')[2].title.includes('原始选点'))
      assert.equal(await win.locator('[data-stop-coordinates]').nth(1).getAttribute('data-stop-coordinates'), pinned)
      await win.getByRole('button', { name: '清空路线' }).click()
      await touch('touchStart', { ...p, x: p.x - 40 }, { ...p, x: p.x + 40 })
      for (let d = 50; d <= 100; d += 10) await touch('touchMove', { ...p, x: p.x - d }, { ...p, x: p.x + d })
      await touch('touchEnd')
      await win.waitForFunction(z => window.__roadplanMap.getZoom() > z, start.zoom)
      assert.equal(await pins.count(), 0)
      await cdp.detach()
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: fallback, north, panel, manual mode, touch start, one pin per tap, snapped via and pinch zoom')
      return
    }
    if (process.argv.includes('--map-fullscreen')) {
      const enter = win.getByTestId('map-fullscreen')
      const inMode = on => win.locator('main[data-map-fullscreen="' + on + '"]').waitFor({ state: 'attached' })
      const workspace = win.locator('#workbench')
      const toolbar = win.locator('[aria-label="项目与地图"]')
      const panels = [workspace, toolbar, win.getByTestId('elevation-island'),
        win.locator('[data-map-widget="search"]'), win.locator('.maplibregl-ctrl-zoom-in')]
      const roads = () => win.evaluate(async () => (await window.__roadplanMap.getSource('planner-route').getData()).features)
      const renderedRoad = (minVertices) => win.evaluate(async count => {
        const map = window.__roadplanMap
        const source = map.getSource('planner-route')
        const deadline = performance.now() + 15000
        while (performance.now() < deadline) {
          const { features } = await source.getData()
          const path = features[0]?.geometry.coordinates
          if (path?.length > count && features.length === 1 && !features[0].properties.isPending && source.loaded() &&
              map.queryRenderedFeatures(map.project(path[Math.floor(path.length / 2)]), { layers: ['planner-route-line'] }).length) {
            return features
          }
          await new Promise(resolve => requestAnimationFrame(resolve))
        }
        throw Error('The completed road geometry was not rendered')
      }, minVertices)
      const frame = () => app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows()[0]
        return { bounds: w.getBounds(), fullscreen: w.isFullScreen(), menu: w.isMenuBarVisible(), autoHide: w.isMenuBarAutoHide() }
      })
      const initial = await frame()
      if (process.platform === 'win32') {
        assert.equal(initial.menu, false)
        assert.equal(initial.autoHide, false)
        const grip = win.locator('.window-grip')
        panels.push(grip)
        assert.equal(await grip.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
        assert.equal(await win.locator('.window-titlebar').count(), 0)
        const controls = win.getByTestId('window-controls')
        const right = await win.evaluate(() => window.innerWidth)
        for (const offset of [120, 72, 24]) {
          await win.mouse.move(right - offset, 85)
          await controls.waitFor({ state: 'hidden' })
          await win.mouse.move(right - offset, 27)
          await controls.waitFor({ state: 'visible', timeout: 280 })
        }
        await win.mouse.move(right - 24, 85)
        await controls.waitFor({ state: 'hidden' })
        console.log('E2E: all three window buttons appeared on direct entry below the top edge')
      }
      const triggerBounds = await enter.boundingBox()
      await enter.click()
      await inMode(true)
      assert.equal(await enter.getAttribute('data-mode'), 'windowed')
      assert.deepEqual(await enter.boundingBox(), triggerBounds)
      assert.deepEqual(await frame(), initial)
      for (const panel of panels) await panel.waitFor({ state: 'hidden' })
      await win.waitForFunction(() => !window.__roadplanMap.isMoving())
      const rect = await canvas.boundingBox()
      await win.mouse.dblclick(90, rect.height * .55)
      await win.locator('[data-waypoint-index="0"]').waitFor()
      await win.mouse.click(rect.width * .65, rect.height * .55)
      await win.locator('[data-waypoint-index="1"]').waitFor()
      const before = await renderedRoad(2)
      const hit = await win.evaluate(path => {
        const m = window.__roadplanMap
        const point = m.project(path[Math.floor(path.length / 2)])
        const r = m.getCanvas().getBoundingClientRect()
        return [point.x + r.left, point.y + r.top]
      }, before[0].geometry.coordinates)
      await win.mouse.move(...hit)
      await win.mouse.down()
      await win.mouse.move(hit[0] + 15, hit[1] - 65, { steps: 5 })
      await win.mouse.up()
      const changed = await renderedRoad(before[0].geometry.coordinates.length)
      await inMode(true)
      await win.keyboard.press('Escape')
      await inMode(false)
      for (const panel of panels) await panel.waitFor({ state: 'visible' })
      assert.equal(await win.locator('[data-stop-coordinates]').count(), 2)
      assert.deepEqual(await roads(), changed)
      const input = win.locator('[data-map-widget="search"] input').first()
      await input.focus()
      await win.keyboard.press('f')
      assert.equal(await input.inputValue(), 'f')
      await inMode(false)
      await canvas.focus()
      await win.keyboard.press('f')
      await inMode(true)
      const revealActions = async () => {
        const center = await win.evaluate(() => window.innerWidth / 2)
        await win.mouse.move(center, 90)
        await win.mouse.move(center, 8, { steps: 6 })
        await win.getByTestId('map-fullscreen-exit').waitFor()
      }
      await revealActions()
      await win.getByRole('button', { name: '手动模式', exact: true }).click()
      await revealActions()
      await win.getByRole('button', { name: '取消手动模式', exact: true }).waitFor()
      await win.keyboard.press('Escape')
      await inMode(true)
      await win.getByRole('group', { name: '全屏操作' }).getByRole('button', { name: '手动模式', exact: true }).waitFor()
      await win.getByTestId('map-fullscreen-exit').click()
      await inMode(false)
      assert.equal(await input.inputValue(), 'f')
      assert.deepEqual(await roads(), changed)
      const search = win.getByTestId('map-fullscreen-search')
      const topInput = search.locator('input').first()
      const edge = async () => {
        await win.mouse.move(90, 160)
        await win.mouse.move(90, 6)
        await search.waitFor()
      }
      await enter.click()
      await inMode(true)
      assert.deepEqual(await frame(), initial)
      for (const panel of panels) await panel.waitFor({ state: 'hidden' })
      await win.mouse.move(rect.width - 5, 320)
      await toolbar.waitFor()
      assert(await workspace.isHidden())
      const picker = toolbar.getByRole('combobox', { name: '底图', exact: true })
      const options = win.getByRole('listbox', { name: '选择底图' })
      await picker.click()
      await options.waitFor()
      assert.equal(await options.getByRole('option').count(), 6)
      await win.mouse.move(410, 260)
      await win.waitForTimeout(1250)
      assert(await options.isVisible())
      await win.keyboard.press('Escape')
      await options.waitFor({ state: 'hidden' })
      await inMode(true)
      await win.mouse.move(430, 275)
      await toolbar.waitFor({ state: 'hidden' })
      await edge()
      await win.mouse.move(90, 160)
      await search.waitFor({ state: 'hidden' })
      await edge()
      await topInput.fill('f')
      await topInput.press('x')
      await topInput.press('Control+z')
      await win.mouse.move(120, 280)
      assert.equal(await topInput.inputValue(), 'f')
      await win.keyboard.press('Escape')
      await search.waitFor({ state: 'hidden' })
      await inMode(true)
      await edge()
      await topInput.fill('28.680500, 115.840100')
      await topInput.press('Enter')
      await search.getByRole('button', { name: '设为起点' }).waitFor()
      await win.waitForFunction(() => !window.__roadplanMap.isMoving())
      await win.mouse.click(120, 270)
      await search.waitFor({ state: 'hidden' })
      assert.deepEqual(await roads(), changed)
      assert.equal(await win.locator('[data-waypoint-index]').count(), 2)
      await win.keyboard.press('Escape')
      await inMode(false)
      await win.keyboard.press('Shift+f')
      await inMode(true)
      assert.deepEqual(await frame(), initial)
      await edge()
      await topInput.fill('28.680500, 115.840100')
      await topInput.press('Enter')
      await search.getByText('坐标', { exact: true }).click()
      await win.mouse.move(80, 375)
      await search.waitFor({ state: 'hidden' })
      assert.deepEqual(await roads(), changed)
      await edge()
      await topInput.fill('28.680500, 115.840100')
      await topInput.press('Enter')
      await search.getByRole('button', { name: '设为起点' }).click()
      await search.waitFor({ state: 'hidden' })
      await inMode(true)
      await win.keyboard.press('Escape')
      await inMode(false)
      assert.equal(await input.inputValue(), 'f')
      assert.match(await win.locator('[data-stop-coordinates]').first().getAttribute('data-stop-coordinates'), /28\.6805.*115\.8401/)
      assert.deepEqual(await frame(), initial)
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: window chrome, fullscreen editing, windowed focus, top-edge search, cancel, waypoint selection and restoration')
      return
    }
    if (process.argv.includes('--port-transfer')) {
      await clickReviewStops([[114.118, 22.548], [114.119060, 22.503143]])
      await win.locator('[data-leg-mode=transfer]').waitFor()
      await win.waitForFunction(async () => {
        const data = await window.__roadplanMap.getSource('planner-route').getData()
        return data.features.length === 2 && data.features.every(f => f.properties.legIndex !== 1)
      })
      assert.equal(await win.locator('[data-stop-coordinates]').count(), 4)
      await win.getByRole('button', { name:'就近接续' }).click()
      await win.getByText(/就近经.*换乘/).first().waitFor()
      assert.equal(await win.locator('[data-stop-coordinates]').count(), 4)
      assert.equal(await win.getByText('未接通', { exact: true }).count(), 0)
      const output = path.join(tmpUserData, 'transfer.gpx')
      await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, output)
      await win.getByRole('button', { name: 'GPX', exact: true }).click()
      await win.getByText(/已导出 分段 GPX/).first().waitFor()
      assert.equal(fs.readFileSync(output, 'utf8').match(/<trkseg>/g)?.length, 2)
      await assertIsolated()
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: two riding legs, four stops, no fictitious road at the port, one GPX with two tracks')
      return
    }
    if (process.argv.includes('--elevation-click')) {
      let release
      routeGate = new Promise(resolve => { release = resolve })
      try {
        await clickReviewStops([[9, 49.6], [9.16, 49.6]])
        const bar = win.getByTestId('leg-progress-0')
        await bar.waitFor()
        assert.equal(await win.getByTestId('map-activity').count(), 0)
        assert.equal(await bar.getAttribute('role'), 'progressbar')
        assert.match(await bar.innerText(), /^\d+%$/)
        assert.equal(parseInt(await bar.innerText()), Number(await bar.getAttribute('aria-valuenow')))
      } finally { release(); routeGate = undefined }
      const chart = win.getByTestId('elevation-chart-container').locator('canvas')
      await chart.waitFor()
      await win.waitForTimeout(450)
      const frame = await chart.boundingBox()
      const at = part => win.mouse.move(frame.x + part * frame.width, frame.y + .38 * frame.height)
      await win.evaluate(() => {
        window.__elevationMoves = 0
        window.__roadplanMap.on('movestart', () => { window.__elevationMoves++ })
      })
      const camera = () => win.evaluate(() => ({
        center: window.__roadplanMap.getCenter().toArray(), moves: window.__elevationMoves
      }))
      const stationary = async expected => {
        await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        assert.deepEqual(await camera(), expected)
      }
      const settled = async (before, part) => {
        // A hidden window can deliver MapLibre's final animation frame well after the nominal 60 ms.
        await win.waitForFunction(moves => window.__elevationMoves > moves && !window.__roadplanMap.isMoving(),
          before.moves, { polling: 40, timeout: 10000 })
        const after = await camera()
        const [lon, lat] = after.center
        assert(Math.abs(lon - (9 + .16 * part)) < .02 && Math.abs(lat - 49.6) < .00001)
        return after
      }
      const first = await camera()
      await at(.26)
      await stationary(first)
      await win.mouse.down()
      const hit = await settled(first, .26)
      await at(.67)
      const dragged = await settled(hit, .67)
      await win.mouse.up()
      await at(.45)
      await stationary(dragged)
      await win.mouse.down()
      const held = await settled(dragged, .45)
      await win.evaluate(() => window.dispatchEvent(new Event('blur')))
      await at(.75)
      await win.mouse.up()
      await stationary(held)
      await chart.focus()
      assert.equal(await chart.getAttribute('role'), 'slider')
      const distance = async () => Number(await chart.getAttribute('aria-valuenow'))
      await chart.press('End')
      const lastDistance = await distance()
      await chart.press('Home')
      const firstDistance = await distance()
      assert(firstDistance < lastDistance)
      await chart.press('ArrowRight')
      assert((await distance()) > firstDistance)
      await chart.press('Tab')
      await assertIsolated()
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: per-leg progress, hover stationary, press and drag linked to map, release and blur stop tracking', first, hit, dragged)
      return
    }
    if (process.argv.includes('--long-drag')) {
      const pins = [[9, 49.6], [10.7, 49.6]]
      await clickReviewStops(pins)
      await win.waitForFunction(async () => (await window.__roadplanMap.getSource('planner-route').getData())
        .features.some(f => f.geometry.coordinates.length >= 13))
      const hit = await win.evaluate(() => {
        const map = window.__roadplanMap, rect = map.getCanvas().getBoundingClientRect()
        map.jumpTo({ center: [9.852, 49.6], zoom: 12 })
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
      })
      await win.waitForFunction(() => {
        const map = window.__roadplanMap
        return map.queryRenderedFeatures(map.project(map.getCenter()), { layers: ['planner-route-line'] }).length
      })
      const target = await win.evaluate(({ x, y }) => {
        const map = window.__roadplanMap, rect = map.getCanvas().getBoundingClientRect()
        return map.unproject([x - rect.left, y - 80 - rect.top]).toArray()
      }, hit)
      await win.mouse.move(hit.x, hit.y)
      await win.mouse.down()
      await win.mouse.move(hit.x, hit.y - 80, { steps: 6 })
      await win.waitForFunction(async () => (await window.__roadplanMap.getSource('planner-preview').getData()).features.length > 0)
      routeGate = new Promise(resolve => { releaseRouteGate = resolve })
      const initialRequests = graphRequests
      try {
        await win.mouse.up()
        await win.getByText(/改道算路中/).first().waitFor()
        await win.waitForTimeout(500)
        assert(graphRequests > initialRequests, 'The formal bend solve is pending')
        await win.evaluate(() => window.__roadplanMap.jumpTo({ center: [10.78, 49.6], zoom: 14 }))
        await win.mouse.click(hit.x, hit.y)
        await win.locator('[data-waypoint-index="2"]').waitFor()
      } finally {
        releaseRouteGate()
        routeGate = undefined
      }
      await win.waitForFunction(async ([lon, lat]) => {
        const roads = (await window.__roadplanMap.getSource('planner-route').getData()).features
        return roads.some(f => f.properties.legIndex === 1) && roads.some(f => f.properties.legIndex === 0 &&
          f.geometry.coordinates.some(([x, y]) => Math.hypot(x - lon, y - lat) < 0.00002))
      }, target)
      await win.getByText(/改道算路中/).first().waitFor({ state: 'detached' })
      await assertIsolated()
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: 122 km drag kept the release point after adding the next stop during a delayed solve')
      return
    }
    if (process.argv.includes('--bend-geometry')) {
      const pins = [[9, 49.6], [9.005, 49.601], [9.01, 49.6]]
      const solve = (shapes) => win.evaluate(({ pins, shapes }) => window.roadplan.computeRoute(pins, 'cycle-shortest',
        { requestKey: 'desktop-geometry', dragEdit: true, shapeIndices: shapes }), { pins, shapes })
      bendGeometry = 'spur'
      const start = graphRequests
      const fixed = await solve([0])
      assert.deepEqual(fixed.removedShapeIndices, [0])
      assert(fixed.coordinates.every(p => Math.abs(p[1] - pins[0][1]) < 1e-6))
      assert.equal(fixed.source, 'online-brouter')
      assert(graphRequests - start <= 6)
      const deliberate = await solve([])
      assert.equal(deliberate.coordinates.length, 5)
      assert.equal(deliberate.removedShapeIndices, undefined)
      bendGeometry = 'hairpin'
      const retained = await solve([0])
      assert.equal(retained.removedShapeIndices, undefined)
      assert.equal(retained.coordinates.length, 5)
      assert(retained.ascentM > 0)
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: spur removed, intentional stop and climbing hairpin retained', retained.ascentM + 'm')
      return
    }
    if (process.argv.includes('--places-only')) {
      await app.evaluate(({ net }) => {
        globalThis.placeCalls = 0
        const fetch = net.fetch.bind(net)
        net.fetch = async (url, options) => {
          const u = new URL(String(url))
          if (u.hostname !== 'photon.komoot.io' || u.pathname !== '/reverse') return fetch(url, options)
          globalThis.placeCalls++
          const lon = Number(u.searchParams.get('lon'))
          const properties = { state: '山东省', city: '临沂市', district: lon < 118.40 ? '兰山区' : '河东区',
            suburb: lon < 118.35 ? '兰山街道' : lon < 118.40 ? '柳青街道' : '九曲街道' }
          return Response.json({ features: [{ properties }] })
        }
      })
      assert.equal(await win.locator('.brand-lockup strong').innerText(), 'Meridian')
      assert.equal(await win.locator('.brand-lockup span').innerText(), '子午线')
      await clickReviewStops([[118.334, 35.064], [118.371, 35.119], [118.413, 35.084]])
      const names = win.locator('.stop-title')
      await names.nth(2).waitFor()
      await win.getByTestId('leg-routing-details-1').waitFor()
      const expected = ['兰山街道', '柳青街道', '九曲街道']
      assert.deepEqual(await names.allTextContents(), expected)
      assert.deepEqual(await win.locator('.stop-region').allTextContents(), ['山东 · 临沂 兰山区', '山东 · 临沂 兰山区', '山东 · 临沂 河东区'])
      const firstStop = win.locator('[data-stop-coordinates]').first()
      const coords = (await firstStop.getAttribute('data-stop-coordinates')).split(',').map(n => Number(n).toFixed(6)).join(', ')
      assert((await firstStop.getAttribute('title')).includes(coords + ' · 右键复制坐标'))
      await win.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true, value: async text => { window.copiedStop = text }
      }))
      await firstStop.click({ button: 'right' })
      assert.equal(await win.evaluate(() => window.copiedStop), coords)
      const distance = await win.getByTestId('plan-distance').innerText()
      assert.notEqual(distance, '—')
      for (const theme of ['light', 'dark']) {
        if (theme === 'dark') await win.getByTestId('theme-toggle').click()
        await win.mouse.move(box.x + 40, box.y + 70)
        await win.waitForTimeout(250)
        const fill = theme === 'dark' ? 'rgb(7, 131, 94)' : 'rgb(5, 150, 105)'
        for (const selector of ['.strategy [aria-pressed=true]', '.export-fit']) {
          assert.equal(await win.locator(selector).evaluate(el => getComputedStyle(el).backgroundColor), fill)
        }
        assert.equal(await win.locator('.mode-switch [aria-pressed=true]').evaluate(el => getComputedStyle(el).fontWeight), '550')
        if (theme === 'dark') assert.equal(await win.locator('.brand-lockup span').evaluate(el => getComputedStyle(el).opacity), '1')
        assert.deepEqual(await win.evaluate(() => [...document.querySelectorAll('.brand-lockup, .mode-switch button, .stop-title, .stop-region')]
          .filter(el => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1).map(el => el.textContent)), [])
        const bounds = await win.locator('aside').boundingBox()
        const png = await app.evaluate(async ({ BrowserWindow }, box) => {
          const contents = BrowserWindow.getAllWindows()[0].webContents
          const image = await contents.capturePage(box, { stayHidden: true, stayAwake: true })
          return image.toPNG().toString('base64')
        }, { x: 0, y: 0, width: Math.round(bounds.width + 24), height: Math.round(bounds.height + 24) })
        fs.writeFileSync(path.join(rootDir, 'dist', 'meridian-stops-' + theme + '.png'), Buffer.from(png, 'base64'))
      }
      assert.equal(await app.evaluate(() => globalThis.placeCalls), 3)
      await app.evaluate(({ ipcMain }) => {
        for (const channel of ['place:reverse', 'route:compute']) {
          ipcMain.removeHandler(channel)
          ipcMain.handle(channel, () => { globalThis.placeCalls++; return null })
        }
      })
      await win.reload()
      await names.nth(2).waitFor()
      assert.deepEqual(await names.allTextContents(), expected)
      assert.equal(await win.getByTestId('plan-distance').innerText(), distance)
      assert.equal(await app.evaluate(() => globalThis.placeCalls), 3)
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: branded header, names, two themes and draft reopened without lookup or routing', distance)
      return
    }
    const openDetails = async (details) => {
      if (!await details.evaluate((el) => el.open)) await details.locator('summary').click()
    }
    if (process.argv.includes('--long-merge')) {
      await clickReviewStops([[5, 45], [7, 45], [9, 45], [11, 45]])
      await win.getByTestId('leg-routing-details-2').waitFor()
      const distance = win.getByTestId('plan-distance')
      const initial = await distance.innerText()
      assert(parseFloat(initial) > 450, initial)
      const before = graphRequests
      await win.getByRole('button', { name: '管理路书与分段' }).click()
      await win.getByTitle('合并两段及以上连续路线').click()
      await win.locator('button:has-text("全部合并")').click()
      await win.waitForSelector('text=途经点 (2)', { timeout: 5000 })
      assert.equal(await distance.innerText(), initial)
      assert.equal(await win.getByTestId('leg-limit-0').count(), 0)
      assert.equal(graphRequests, before)
      await win.waitForTimeout(300)
      await win.reload()
      const details = win.getByTestId('leg-routing-details-0').locator('details')
      await details.waitFor()
      assert.equal(await distance.innerText(), initial)
      assert.equal(graphRequests, before)
      await openDetails(details)
      await win.getByTestId('retry-leg-0').click()
      await win.waitForFunction(() => !document.querySelector('[data-testid="leg-progress-0"]') &&
        !!document.querySelector('[data-testid="retry-leg-0"]:enabled'))
      assert(graphRequests >= before + 3)
      assert.equal(await distance.innerText(), initial)
      const bytes = {}
      for (const format of ['fit', 'gpx']) {
        const output = path.join(tmpUserData, 'merged.' + format)
        await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, output)
        await win.getByRole('button', { name: format === 'fit' ? 'FIT 路书' : 'GPX', exact: true }).click()
        for (let i = 0; i < 50 && !fs.existsSync(output); i++) await win.waitForTimeout(100)
        bytes[format] = fs.statSync(output).size
        assert(bytes[format] > 0)
        if (format === 'gpx') assert.equal(fs.readFileSync(output, 'utf8').match(/<trkpt /g)?.length, 37)
      }
      assert.deepEqual(runtimeErrors, [])
      console.log('E2E PASS: three sections merged, draft restored, rerouted and exported', initial, bytes)
      return
    }
    const showFerry = async (testId) => {
      await win.getByTestId(testId).waitFor({ state: 'attached' })
      await openDetails(win.getByTestId('leg-routing-details-0').locator('details'))
    }
    const verifyAmapReviewLink = async (reviewCard) => {
      await openDetails(reviewCard)
      const reviewLink = reviewCard.getByRole('link', { name: '高德自行车' })
      const reviewUrl = new URL(await reviewLink.getAttribute('href'))
      assert.strictEqual(reviewUrl.origin + reviewUrl.pathname, 'https://www.amap.com/ssr/embed/dir')
      assert.strictEqual(reviewUrl.searchParams.get('type'), 'ride')
      assert.strictEqual(reviewUrl.searchParams.get('ride_type'), 'bike')
      assert.strictEqual((await app.evaluate(() => globalThis.reviewTestOpenedUrls)).length, 0, 'Review opens only on click')
      await reviewLink.click()
      assert.strictEqual(await app.evaluate(() => globalThis.reviewTestOpenedUrls[0]), reviewUrl.href)
    }
    const verifyLocalStatusModal = async () => {
      await win.getByRole('button', { name: '算路与缓存', exact: true }).click()
      await win.getByText('本地 BRouter 算路与缓存', { exact: true }).waitFor({ timeout: 5000 })
      await moveHandle(win, win.locator('#studio-dialog-title'), 42, 0)
      const preference = win.getByLabel('算路优先级')
      assert.equal(await preference.inputValue(), 'smart')
      await preference.selectOption('local')
      assert.equal(await preference.inputValue(), 'local')
      await preference.selectOption('online')
      assert.equal(await preference.inputValue(), 'online')
      await preference.selectOption('smart')
      const logs = win.getByTestId('routing-logs')
      const entries = logs.getByTestId('routing-log-entry')
      await entries.first().waitFor()
      assert((await entries.count()) <= 30)
      await entries.first().locator('summary').click()
      assert.match(await entries.first().innerText(), /首线|BRF 上传|服务暂不可用/)
      assert.equal(await win.getByText('算路记录', { exact: true }).count(), 0)
      assert.equal(await win.getByText('通行待核', { exact: true }).count(), 0)
      await logs.getByRole('button', { name: '清空日志' }).click()
      assert.equal(await entries.count(), 0)
      const localStatus = await win.evaluate(() => window.roadplan.getLocalRoutingStatus())
      const statusText = {
        ready: localStatus.running ? '本地引擎正在运行' : '本地引擎就绪', missing: '尚无本地瓦片',
        invalid: '本地 BRouter 资源不完整', unavailable: '内置 Java 运行时不可用'
      }
      const localStatusLabel = win.getByTestId('local-road-map-status')
      await localStatusLabel.filter({ hasText: statusText[localStatus.state] }).waitFor()
      assert.equal(await localStatusLabel.innerText(), statusText[localStatus.state])
      await win.getByText(`内置 ${localStatus.segments.bundled.length} 块`, { exact: true }).waitFor()
      if (localStatus.cache) await win.getByText(/^非内置缓存 /).waitFor()
      else await win.getByText(`已缓存 ${localStatus.segments.cached.length} 块`, { exact: true }).waitFor()
    }
    if (progressiveStress) {
      await enableFixtureAmap()
      const frames = []
      win.on('console', msg => {
        const prefix = 'route:first-frame '
        if (msg.text().startsWith(prefix)) frames.push(JSON.parse(msg.text().slice(prefix.length)).firstRouteVisibleMs)
      })
      const pins = Array.from({ length: 5 }, (_, i) => [116.31 + .022 * i, 39.91 + .004 * i])
      await win.evaluate(pins => {
        const m = window.__roadplanMap
        m.fitBounds([pins[0], pins.at(-1)], { padding: document.querySelector('.workbench') ? { left:400, right:100, top:100, bottom:205 } : 115, duration:0 })
      }, pins)
      // Let tiles and labels for the fixed camera settle before timing pins.
      await win.waitForFunction(() => window.__roadplanMap.loaded() && !window.__roadplanMap.isMoving())
      const start = performance.now()
      await clickReviewStops(pins)
      const lines = () => win.evaluate(async () => (await window.__roadplanMap.getSource('planner-route').getData())
        .features.map(f => f.geometry.coordinates))
      await win.getByTestId('leg-routing-details-3').waitFor({ state:'attached', timeout:20000 })
      if (stressBaseline) await win.getByTestId('route-review').nth(3).waitFor({ state:'attached', timeout:20000 })
      await win.waitForFunction(async () => {
        const fc = await window.__roadplanMap.getSource('planner-route').getData()
        const visible = fc.features.filter(f => !f.properties.isPending && f.geometry.coordinates.length > 2)
        return new Set(visible.map(f => f.properties.legIndex)).size === 4 &&
          document.querySelectorAll('[data-testid^="leg-routing-details-"]').length === 4
      }, undefined, { timeout: 20000 })
      const readyMs = Math.round(performance.now() - start)
      await win.waitForFunction(() => {
        const roads = window.__roadplanMap.queryRenderedFeatures({ layers:['planner-route-line'] })
        return new Set(roads.map(f => f.properties.legIndex)).size === 4
      })
      const allVisible = Math.round(performance.now() - start)
      const pending = await win.locator('[data-testid^="review-pending-"]').count()
      assert.equal(pending,stressBaseline ? 0 : 4)
      assert(fixtureAmapRequests > 0, 'An old provider review is held in the server')
      const before = await lines()
      assert(before.every(line => line.length > 2))
      if (stressBaseline) {
        assert.equal(await win.getByTestId('route-review').count(), 4)
        assert.equal(fixtureAmapRequests, 4)
        await assertIsolated()
        assert.deepEqual(runtimeErrors,[])
        console.log('E2E PASS baseline', JSON.stringify({ pins:pins.length,readyMs,allVisible, pending, graphRequests, fixtureAmapRequests }))
        return
      }
      const hit = await win.evaluate(point => {
        const m = window.__roadplanMap
        m.jumpTo({ center:point,zoom:15 })
        const rect = m.getCanvas().getBoundingClientRect()
        return { x:rect.x + rect.width/2, y:rect.y + rect.height/2 }
      },before[0][6].slice(0,2))
      await win.waitForFunction(() => {
        const m = window.__roadplanMap
        return m.queryRenderedFeatures(m.project(m.getCenter()), {layers:['planner-route-line']}).length
      })
      await win.mouse.move(hit.x,hit.y)
      await win.mouse.down()
      await win.mouse.move(hit.x + 10,hit.y - 55,{steps:5})
      await win.mouse.up()
      await win.waitForFunction(async () =>
        (await window.__roadplanMap.getSource('planner-route').getData()).features.some(f => f.geometry.coordinates.length > 13))
      await win.locator('[data-cycling-strategy="cycle-shortest"]').first().click()
      await win.getByTitle('撤销 (Ctrl+Z)').click()
      await win.getByTitle('清空路线').click()
      releaseReview()
      await win.waitForTimeout(1250)
      assert.equal((await lines()).length,0)
      assert.equal(await win.locator('[data-testid^="review-pending-"]').count(),0)
      assert.equal(await win.getByTestId('route-review').count(),0)
      await assertIsolated()
      assert.deepEqual(runtimeErrors,[])
      console.log('E2E PASS progressive',JSON.stringify({pins:pins.length,readyMs,allVisible,pending,graphRequests,
        fixtureAmapRequests,firstFramesMs:frames.slice(0,4),staleOverwrites:0,actions:['bend','globalStrategy','undo','clear']}))
      return
    }
    if (process.argv.includes('--routing-contract-only')) {
      await enableFixtureAmap()
      reviewBridge = true
      await clickReviewStops()
      const reviewCard = win.getByTestId('route-review').first()
      await reviewCard.waitFor({ timeout: 20000 })
      await verifyAmapReviewLink(reviewCard)
      assert(fixtureAmapRequests > 0, 'A configured fixture key must trigger the supplementary AMap lookup')
      await verifyLocalStatusModal()
      await assertIsolated()
      assert.deepEqual(runtimeErrors, [])
      console.log(`E2E PASS: AMap review card link (${fixtureAmapRequests} local fixture requests) and LOCAL_ROUTING_STATUS panel.`)
      return
    }
    assert.equal(await win.title(), 'Meridian · 子午线')
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()), 'Meridian · 子午线')
    assert.deepEqual({ ...surface, width: Math.round(surface.width), height: Math.round(surface.height) }, await win.evaluate(() => ({ x: 0, y: 0, width: innerWidth, height: innerHeight })))
    const root = win.locator('html')
    const themeButton = win.getByTestId('theme-toggle')
    assert.equal(await root.getAttribute('data-theme'), 'light')
    const palette = () => win.evaluate(() => {
      const sidebar = document.querySelector('aside')
      const style = getComputedStyle(sidebar)
      const search = document.querySelector('[data-map-widget="search"]').getBoundingClientRect()
      const controls = ['.search-bar', '.project-action', '.theme-toggle', '.maplibregl-ctrl-group', '.fullscreen-trigger']
      const ctx = document.createElement('canvas').getContext('2d')
      const alpha = el => {
        ctx.clearRect(0, 0, 1, 1)
        ctx.fillStyle = getComputedStyle(el).backgroundColor
        ctx.fillRect(0, 0, 1, 1)
        return ctx.getImageData(0, 0, 1, 1).data[3]
      }
      const right = document.querySelector('[aria-label="项目与地图"]').getBoundingClientRect()
      const bounds = sidebar.getBoundingClientRect()
      const elevation = document.querySelector('[data-testid="elevation-island"]').getBoundingClientRect()
      return { glass: style.backgroundColor, ink: style.color, filter: style.backdropFilter,
        sidebar: [bounds.left, bounds.top, bounds.width, innerHeight - bounds.bottom].map(Math.round),
        opaqueTools: controls.filter(selector => alpha(document.querySelector(selector)) >= alpha(sidebar)),
        clear: search.top === bounds.top && right.top === bounds.top &&
          search.left > bounds.right && search.right < right.left && elevation.left > bounds.right,
        stored: localStorage.getItem('meridian_theme') }
    })
    const light = await palette()
    assert.deepEqual(light.sidebar, [12, 12 + titleHeight, 328, 12])
    assert.deepEqual(light.opaqueTools, [])
    assert(light.clear && light.filter.includes('blur(24px)'))
    const routingButton = win.getByRole('button', { name: '算路与缓存', exact: true })
    const passage = win.getByTestId('passage-settings')
    const choosePassage = async (river, mountain, expected) => {
      await routingButton.click()
      const group = label => passage.getByRole('group', { name: label })
      const save = passage.getByRole('button', { name: '保存偏好' })
      assert(await save.isDisabled())
      await group('跨河偏好').getByRole('button', { name: river }).click()
      await group('穿山偏好').getByRole('button', { name: mountain }).click()
      await save.click()
      assert.deepEqual(await win.evaluate(() => JSON.parse(localStorage.getItem('meridian_passage_preferences'))), expected)
      await win.getByRole('dialog').getByRole('button', { name: '关闭弹窗' }).click()
    }
    const beforePreferences = graphRequests
    await choosePassage('轮渡优先', '翻垭口优先', { river: 'ferry', mountain: 'pass' })
    await themeButton.click()
    const dark = await palette()
    assert.deepEqual(dark.opaqueTools, [])
    assert(dark.clear)
    assert.equal(dark.stored, 'dark')
    assert.equal(await root.getAttribute('data-theme'), 'dark')
    assert.notEqual(dark.glass, light.glass)
    assert.notEqual(dark.ink, light.ink)
    await choosePassage('桥梁优先', '均衡', { river: 'bridge', mountain: 'balanced' })
    assert.equal(graphRequests, beforePreferences)
    console.log('E2E: saved global passage preferences in both themes without routing an empty plan')
    await themeButton.click()
    assert.equal((await palette()).stored, 'light')
    await win.getByTitle('收起侧栏').click()
    await win.getByTitle('展开侧栏').click()
    const elevation = win.getByTestId('elevation-island')
    await elevation.getByRole('button', {name:'收起'}).click()
    assert((await elevation.boundingBox()).height < 44)
    await elevation.getByRole('button', {name:'展开'}).click()
    assert((await elevation.boundingBox()).height > 110)
    console.log('E2E: Meridian themes, full-screen map and collapsible glass islands passed')
    const visibilityToggle = win.getByTestId('toggle-route-alternatives')
    const toDraft = win.getByRole('button', { name: '转为历史足迹“待核草线”' })
    const manage = win.getByRole('button', { name: '管理路书与分段' })
    const editLeg = async (index) => {
      const details = win.getByTestId('leg-routing-details-' + index).locator('details')
      if (await details.count()) await openDetails(details)
    }
    assert.equal(await visibilityToggle.count(), 0, 'Ordinary routes do not need an alternatives toggle')
    const readCamera = () => win.evaluate(() => {
      const map = window.__roadplanMap
      return { center: map.getCenter().toArray(), zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() }
    })
    const initialCamera = await readCamera()
    const terrainControl = win.getByTestId('map-top-down')
    assert.equal(await win.locator('.top-down-control button').count(), 1)
    const [buttonWidth, buttonHeight] = await terrainControl.evaluate(el => [el.offsetWidth, el.offsetHeight])
    assert(buttonWidth > 0 && buttonWidth === buttonHeight, 'Terrain progress follows a square button')
    const corners = await win.getByTestId('terrain-progress').locator('path').evaluate(path => {
      const length = path.getTotalLength()
      return [0, 25, 50, 75, 100].map(percent => {
        const { x, y } = path.getPointAtLength(length * percent / path.pathLength.baseVal)
        return [Math.round(x), Math.round(y)]
      })
    })
    assert.deepEqual(corners, [[4, 34], [4, 4], [34, 4], [34, 34], [4, 34]],
      'Map loading traces the button clockwise from its bottom-left corner')
    for (const shortcut of [false, true]) {
      for (const action of ['north', 'top']) {
        await win.evaluate(() => window.__roadplanMap.jumpTo({ bearing: 52, pitch: 43 }))
        if (action === 'top') {
          assert.equal(await terrainControl.innerText(), '3D')
          await terrainControl.click()
          await win.waitForFunction(() => window.__roadplanMap.getTerrain()?.source === 'terrain-mesh')
          assert.equal(await terrainControl.innerText(), '2D')
          assert.equal(await terrainControl.getAttribute('aria-pressed'), 'true')
        }
        if (shortcut) {
          await canvas.focus()
          await win.keyboard.press(action === 'north' ? 'n' : 'u')
        } else {
          await win.getByTestId(action === 'north' ? 'map-north-up' : 'map-top-down').click()
        }
        await win.waitForFunction((action) => {
          const map = window.__roadplanMap
          return !map.isMoving() && Math.abs(action === 'north' ? map.getBearing() : map.getPitch()) < .01
        }, action)
        const observed = await readCamera()
        if (action === 'top') {
          assert.equal(await terrainControl.innerText(), '3D')
          assert.equal(await terrainControl.getAttribute('aria-pressed'), 'false')
          assert.equal(await win.evaluate(() => !!window.__roadplanMap.getSource('terrain-mesh')), false)
        }
        assert(Math.abs(action === 'north' ? observed.pitch - 43 : observed.bearing - 52) < .01)
        assert(Math.abs(observed.zoom - initialCamera.zoom) < .001)
        assert(observed.center.every((axis, i) => Math.abs(axis - initialCamera.center[i]) < .000001))
      }
    }
    await win.evaluate((view) => window.__roadplanMap.jumpTo(view), initialCamera)
    console.log('E2E: camera buttons and shortcuts passed')
    const beforeMoving = await readCamera()
    const layerTool = win.getByRole('button', { name: '图层叠加控制', exact: true })
    const searchGrip = win.getByTitle('拖动搜索栏')
    const zoomIn = win.locator('.maplibregl-ctrl-zoom-in')
    const tools = [layerTool, searchGrip, zoomIn]
    const defaults = await Promise.all(tools.map(tool => tool.boundingBox()))
    await moveHandle(win, layerTool, -55, 85)
    await moveHandle(win, searchGrip, 60, 22)
    await moveHandle(win, zoomIn, -70, 64)
    assert.equal(await layerTool.getAttribute('aria-expanded'), 'false')
    assert.deepEqual(await readCamera(), beforeMoving, 'Moving controls must not pan, zoom or rotate the map')
    await layerTool.click()
    await win.getByRole('button', { name: '恢复地图控件位置' }).click()
    assert.deepEqual(await Promise.all(tools.map(tool => tool.boundingBox())), defaults)
    console.log('E2E: moving and restoring map tools without clicks passed')
    const traceWaypoints = async (stage) => {
      if (process.env.ROADPLAN_TRACE_FIXTURE_WAYPOINTS !== '1') return
      const points = await win.evaluate(() => [...document.querySelectorAll('[data-stop-coordinates]')].map((el) => {
        const [lat, lon] = el.dataset.stopCoordinates.split(',').map(Number)
        const pixel = window.__roadplanMap.project([lon, lat])
        return { lon, lat, x: Math.round(pixel.x * 10) / 10, y: Math.round(pixel.y * 10) / 10 }
      }))
      console.log('FIXTURE_WAYPOINTS ' + JSON.stringify({ stage, points }))
    }

    const strategyGroup = win.getByRole('group', { name: '骑行路线策略' })
    const strategy = (mode) => strategyGroup.locator('[data-cycling-strategy="' + mode + '"]')
    const scope = (value) => win.locator('[data-strategy-scope="' + value + '"]')
    const legSelector = (index) => win.getByRole('combobox', { name: '第 ' + (index + 1) + ' 段骑行策略', exact: true })
    const legLabels = win.locator('[data-leg-mode]')
    const allLegLines = () => win.evaluate(async () => (await window.__roadplanMap.getSource('planner-route').getData()).features)
    const colors = { 'cycle-main': '#F97316', 'cycle-low-climb': '#10B981', 'cycle-shortest': '#2563EB' }
    const waitForLegModes = async (expected) => {
      const started = Date.now()
      for (;;) {
        const lines = await allLegLines()
        const rows = await legLabels.evaluateAll((elements) => elements.map((el) => el.dataset.legMode))
        const busy = await win.locator('[data-testid^="retry-leg-"][aria-busy="true"]').count()
        if (!busy && expected.length === rows.length && lines.length === expected.length && expected.every((mode, i) =>
          rows[i] === mode && lines.some((f) => f.properties.legIndex === i && f.properties.mode === mode &&
            f.properties.color === (mode === 'freehand' ? '#EC4899' : colors[mode])))) return
        assert(Date.now() - started < 12000, 'Route modes did not settle: ' + JSON.stringify({ expected, rows, busy, drawn: lines.map((f) => f.properties) }))
        await win.waitForTimeout(35)
      }
    }
    const waitForMode = (mode, count) => waitForLegModes(Array(count).fill(mode))
    assert.deepEqual(await strategyGroup.getByRole('button').allTextContents(), ['大路优先', '最小爬坡', '最近距离'])
    assert.equal(await scope('all').getAttribute('aria-pressed'), 'true')
    assert.equal(await scope('next').getAttribute('aria-pressed'), 'false')
    assert.equal(await strategyGroup.locator('button svg').count(), 0)
    const [active, lowClimb, shortest] = await strategyGroup.locator('button').evaluateAll((els) => els.map((el) => {
      const { color, backgroundColor } = getComputedStyle(el)
      return { color, backgroundColor }
    }))
    assert.deepEqual(lowClimb, shortest, 'Unselected strategies use the same neutral style')
    assert.notEqual(active.backgroundColor, shortest.backgroundColor, 'A filled segment identifies the active strategy')
    assert.notEqual(active.color, shortest.color, 'Selected text must stand out')
    assert.equal(await strategy('cycle-main').getAttribute('aria-pressed'), 'true')
    assert.equal(await win.getByRole('combobox', { name: '骑行坡度偏好' }).count(), 0)
    assert.equal(await win.locator('[data-waypoint-mode]').count(), 0)
    await win.getByText('双击地图设起点，单击添加途经点').waitFor()
    const firstX = box.x + box.width * .32, firstY = box.y + box.height * .6
    const startingZoom = await win.evaluate(() => window.__roadplanMap.getZoom())
    await win.mouse.click(firstX, firstY)
    await win.waitForTimeout(350)
    assert.equal(await win.locator('[data-waypoint-index]').count(), 0, 'Clicking an empty map must not start a route')
    await win.mouse.dblclick(firstX, firstY)
    await win.locator('[data-waypoint-index="0"]').waitFor()
    assert.equal(await win.locator('[data-waypoint-index]').count(), 1)
    assert.equal(await win.evaluate(() => window.__roadplanMap.getZoom()), startingZoom)
    for (const [fx, fy] of [[.50, .62], [.68, .43]]) {
      await win.mouse.click(box.x + box.width * fx, box.y + box.height * fy)
    }
    await waitForMode('cycle-main', 2)
    assert.equal(await win.getByTestId('retry-leg-0').isVisible(), false)
    await editLeg(0)
    await editLeg(1)
    const layout = await win.evaluate(() => {
      const buttons = [...document.querySelectorAll('[data-cycling-strategy], [data-map-toolbar] > button, aside .ui-key')]
      const metrics = ['distance', 'ascent', 'descent'].map(name =>
        getComputedStyle(document.querySelector('[data-testid="plan-' + name + '"]')).color)
      const measure = document.createElement('canvas').getContext('2d')
      const modesFit = [...document.querySelectorAll('select[data-leg-mode]')].every(el => {
        const css = getComputedStyle(el)
        measure.font = css.font
        const available = el.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
        return [...el.options].every(option => measure.measureText(option.text).width <= available + 1)
      })
      return {
        metrics, modesFit,
        clipped: buttons.filter(el => el.clientWidth && (el.scrollHeight > el.clientHeight + 1 ||
          el.scrollWidth > el.clientWidth + 1)).map(el => el.innerText)
      }
    })
    assert.equal(new Set(layout.metrics).size, 1, 'All three totals use the same neutral ink')
    assert.deepEqual(layout.clipped, [], 'Visible desktop controls should not clip text')
    assert(layout.modesFit, 'Each leg strategy label must fit before the dropdown arrow')
    const editTools = win.getByRole('group', { name: '路线编辑' })
    assert.equal(await editTools.getByRole('button').count(), 5)
    assert.equal(await editTools.getByTitle('清空路线').locator('svg.lucide-trash-2').count(), 1)
    assert(await editTools.getByRole('button').evaluateAll(buttons => buttons.every(button => {
      const css = getComputedStyle(button)
      return css.backgroundImage === 'none' && css.boxShadow === 'none' && css.backgroundColor === 'rgba(0, 0, 0, 0)'
    })), 'Editing actions should appear as bare icons')
    assert.equal(await layerTool.innerText(), '')
    assert.equal(await layerTool.getAttribute('title'), '图层叠加控制')
    assert.equal(await win.getByRole('button', { name: /^算路提示/ }).count(), 0)
    assert.deepEqual(await legSelector(0).locator('option').allTextContents(), ['骑行 · 大路优先', '骑行 · 最小爬坡', '骑行 · 最近距离'])
    const firstTwo = await allLegLines(), beforeNext = graphRequests
    await scope('next').click()
    await strategy('cycle-shortest').click()
    assert.equal(await strategy('cycle-shortest').getAttribute('aria-pressed'), 'true')
    assert.equal(await win.locator('[data-testid^="retry-leg-"][aria-busy="true"]').count(), 0)
    assert.deepEqual(await allLegLines(), firstTwo)
    assert.equal(graphRequests, beforeNext, 'Changing the next segment must leave completed segments alone')
    await win.mouse.click(box.x + box.width * .73, box.y + box.height * .70)
    await waitForLegModes(['cycle-main', 'cycle-main', 'cycle-shortest'])
    assert.deepEqual((await allLegLines()).slice(0, 2), firstTwo)
    await scope('all').click()
    assert.equal(await strategyGroup.locator('[aria-pressed="true"]').count(), 0, 'Mixed routes must not claim that all legs share one strategy')
    const mixed = await allLegLines()
    await editLeg(1)
    assert.deepEqual(await legSelector(1).locator('option:enabled').evaluateAll((els) => els.map((el) => el.value)), Object.keys(colors))
    graphUnavailable = true
    try {
      await legSelector(1).selectOption('cycle-low-climb')
      const pending = win.getByTestId('leg-strategy-status-1')
      await pending.waitFor({ timeout: 20000 })
      assert.equal(await pending.innerText(), '待重算')
      assert((await pending.getAttribute('title')).length > 0)
      assert.equal(await legSelector(1).inputValue(), 'cycle-low-climb')
      assert.equal(await legSelector(1).getAttribute('data-leg-mode'), 'cycle-main')
      assert.deepEqual(await allLegLines(), mixed, 'A failed strategy change must retain the old road and its actual color')
    } finally { graphUnavailable = false }
    const retryAt = await win.evaluate(async () => (await window.roadplan.getLocalRoutingStatus()).online?.publicCheck?.retryAt)
    if (retryAt) {
      assert(retryAt - Date.now() <= 5000)
      await win.waitForFunction(deadline => Date.now() >= deadline, retryAt, { timeout: 6000 })
    }
    await win.getByTestId('retry-leg-1').click()
    await waitForLegModes(['cycle-main', 'cycle-low-climb', 'cycle-shortest'])
    assert.equal(await win.getByTestId('leg-strategy-status-1').count(), 0)
    const repainted = await allLegLines()
    assert.deepEqual([repainted[0], repainted[2]], [mixed[0], mixed[2]])
    await strategy('cycle-main').click()
    await waitForMode('cycle-main', 3)
    await scope('next').click()
    assert.equal(await strategy('cycle-shortest').getAttribute('aria-pressed'), 'true', 'Changing all existing legs overwrote the choice for the next leg')
    await scope('all').click()
    assert.equal(await strategy('cycle-main').getAttribute('aria-pressed'), 'true')
    const mainLines = await allLegLines()
    routeGate = new Promise((resolve) => { releaseRouteGate = resolve })
    await strategy('cycle-low-climb').click()
    await win.locator('[data-testid^="retry-leg-"][aria-busy="true"]').first().waitFor()
    assert.deepEqual((await allLegLines()).map((f) => f.geometry), mainLines.map((f) => f.geometry),
      'The currently drawn route survives until the new strategy finishes')
    releaseRouteGate()
    routeGate = undefined
    await waitForMode('cycle-low-climb', 3)
    const beforeReuse = graphRequests
    await editLeg(0)
    await legSelector(0).selectOption('cycle-main')
    await waitForLegModes(['cycle-main', 'cycle-low-climb', 'cycle-low-climb'])
    await editLeg(0)
    await legSelector(0).selectOption('cycle-low-climb')
    await waitForMode('cycle-low-climb', 3)
    assert.equal(graphRequests, beforeReuse, 'Switching a completed leg back and forth must use its cached strategies')
    console.log('E2E: exactly three per-segment strategies, cached main-road and low-climb switching passed')
    await strategy('cycle-shortest').click()
    await waitForMode('cycle-shortest', 3)
    await win.getByTitle('撤销 (Ctrl+Z)').click()
    await waitForMode('cycle-shortest', 2)
    await win.getByTitle('重做 (Ctrl+Y)').click()
    await waitForMode('cycle-shortest', 3)
    await win.waitForFunction(async () => (await window.__roadplanMap.getSource('planner-route').getData()).features.length === 3)
    const originalLines = await allLegLines()
    assert.deepEqual(originalLines.map(({ properties }) => properties.legIndex), [0, 1, 2])
    const originalTotal = await win.getByTestId('plan-distance').innerText()
    const retry = win.getByTestId('retry-leg-1')
    assert.equal(await retry.getAttribute('title'), '重算本段')
    await editLeg(1)
    await editLeg(2)
    assert.equal(await legSelector(2).inputValue(), 'cycle-shortest')
    routeGate = new Promise((resolve) => { releaseRouteGate = resolve })
    await retry.click()
    await win.locator('[data-testid="retry-leg-1"][aria-busy="true"]:disabled').waitFor()
    assert.equal(await win.locator('[data-testid^="retry-leg-"][aria-busy="true"]').count(), 1)
    assert(await win.getByTestId('retry-leg-0').isEnabled() && await win.getByTestId('retry-leg-2').isEnabled())
    assert.deepEqual(await allLegLines(), originalLines, 'Recalculating a leg keeps its last verified path until the replacement is ready')
    assert.equal(await win.getByTestId('plan-distance').innerText(), originalTotal)
    releaseRouteGate()
    routeGate = undefined
    await win.locator('[data-testid="retry-leg-1"][aria-busy="false"]:enabled').waitFor({ state: 'attached' })
    await editLeg(1)
    const replacementLines = await allLegLines()
    assert.deepEqual([replacementLines[0], replacementLines[2]], [originalLines[0], originalLines[2]])
    assert.equal(await legSelector(1).inputValue(), 'cycle-shortest')
    await win.getByTitle('清空路线').click()
    await legLabels.first().waitFor({ state: 'detached' })
    await strategy('cycle-main').click()
    console.log('E2E: all/next/single-leg scope, three route colors, transient failure, retry and undo passed')

    // Nearby clicks can be far apart on the road graph. Keep the two editable points
    // but do not publish the unreasonably long detour as a completed cycling leg.
    overLimitDetour = true
    try {
      await win.mouse.dblclick(box.x + box.width * .29, box.y + box.height * .61)
      await win.locator('[data-waypoint-index="0"]').waitFor()
      await win.mouse.click(box.x + box.width * .59, box.y + box.height * .57)
      const overLimit = win.getByTestId('leg-limit-0')
      await overLimit.waitFor()
      assert((await overLimit.innerText()).includes('单段超过 250 km'))
      assert.equal(await win.locator('[data-waypoint-index]').count(), 2)
      assert.equal((await allLegLines()).length, 0)
      assert.equal(await win.getByTestId('plan-distance').innerText(), '—')
      await overLimit.getByRole('button', { name: '就近添加途经点' }).click()
      await win.getByText(/在地图选点，插入第/).waitFor()
    } finally { overLimitDetour = false }
    await win.mouse.click(box.x + box.width * .45, box.y + box.height * .64)
    await waitForMode('cycle-main', 2)
    assert.equal(await win.locator('[data-waypoint-index]').count(), 3)
    assert.equal(await win.locator('[data-testid^="leg-limit-"]').count(), 0)
    await win.getByTitle('清空路线').click()
    await legLabels.first().waitFor({ state: 'detached' })

    // Existing hand-drawn water plans still use the ordinary navigation export guard.
    const previousWaterPlan = {
      id: 'saved-water', name: '手绘水上', cuePoints: [], totalDistanceM: 854, totalAscentM: 0, totalDescentM: 0,
      waypoints: [{ id: 'a', lon: 116.39, lat: 39.9 }, { id: 'b', lon: 116.40, lat: 39.9 }],
      legs: [{ id: 'ab', fromIndex: 0, toIndex: 1, mode: 'ferry', coordinates: [[116.39, 39.9], [116.4, 39.9]],
        distanceM: 854, ascentM: 0, descentM: 0 }]
    }
    await assert.rejects(win.evaluate((plan) => window.roadplan.exportRoute(plan, 'gpx'), previousWaterPlan),
      /手绘水上段缺少实际渡线/)
    await win.getByRole('button', { name: /手动模式，逐点连线/ }).click()
    await win.getByRole('button', { name: /手动模式已开启/ }).waitFor()
    await win.mouse.click(box.x + box.width * .38, box.y + box.height * .56)
    await win.mouse.click(box.x + box.width * .48, box.y + box.height * .46)
    await win.mouse.dblclick(box.x + box.width * .60, box.y + box.height * .57)
    await win.locator('[data-leg-mode="freehand"]').waitFor()
    assert.equal(await legSelector(0).count(), 0)
    await waitForLegModes(['freehand'])
    const handDrawnGeometry = (await allLegLines()).map((f) => f.geometry)
    assert(await strategy('cycle-low-climb').isDisabled())
    await scope('next').click()
    await strategy('cycle-low-climb').click()
    assert.equal(await legLabels.first().getAttribute('data-leg-mode'), 'freehand')
    assert.deepEqual((await allLegLines()).map((f) => f.geometry), handDrawnGeometry)
    await win.mouse.click(box.x + box.width * .74, box.y + box.height * .68)
    await waitForLegModes(['freehand', 'cycle-low-climb'])
    await scope('all').click()
    await strategy('cycle-main').click()
    await waitForLegModes(['freehand', 'cycle-main'])
    assert.deepEqual((await allLegLines()).filter((f) => f.properties.legIndex === 0).map((f) => f.geometry), handDrawnGeometry)
    await win.getByTitle('清空路线').click()
    await legLabels.first().waitFor({ state: 'detached' })
    await strategy('cycle-main').click()

    // 1. Rapidly click 5 distinct coordinates on map canvas without waiting between clicks (fast-click test)
    const offsets = [
      [0.25, 0.3],
      [0.35, 0.4],
      [0.48, 0.35],
      [0.6, 0.55],
      [0.72, 0.45]
    ]
    for (const [i, [fx, fy]] of offsets.entries()) {
      const x = box.x + box.width * fx, y = box.y + box.height * fy
      if (i === 0) await win.mouse.dblclick(x, y)
      else await win.mouse.click(x, y)
      await win.waitForTimeout(40)
    }

    await win.waitForSelector('text=途经点 (5)', { timeout: 8000 })
    await traceWaypoints('five-clicks')
    await win.locator('[data-testid^="leg-progress-"]').first().waitFor({ state: 'hidden', timeout: 12000 })
    await waitForMode('cycle-main', 4)
    assert.equal(await win.locator('[data-waypoint-mode]').count(), 0)

    // 2. Left-clicking directly on a waypoint marker MUST NOT spawn a phantom 6th waypoint
    const wp1 = win.locator('[data-waypoint-index="1"]').first()
    await wp1.waitFor({ state: 'visible', timeout: 5000 })
    await wp1.click()
    await win.waitForTimeout(200)
    assert.strictEqual(await win.locator('text=途经点 (5)').count(), 1, 'Left-clicking waypoint spawned duplicate waypoint')

    // 3. High-intensity waypoint drag stress (short, wide cross-canvas, and rapid consecutive drags)
    for (let step = 0; step < 12; step++) {
      const mIdx = step % 2 === 0 ? 2 : 3
      const mBox = await win.locator(`[data-waypoint-index="${mIdx}"]`).first().boundingBox()
      assert(mBox, `Waypoint ${mIdx} marker must be visible on drag step ${step}`)
      const dx = step % 3 === 0 ? 110 : step % 2 === 0 ? -38 : 28
      const dy = step % 3 === 0 ? -75 : step % 2 === 0 ? 32 : -24
      const targetX = Math.max(box.x + 25, Math.min(box.x + box.width - 25, mBox.x + mBox.width / 2 + dx))
      const targetY = Math.max(box.y + 25, Math.min(box.y + box.height - 25, mBox.y + mBox.height / 2 + dy))
      await win.mouse.move(mBox.x + mBox.width / 2, mBox.y + mBox.height / 2)
      await win.mouse.down()
      await win.mouse.move(targetX, targetY, { steps: 5 })
      await win.mouse.up()
      await win.waitForTimeout(45)
    }
    await win.waitForTimeout(300)
    assert.strictEqual(await win.locator('text=途经点 (5)').count(), 1, '12x waypoint drags spawned/dropped waypoints')
    await traceWaypoints('after-drags')

    // Right-click inserts an explicit stop. Dragging a road changes its geometry without adding a stop.
    const findRouteMidpointScreen = async () => {
      await win.locator('[data-testid^="leg-progress-"]').first().waitFor({ state: 'hidden', timeout: 12000 })
      await win.waitForTimeout(180)
      return win.evaluate(() => {
        const m = window.__roadplanMap
        if (!m) return null
        const rect = m.getCanvas().getBoundingClientRect()
        const markerCenters = Array.from(document.querySelectorAll('[data-waypoint-index]')).map((el) => {
          const r = el.getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })
        const feats = m.queryRenderedFeatures({ layers: ['planner-route-line'] })
        const candidates = []
        for (const f of feats) {
          if (f.geometry && f.geometry.type === 'LineString' && f.geometry.coordinates.length >= 2) {
            const coords = f.geometry.coordinates
            for (let i = 0; i < coords.length - 1; i++) {
              const a = coords[i]
              const b = coords[i + 1]
              candidates.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])
            }
          }
        }
        // Prefer candidate directly hitting canvas & planner-route-line, farthest from any waypoint marker
        const canvasEl = m.getCanvas()
        let best = null
        let bestDist = -1
        for (const c of candidates) {
          const pt = m.project(c)
          const vx = rect.left + pt.x
          const vy = rect.top + pt.y
          if (pt.x < 50 || pt.x > rect.width - 50 || pt.y < 90 || pt.y > rect.height - 50) continue
          if (document.elementFromPoint(vx, vy) !== canvasEl) continue
          const hitCheck = m.queryRenderedFeatures(
            [
              [pt.x - 2, pt.y - 2],
              [pt.x + 2, pt.y + 2]
            ],
            { layers: ['planner-route-line'] }
          )
          const indices = new Set(hitCheck.map((hit) => hit.properties.legIndex))
          if (indices.size !== 1) continue
          const minD = markerCenters.reduce(
            (min, mc) => Math.min(min, Math.hypot(vx - mc.x, vy - mc.y)),
            Infinity
          )
          if (minD > 28 && minD > bestDist) {
            bestDist = minD
            best = { x: vx, y: vy, legIndex: hitCheck[0].properties.legIndex }
          }
        }
        return best
      })
    }

    const midPt1 = await findRouteMidpointScreen()
    assert(midPt1, 'Expected rendered route midpoint on canvas for right-click')
    await win.mouse.click(midPt1.x, midPt1.y, { button: 'right' })
    const routeMenu = win.locator('[data-testid="route-context-menu"]')
    await routeMenu.waitFor({ state: 'visible', timeout: 5000 })
    await moveHandle(win, routeMenu.locator('[data-move-handle]'), 0, 30)
    assert.equal(await routeMenu.locator('[data-action="reshape-leg"]').count(), 0)
    await routeMenu.locator('[data-action="insert-waypoint"]').click()
    await win.waitForSelector('text=途经点 (6)', { timeout: 5000 })
    await traceWaypoints('insert-six')

    const explicitStops = () => win.locator('[data-stop-coordinates]').evaluateAll(stops => stops.map(el => el.dataset.stopCoordinates))
    const unchangedStops = await explicitStops()
    for (const finish of ['cancel', 'release']) {
      const hit = await findRouteMidpointScreen()
      assert(hit, 'Expected an isolated point on a visible road to drag')
      const before = await allLegLines()
      routeGate = new Promise((resolve) => { releaseRouteGate = resolve })
      await win.mouse.move(hit.x, hit.y)
      await win.mouse.down()
      await win.mouse.move(hit.x + 25, hit.y - 18, { steps: 4 })
      await win.mouse.move(hit.x + 48, hit.y - 36, { steps: 4 })
      await win.locator('[data-testid="route-map"][data-bending="true"]').waitFor()
      await win.waitForFunction(async () => {
        const preview = await window.__roadplanMap.getSource('planner-preview').getData()
        return preview.features.length === 2 && preview.features.every((f) => f.properties.provisional === true && f.geometry.coordinates.length === 2)
      })
      assert.deepEqual(await allLegLines(), before, 'Dragging must not modify the original route while the road preview loads')
      const bendingLayers = () => win.evaluate(id => ['planner-route', 'planner-risks'].map(source =>
        window.__roadplanMap.getFeatureState({ source, id })?.bending === true), hit.legIndex)
      assert.deepEqual(await bendingLayers(), [true, true], 'Dim only the active road and its risk overlay')
      assert.deepEqual(await explicitStops(), unchangedStops)
      releaseRouteGate()
      routeGate = undefined
      await win.waitForFunction(async () => {
        const preview = await window.__roadplanMap.getSource('planner-preview').getData()
        return preview.features.length === 2 && preview.features.every((f) =>
          f.properties.provisional === false && f.geometry.coordinates.length > 2)
      })
      assert.deepEqual(await allLegLines(), before, 'The calculated road preview is still separate from the committed geometry')
      if (finish === 'cancel') await win.keyboard.press('Escape')
      await win.mouse.up()
      await win.locator('[data-testid="route-map"][data-bending="true"]').waitFor({ state: 'detached' })
      await win.waitForFunction(async () => (await window.__roadplanMap.getSource('planner-preview').getData()).features.length === 0)
      assert.deepEqual(await bendingLayers(), [false, false], 'Cancel and release both restore the normal opacity')
      assert.deepEqual(await explicitStops(), unchangedStops)
      if (finish === 'cancel') {
        assert.deepEqual(await allLegLines(), before, 'Escape must restore the road visible before the drag')
        continue
      }
      const currentLeg = before.filter((f) => f.properties.legIndex === hit.legIndex).map((f) => f.geometry.coordinates)
      await win.waitForFunction(async ({ index, previous }) => {
        const data = await window.__roadplanMap.getSource('planner-route').getData()
        const now = data.features.filter((f) => f.properties.legIndex === index).map((f) => f.geometry.coordinates)
        return now.length > 0 && JSON.stringify(now) !== JSON.stringify(previous) &&
          document.querySelector('[data-testid="retry-leg-' + index + '"]')?.getAttribute('aria-busy') === 'false'
      }, { index: hit.legIndex, previous: currentLeg })
      const adjacent = (features) => features.filter((f) => f.properties.legIndex !== hit.legIndex)
      assert.deepEqual(adjacent(await allLegLines()), adjacent(before), 'Dropping a bend must only update the dragged leg')
      await win.getByTitle('撤销 (Ctrl+Z)').click()
      await win.waitForFunction(async (previous) => {
        const data = await window.__roadplanMap.getSource('planner-route').getData()
        return JSON.stringify(data.features) === JSON.stringify(previous)
      }, before)
      assert.deepEqual(await explicitStops(), unchangedStops)
    }
    await win.getByTitle('撤销 (Ctrl+Z)').click() // Undo the explicit insertion.
    await win.waitForSelector('text=途经点 (5)', { timeout: 5000 })
    console.log('E2E: dragging, two preview states, cancellation, commit and undo passed')

    // Right-click avoidance and switching the strategy on all current cycling legs.
    await win.locator('[data-testid^="leg-progress-"]').first().waitFor({ state: 'hidden', timeout: 12000 })
    const midPtNogo = await findRouteMidpointScreen()
    assert(midPtNogo, 'Expected rendered route midpoint for add-nogo test')
    await win.mouse.click(midPtNogo.x, midPtNogo.y, { button: 'right' })
    await routeMenu.waitFor({ state: 'visible', timeout: 5000 })
    await routeMenu.locator('[data-action="add-nogo"]').click()
    await win.waitForSelector('text=禁行绕开点 (1)', { timeout: 5000 })
    assert.strictEqual(await win.locator('[data-nogo-id]').count(), 1, 'Expected 1 nogo marker on map')
    await win.locator('[data-testid="clear-nogos-btn"]').click()
    await win.waitForTimeout(200)
    assert.strictEqual(await win.locator('[data-nogo-id]').count(), 0, 'Expected nogo markers cleared')

    await strategy('cycle-low-climb').click()
    await waitForMode('cycle-low-climb', 4)
    await strategy('cycle-main').click()
    await waitForMode('cycle-main', 4)

    // 4. Right-click waypoint 1 -> inspect cue options (no 危险/左转/右转/直行), save empty remark -> verify clean single badge
    await wp1.click({ button: 'right' })
    await win.waitForSelector('text=新增路点提示', { timeout: 5000 })
    await moveHandle(win, win.getByText('新增路点提示', { exact: true }), 0, 10)
    const cueOptions = await win.locator('form select option').allTextContents()
    assert.deepStrictEqual(cueOptions, ['住宿', '补水', '补给', '垭口', '提示'], `Unexpected cue options: ${cueOptions}`)
    await win.locator('form select').selectOption('lodging')
    await win.locator('form button[type="submit"]:has-text("保存")').click()

    const cueBadge = win.locator('[data-cue-id]').first()
    await cueBadge.waitFor({ state: 'visible', timeout: 5000 })
    const badgeText = (await cueBadge.innerText()).trim()
    assert.strictEqual(badgeText, '住宿', `Expected single '住宿' badge, got '${badgeText}'`)

    // Clicking the cue badge opens edit dialog and must NOT add a waypoint
    await cueBadge.click()
    await win.waitForSelector('text=编辑路点提示', { timeout: 5000 })
    assert.strictEqual(await win.locator('text=途经点 (5)').count(), 1, 'Clicking cue badge added phantom waypoint')
    await win.keyboard.press('Escape')

    // 5. Merge legs (all 4 -> 1) and verify Undo restores 5 waypoints
    await manage.click()
    await win.getByTitle('合并两段及以上连续路线').click()
    await win.locator('button:has-text("全部合并")').click()
    await win.waitForSelector('text=途经点 (2)', { timeout: 5000 })

    // Undo merge
    await win.getByTitle('撤销 (Ctrl+Z)').click()
    await win.waitForSelector('text=途经点 (5)', { timeout: 5000 })

    // 6. Delete start, middle, and end waypoints sequentially -> verify route shrinks cleanly
    const delButtons = win.locator('[title="删除点位"]')
    await win.getByTitle('点击定位到该途经点', { exact: true }).nth(0).hover()
    await delButtons.nth(0).click()
    await win.waitForSelector('text=途经点 (4)', { timeout: 5000 })
    await win.getByTitle('点击定位到该途经点', { exact: true }).nth(1).hover()
    await delButtons.nth(1).click()
    await win.waitForSelector('text=途经点 (3)', { timeout: 5000 })
    await win.getByTitle('点击定位到该途经点', { exact: true }).nth(2).hover()
    await delButtons.nth(2).click()
    await win.waitForSelector('text=途经点 (2)', { timeout: 5000 })

    // 6b. An unresolved bridge stays a draft, while ordinary elevation warnings can be dismissed.
    bridgeNeedsReview = true
    await win.getByTitle('清空路线').click()
    await win.mouse.dblclick(box.x + box.width * .37, box.y + box.height * .47)
    await win.locator('[data-waypoint-index="0"]').waitFor()
    await win.mouse.click(box.x + box.width * .61, box.y + box.height * .62)
    await win.getByText('桥隧禁止骑行', { exact: true }).waitFor({ timeout: 8000 })
    assert(await toDraft.isDisabled(), 'A failed cycling leg has no footprint to convert')
    assert(await win.getByRole('button', { name: 'GPX', exact: true }).isDisabled(), 'A prohibited crossing cannot be exported')
    assert.strictEqual(
      await win.locator('[data-sidebar-risk="bridge"]').count(),
      0,
      'Sidebar bridge details should be collapsed by default'
    )
    assert.strictEqual(
      await win.locator('[data-sidebar-risk="steep"]').count(),
      0,
      'Sidebar steep details should be collapsed by default'
    )

    const sidebarBridgeToggle = win.locator('[data-testid="sidebar-bridge-toggle"]').first()
    await sidebarBridgeToggle.waitFor({ state: 'visible', timeout: 5000 })
    await sidebarBridgeToggle.click()
    await win.locator('[data-sidebar-risk="bridge"]').first().waitFor({ state: 'visible', timeout: 5000 })
    assert.strictEqual(await win.locator('[data-dismiss-risk="bridge"]').count(), 0, 'Access restrictions must stay visible')
    await sidebarBridgeToggle.click()

    assert.equal(await win.getByTestId('plan-distance').innerText(), '—')
    assert.equal(await win.getByTestId('plan-ascent').innerText(), '—')
    assert.equal(await win.getByTestId('plan-descent').innerText(), '—')
    await win.getByTestId('elevation-empty').waitFor()
    assert.equal(await win.getByTestId('elevation-chart-container').count(), 0)
    assert.equal(await win.getByTestId('elevation-steep-toggle').count(), 0)
    const failedFeatures = await win.evaluate(async () => (await window.__roadplanMap.getSource('planner-route').getData()).features)
    assert.equal(failedFeatures.length, 0, 'A blocked cycling draft must never draw a direct line')

    if ((await win.locator('[data-avoid-risk="bridge"]').count()) === 0) {
      await win.locator('[data-testid="sidebar-bridge-toggle"]').first().click()
    }
    await win.locator('[data-avoid-risk="bridge"]').first().waitFor({ state: 'visible', timeout: 5000 })
    allowBridgeBypass = true
    await win.locator('[data-avoid-risk="bridge"]').first().click()
    await win.locator('[data-testid^="leg-progress-"]').first().waitFor({ state: 'hidden', timeout: 12000 })
    await win.locator('[data-nogo-id]').first().waitFor({ state: 'visible', timeout: 5000 })
    assert.strictEqual(await win.locator('[data-nogo-id]').count(), 1, 'Expected 1 nogo marker after one-click bridge avoid')
    bridgeNeedsReview = false
    await win.locator('[data-testid="clear-nogos-btn"]').click()
    await win.locator('[data-testid^="leg-progress-"]').first().waitFor({ state: 'hidden', timeout: 12000 })
    assert.strictEqual(await win.locator('[data-nogo-id]').count(), 0, 'Expected nogo markers cleared')

    const sidebarSteepToggle = win.locator('[data-testid="sidebar-steep-toggle"]').first()
    await sidebarSteepToggle.waitFor({ state: 'visible', timeout: 5000 })
    await sidebarSteepToggle.click()
    await win.locator('[data-sidebar-risk="steep"]').first().waitFor({ state: 'visible', timeout: 5000 })
    await sidebarSteepToggle.click()

    const elevSteepToggle = win.locator('[data-testid="elevation-steep-toggle"]').first()
    await elevSteepToggle.waitFor({ state: 'visible', timeout: 5000 })
    await elevSteepToggle.click()
    const elevSteepBadge = win.locator('[data-testid="elevation-steep-badge"]').first()
    await elevSteepBadge.waitFor({ state: 'visible', timeout: 5000 })
    await elevSteepBadge.click()
    await win.locator('[data-testid="elevation-focused-pill"]').waitFor({ state: 'visible', timeout: 5000 })
    await win.locator('[data-testid="risk-focus-marker"]').waitFor({ state: 'visible', timeout: 5000 })

    await elevSteepToggle.click()
    await win.locator('[data-testid="elevation-steep-popover"] [data-dismiss-risk="steep"]').first().click()
    await win.locator('[data-testid="elevation-steep-toggle"]').waitFor({ state: 'detached', timeout: 5000 })
    assert.strictEqual(await win.locator('[data-testid="risk-focus-marker"]').count(), 0, 'Dismissing focused steep should clear marker')

    // 6c. Route quality summary bar, restore dismissed risks, and one-click risk bypass ("绕开")
    await win.locator('[data-testid="route-quality-bar"]').waitFor({ state: 'visible', timeout: 5000 })
    const restoreRisksBtn = win.locator('[data-testid="restore-dismissed-risks-btn"]')
    await restoreRisksBtn.waitFor({ state: 'visible', timeout: 5000 })
    await restoreRisksBtn.click()
    await win.locator('[data-testid^="leg-progress-"]').first().waitFor({ state: 'hidden', timeout: 12000 })
    await win.locator('[data-testid="elevation-steep-toggle"]').first().waitFor({ state: 'visible', timeout: 5000 })

    // The fixture has one ambiguous carriageway and two connected alternative corridors.
    console.log('E2E: stop editing, blocked bridge and elevation passed')
    await enableFixtureAmap()
    await win.getByTitle('清空路线').click()
    await strategy('cycle-main').click()
    reviewBridge = true
    routeGate = new Promise((resolve) => { releaseRouteGate = resolve })
    await clickReviewStops()
    await win.getByTestId('leg-progress-0').waitFor()
    assert.equal(await win.getByTestId('plan-ascent').innerText(), '—')
    assert.equal(await win.getByTestId('plan-descent').innerText(), '—')
    await win.getByTestId('elevation-empty').getByText('等待算路').waitFor()
    assert(await toDraft.isDisabled())
    assert.equal(await win.getByTestId('route-choice-badge').count(), 0)
    const waitingFeatures = await win.evaluate(async () =>
      (await window.__roadplanMap.getSource('planner-route').getData()).features.length)
    assert.equal(waitingFeatures, 0)
    releaseRouteGate()
    routeGate = undefined
    await win.evaluate((points) => window.__roadplanMap.fitBounds(points, { padding: { left: 410, right: 85, top: 85, bottom: 185 }, duration: 0 }), reviewStops)
    const reviewCard = win.getByTestId('route-review').first()
    await reviewCard.waitFor({ timeout: 20000 })
    const badges = win.getByTestId('route-choice-badge')
    await badges.first().waitFor()
    const count = await badges.count()
    assert.equal(count, 1, 'Keep the most useful alternative and leave the original unnumbered')
    const detailedCamera = await win.evaluate(() => {
      const m = window.__roadplanMap
      return { zoom: m.getZoom(), center: m.getCenter().toArray() }
    })
    await checkBadgeFootprints(win)
    assert.equal(await reviewCard.locator('select, [data-review-option]').count(), 0)
    assert.equal(await reviewCard.evaluate((card) => card.open), false)
    assert.equal(await win.locator('[data-testid="route-choice-badge"][aria-pressed="true"]').count(), 0)
    assert.equal(await win.getByTestId('route-choice-info').count(), 0)
    const distance = win.getByTestId('plan-distance')
    const baselineDistance = await distance.innerText()
    const source = async (id) => win.evaluate(async (id) => (await window.__roadplanMap.getSource(id).getData()).features, id)
    const baseline = (await source('planner-route'))[0].geometry.coordinates
    const candidates = await source('planner-route-review')
    await showFerry('choose-ferry-0')
    await win.getByTestId('choose-ferry-0').click()
    await win.getByTestId('ferry-status-0').getByRole('button', { name: '轮渡 · 可携车' }).waitFor()
    const mixedRoute = await source('planner-route')
    assert(mixedRoute.length >= 3 && !mixedRoute[0].properties.waterStatus && !mixedRoute.at(-1).properties.waterStatus)
    assert(mixedRoute.some((f) => f.properties.waterStatus === 'allowed' && f.geometry.coordinates.length >= 2))
    assert.equal(await win.locator('[data-waypoint-index]').count(), 2)
    const waterId = await win.locator('[data-testid="route-choice-badge"][aria-pressed="true"]').getAttribute('data-choice-id')
    await win.getByRole('button', { name: '恢复原路线' }).click()
    await win.getByTestId('ferry-status-0').waitFor({ state: 'detached' })
    assert.equal(await distance.innerText(), baselineDistance)
    await win.locator('[data-testid="route-choice-badge"][data-choice-id="' + waterId + '"]').click()
    await win.getByTestId('route-choice-info').getByText(/轮渡 · 可携车/).waitFor()
    await win.getByTestId('ferry-status-0').getByRole('button', { name: '轮渡 · 可携车' }).click()
    await win.waitForFunction((zoom) => !window.__roadplanMap.isMoving() && window.__roadplanMap.getZoom() > zoom, detailedCamera.zoom)
    await win.getByRole('button', { name: '恢复原路线' }).click()
    await win.evaluate((camera) => window.__roadplanMap.jumpTo(camera), detailedCamera)
    await badges.first().waitFor()
    assert.equal(candidates.length, count)
    assert.equal(new Set(candidates.map((f) => f.properties.color)).size, 1, 'All inactive choices share a strategy tint')
    for (const feature of candidates) {
      const c = feature.geometry.coordinates
      assert.deepEqual(c[0], baseline[0])
      assert.deepEqual(c.at(-1), baseline.at(-1))
      assert.deepEqual(c[2], baseline[2], 'Same approach to the junction')
      assert.deepEqual(c.at(-3), baseline.at(-3), 'Same road after rejoining')
      assert(Math.abs(length(feature, { units: 'meters' }) - feature.properties.distanceM) < 35)
    }
    const firstChoiceId = await badges.first().getAttribute('data-choice-id')
    // On the shared approach, move the question without choosing a route or moving a stop.
    const shared = await win.evaluate(coord => {
      const map = window.__roadplanMap, rect = map.getCanvas().getBoundingClientRect()
      const point = map.project(coord.slice(0, 2))
      return { x: rect.left + point.x, y: rect.top + point.y }
    }, baseline[2])
    await win.mouse.click(shared.x, shared.y)
    const prompt = win.getByTestId('route-choice-prompt')
    await prompt.waitFor()
    await moveHandle(win, prompt.getByText('选择重叠路线'), 40, 16)
    await win.keyboard.press('Escape')
    await prompt.waitFor({ state: 'hidden' })
    assert.equal(await distance.innerText(), baselineDistance)
    assert.equal(await win.locator('[data-waypoint-index]').count(), 2)
    await moveHandle(win, badges.first(), 32, -24)
    assert.equal(await badges.first().getAttribute('aria-pressed'), 'false', 'Moving a number must not choose the alternative')
    await moveHandle(win, badges.first(), -32, 24)
    assert.equal(await distance.innerText(), baselineDistance)
    await win.mouse.move(box.x + 8, box.y + box.height - 8)
    console.log('E2E: moving the route choice dialog and a route number preserved the route')
    const chosen = candidates.find((f) => f.properties.choiceId === firstChoiceId)
    const chosenDistance = (chosen.properties.distanceM / 1000).toFixed(2) + ' km'
    assert.notEqual(chosenDistance, baselineDistance, 'Fixture must distinguish complete alternatives by mileage')
    await badges.first().hover()
    assert.equal(await win.getByTestId('route-choice-info').count(), 0, 'Passing over a badge should leave details closed')
    const info = win.getByTestId('route-choice-info')
    await info.waitFor({ timeout: 3000 })
    assert((await info.innerText()).includes(chosenDistance))
    assert(!/分钟|同偏好/.test(await info.innerText()))
    assert.equal(await distance.innerText(), baselineDistance, 'Hover is a preview')
    const targetRect = await badges.first().boundingBox()
    const symbolRect = await badges.first().locator('[data-route-choice-symbol]').boundingBox()
    assert(targetRect && symbolRect)
    const paddingX = (targetRect.x + targetRect.width + symbolRect.x + symbolRect.width) / 2
    await win.mouse.click(paddingX, targetRect.y + targetRect.height / 2)
    assert.equal(await badges.first().getAttribute('aria-pressed'), 'true')
    assert.equal(await distance.innerText(), chosenDistance)
    await info.waitFor()
    const selectedTrace = await source('planner-route')
    assert.deepEqual(selectedTrace.flatMap((f, i) => f.geometry.coordinates.slice(i ? 1 : 0)), chosen.geometry.coordinates)
    await layerTool.click()
    assert.equal(await visibilityToggle.innerText(), '隐藏备选路线')
    assert.equal(await visibilityToggle.getAttribute('aria-label'), '隐藏备选')
    await visibilityToggle.click()
    await badges.first().waitFor({ state: 'detached' })
    await info.waitFor({ state: 'detached' })
    assert.equal((await source('planner-route-review')).length, 0)
    assert.deepEqual(await source('planner-route'), selectedTrace, 'Hiding alternatives must preserve the entire selected path')
    assert.equal(await distance.innerText(), chosenDistance)
    assert.equal(await visibilityToggle.innerText(), '显示备选路线')
    assert.equal(await visibilityToggle.getAttribute('aria-label'), '显示备选')
    await visibilityToggle.click()
    await layerTool.click()
    await badges.first().waitFor()
    assert.equal(await badges.first().getAttribute('aria-pressed'), 'true')
    assert.equal((await source('planner-route-review')).length, count)
    await win.mouse.move(box.x + 8, box.y + box.height - 8)
    await info.waitFor({ state: 'hidden' })
    const palePixel = ({ choiceId, radius }) => {
        const m = window.__roadplanMap
        const visibleLines = m.queryRenderedFeatures({ layers: ['planner-route-review-line'] })
          .filter((f) => f.properties.choiceId === choiceId)
        const canvas = m.getCanvas(), rect = canvas.getBoundingClientRect()
        const fragments = visibleLines.flatMap((f) => f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates)
        for (const coords of fragments) {
          for (let i = 1; i < coords.length; i++) {
            const a = coords[i - 1], b = coords[i], p = m.project([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])
            const x = rect.x + p.x, y = rect.y + p.y
            if (document.elementFromPoint(x, y) !== canvas) continue
            const visible = m.queryRenderedFeatures([[p.x - radius, p.y - radius], [p.x + radius, p.y + radius]], {
              layers: ['planner-route-line', 'planner-route-review-line']
            })
            if (visible.length && visible.every((f) => f.layer.id === 'planner-route-review-line' && f.properties.choiceId === choiceId)) {
              return { x, y }
            }
          }
        }
        return null
    }
    const pickPaleLine = async (choiceId, preview = false) => {
      const location = await win.waitForFunction(palePixel, { choiceId, radius: 3 }, { timeout: 6000 })
      const pixel = await location.jsonValue()
      const before = await distance.innerText()
      if (preview) {
        await win.mouse.click(pixel.x, pixel.y, { button: 'right' })
        await prompt.waitFor()
        assert.equal(await distance.innerText(), before, 'Right-click previews without switching')
        await prompt.getByRole('button', { name: '切换路线' }).click()
      } else {
        await win.mouse.click(pixel.x, pixel.y)
        assert.equal(await prompt.count(), 0, 'A distinct selectable line switches on the first click')
      }
      assert.notEqual(await distance.innerText(), before)
    }
    await pickPaleLine('')
    assert.equal(await distance.innerText(), baselineDistance)
    await pickPaleLine(firstChoiceId)
    assert.equal(await distance.innerText(), chosenDistance)
    assert.equal(await info.count(), 0, 'Direct selection leaves no open preview')
    assert.equal(await win.locator('[data-waypoint-index]').count(), 2, 'Changing choices must preserve the stops')
    const selectedFile = path.join(tmpUserData, 'selected.geojson')
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, selectedFile)
    await win.getByRole('button', { name: 'GeoJSON', exact: true }).click()
    await win.getByText(/已导出 GEOJSON/).first().waitFor()
    const exported = JSON.parse(fs.readFileSync(selectedFile, 'utf8')).features.find((f) => f.geometry.type === 'LineString')
    assert.deepEqual(exported.geometry.coordinates.map((c) => c.slice(0, 2)), chosen.geometry.coordinates)
    await win.getByTitle('撤销 (Ctrl+Z)').click()
    assert.equal(await distance.innerText(), baselineDistance)
    await win.getByTitle('重做 (Ctrl+Y)').click()
    assert.equal(await distance.innerText(), chosenDistance)
    await pickPaleLine('', true)
    assert.equal(await distance.innerText(), baselineDistance)
    const frame = async (camera) => {
      await win.evaluate(({ center, zoom, top }) => {
        const map = window.__roadplanMap
        map.jumpTo({ center, zoom })
        if (top !== undefined) {
          const canvas = map.getCanvas()
          map.panBy([-canvas.clientWidth * 0.32, canvas.clientHeight / 2 - top], { duration: 0 })
        }
      }, camera)
      await win.waitForFunction(() => {
        const map = window.__roadplanMap
        return !map.isMoving() && map.isSourceLoaded('planner-route') && map.isSourceLoaded('planner-route-review')
      }, null, { timeout: 6000 })
      await win.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    }
    let hiddenSelection
    for (const zoom of [10, 9.2, 8.6, 8.1, 7.75]) {
      // Both normal overviews and a visible branch near the top of the viewport.
      for (const top of [undefined, 8, 17, 24]) {
        await frame({ center: [116.42, 39.9], zoom, top })
        const shown = await checkBadgeFootprints(win)
        for (const alternative of candidates) {
          const id = alternative.properties.choiceId
          if (shown.includes(id)) continue
          const pixel = await win.evaluate(palePixel, { choiceId: id, radius: 0.6 })
          if (!pixel) continue
          await win.mouse.click(pixel.x, pixel.y)
          assert.equal(await prompt.count(), 0, 'A hidden number must not require a second click')
          const expected = (alternative.properties.distanceM / 1000).toFixed(2) + ' km'
          await win.waitForFunction((value) => document.querySelector('[data-testid="plan-distance"]').textContent === value, expected)
          hiddenSelection = id
          break
        }
        if (hiddenSelection) break
      }
      if (hiddenSelection) break
    }
    assert(hiddenSelection, 'A visible branch in a crowded view must remain selectable when its number cannot fit')
    await frame(detailedCamera)
    await badges.first().waitFor()
    assert.equal(await win.locator('[data-choice-id="' + hiddenSelection + '"][aria-pressed="true"]').count(), 1,
      'Returning to a detailed zoom should restore the selected badge')
    await checkBadgeFootprints(win)
    assert.equal(await win.locator('[data-waypoint-index]').count(), 2)
    await verifyAmapReviewLink(reviewCard)
    await win.getByTitle('清空路线').click()
    await reviewCard.waitFor({ state: 'detached' })
    assert.equal(await visibilityToggle.count(), 0)
    await win.getByTitle('撤销 (Ctrl+Z)').click()
    await reviewCard.waitFor({ state: 'visible' })
    assert.strictEqual(await badges.count(), count)
    await win.getByTitle('重做 (Ctrl+Y)').click()
    await reviewCard.waitFor({ state: 'detached' })
    await win.getByTitle('撤销 (Ctrl+Z)').click()
    await reviewCard.waitFor({ state: 'visible' })
    await strategy('cycle-low-climb').click()
    await win.waitForFunction(({ previousTint, count }) => {
      const features = window.__roadplanMap.queryRenderedFeatures({ layers: ['planner-route-review-line'] })
      return new Set(features.map((f) => f.properties.choiceId)).size === count && features.every((f) => f.properties.color !== previousTint) &&
        new Set(features.map((f) => f.properties.color)).size === 1
    }, { previousTint: candidates[0].properties.color, count })
    await win.waitForFunction((expected) =>
      document.querySelector('[data-testid="plan-distance"]')?.textContent === expected, baselineDistance)
    assert.equal(await win.locator('[data-testid="route-choice-badge"][aria-pressed="true"]').count(), 0,
      'Recomputing a strategy starts with its original route')
    reviewBridge = false
    await win.getByTestId('review-pending-0').waitFor({ state: 'detached' })
    const beforeCachedMain = graphRequests
    await strategy('cycle-main').click()
    await win.locator('[data-leg-mode="cycle-main"]').waitFor({ state: 'attached' })
    await reviewCard.waitFor({ state: 'visible' })
    assert.equal(graphRequests, beforeCachedMain, 'Returning to the reviewed main road reuses both the route and its alternatives')
    await editLeg(0)
    await win.getByTestId('retry-leg-0').click()
    await reviewCard.waitFor({ state: 'detached', timeout: 8000 })
    assert(graphRequests > beforeCachedMain, 'An explicit refresh requests the updated network')
    for (const [policy, text] of [['yes', '轮渡 · 可携车'], ['unknown', '轮渡 · 携车条件未知']]) {
      mainFerry = policy
      await editLeg(0)
      await win.getByTestId('retry-leg-0').click()
      await showFerry('ferry-status-0')
      await win.getByTestId('ferry-status-0').getByRole('button', { name: text }).waitFor()
      if (policy === 'unknown') {
        await win.getByText('草案里程', { exact: true }).waitFor()
        await win.getByRole('button', { name: 'GPX', exact: true }).click()
        await win.getByText(/已导出 GPX/).first().waitFor()
        assert.match(fs.readFileSync(selectedFile, 'utf8'), /<trkpt /)
      }
    }
    mainFerry = 'no'
    await editLeg(0)
    await win.getByTestId('retry-leg-0').click()
    await win.getByText('轮渡通行受限', { exact: true }).waitFor()
    assert.equal(await win.getByTestId('ferry-status-0').count(), 0)
    assert.equal((await source('planner-route')).length, 0, 'An explicitly prohibited ferry must not be drawn as a usable crossing')
    mainFerry = undefined
    await editLeg(0)
    await win.getByTestId('retry-leg-0').click()
    await win.getByText('轮渡通行受限', { exact: true }).waitFor({ state: 'detached' })

    // 7. Switch across all 6 basemaps and ensure 0 errors, no extra top-bar contour toggle, and preserved waypoints
    const basemapSelect = win.getByRole('combobox', { name: '底图', exact: true })
    const basemaps = win.getByRole('listbox', { name: '选择底图' })
    await basemapSelect.press('Enter')
    await basemaps.waitFor()
    await win.keyboard.press('Home')
    await win.keyboard.press('ArrowDown')
    await win.keyboard.press('Enter')
    assert.equal(await basemapSelect.inputValue(), 'cyclosm')
    await basemapSelect.click()
    await basemaps.getByRole('option', { name: /^OSM / }).click()
    assert.equal(await basemapSelect.inputValue(), 'osm')
    for (const id of ['cyclosm', 'strava-heatmap', 'esri-sat', 'amap-road', 'custom', 'osm']) {
      await basemapSelect.selectOption(id)
      await win.waitForTimeout(250)
      if (id === 'cyclosm') {
        await layerTool.click()
        const contours = win.getByRole('checkbox', { name: '精简等高线' })
        assert.equal(await contours.isChecked(), true)
        for (const visible of [false, true, false]) {
          await contours.setChecked(visible)
          await win.waitForFunction(on => {
            const map = window.__roadplanMap
            return map.getLayer('terrain-hillshade') &&
              ['contour-lines', 'contour-labels'].every(key => map.getLayoutProperty(key, 'visibility') === (on ? 'visible' : 'none'))
          }, visible)
        }
        assert.equal(await win.evaluate(() => localStorage.getItem('meridian_contours')), '0')
        await layerTool.click()
      }
      if (id === 'strava-heatmap') {
        const layers = win.getByRole('button', { name: '图层叠加控制' })
        await layers.click()
        const heatmap = win.getByRole('checkbox', { name: /叠加骑行历史热图/ })
        assert(await heatmap.isChecked(), 'Cycling basemap did not enable the overlay')
        await heatmap.uncheck()
        await win.waitForFunction(() =>
          window.__roadplanMap?.getLayoutProperty('cyclist-heatmap-glow', 'visibility') === 'none'
        )
        await layers.click()
      }
      if (id === 'custom') {
        const input = win.getByRole('textbox', { name: '自定义底图瓦片 URL' })
        const xyz = 'https://tiles.example.test/tile?x={x}&y={y}&z={z}'
        await input.fill(xyz)
        await win.waitForFunction((url) =>
          window.__roadplanMap?.getStyle()?.sources['custom-raster-src']?.tiles?.[0] === url, xyz
        )
        await input.fill('')
        await win.waitForFunction(() =>
          window.__roadplanMap?.getStyle()?.sources['custom-raster-src']?.attribution?.includes('OpenStreetMap')
        )
      }
    }
    assert.strictEqual(await win.locator('header button:has-text("等高线")').count(), 0, 'Header contour button should not exist')
    assert.strictEqual(await win.locator('text=途经点 (2)').count(), 1, 'Basemap switch lost planner waypoints')

    // 8. Undo and redo a pending route. Navigation export stays blocked until it resolves.
    const finishedDistance = await distance.innerText()
    const finishedAscent = await win.getByTestId('plan-ascent').innerText()
    routeGate = new Promise((resolve) => { releaseRouteGate = resolve })
    await win.mouse.click(box.x + box.width * 0.68, box.y + box.height * 0.63)
    await win.waitForSelector('text=途经点 (3)', { timeout: 5000 })
    await win.keyboard.press('Control+z')
    await win.waitForSelector('text=途经点 (2)', { timeout: 5000 })
    await win.keyboard.press('Control+y')
    await win.waitForSelector('text=途经点 (3)', { timeout: 5000 })
    await win.getByTestId('route-quality-bar').getByText('待算 1 段').waitFor({ timeout: 5000 })
    await win.getByTestId('leg-progress-1').waitFor({ timeout: 5000 })
    assert.equal(await win.getByTestId('leg-progress-0').count(), 0, 'Completed neighbours do not show an active calculation')
    await win.getByText('已算里程', { exact: true }).waitFor()
    assert.equal(await distance.innerText(), finishedDistance, 'A pending leg cannot add a straight-line distance')
    assert.equal(await win.getByTestId('plan-ascent').innerText(), finishedAscent)
    await win.getByTestId('elevation-chart-container').waitFor()
    const pendingMap = await win.evaluate(async () => (await window.__roadplanMap.getSource('planner-route').getData()).features)
    assert(!pendingMap.some((f) => f.properties.isPending || f.properties.legIndex === 1),
      'A pending cycling leg must not draw a point-to-point line')
    const draftIds = (await source('draft-segments')).map((f) => f.properties.segmentId)
    await toDraft.click()
    await win.getByText('已将算完的路段转为待核草线', { exact: true }).waitFor()
    await win.waitForFunction(async (n) => (await window.__roadplanMap.getSource('draft-segments').getData()).features.length > n, draftIds.length)
    const converted = (await source('draft-segments')).filter((f) => !draftIds.includes(f.properties.segmentId))
    assert.deepEqual(converted.map((f) => f.geometry.coordinates), pendingMap.map((f) => f.geometry.coordinates),
      'Draft conversion must preserve only the displayed, calculated paths')
    await win.getByRole('button', { name: 'GPX', exact: true }).click()
    await win.getByText('路线仍有未完成的分段，请先完成算路').waitFor({ timeout: 5000 })
    releaseRouteGate()
    routeGate = undefined
    await win.getByTestId('route-quality-bar').getByText('待算 1 段').waitFor({ state: 'hidden', timeout: 5000 })
    await win.getByTestId('leg-progress-1').waitFor({ state: 'detached', timeout: 5000 })

    // 9. Open Privacy & local routing modals from the Footprint workspace.
    await win.getByRole('button', { name:'历史足迹台账' }).click()
    await win.waitForSelector('text=待核草线队列', { timeout: 5000 })
    await win.locator('button:has-text("隐私裁切区")').click()
    await win.waitForSelector('text=隐私区配置与整段几何裁切', { timeout: 5000 })
    await win.getByRole('dialog').getByRole('button', { name: '关闭弹窗', exact: true }).click()

    await verifyLocalStatusModal()

    await assertIsolated()
    assert.strictEqual(runtimeErrors.length, 0, `Runtime errors observed:\n${runtimeErrors.join('\n')}`)
    console.log('E2E PASS: hidden window, planner edits, road and ferry choices, export guards, six basemaps and workspace dialogs. No runtime errors.')
  } catch (error) {
    console.error('E2E assertion failed before teardown:', error)
    if (runtimeErrors.length) console.error(runtimeErrors.join('\n'))
    throw error
  } finally {
    releaseReview?.()
    releaseRouteGate?.()
    if (app) {
      await app.close()
    }
    if (mockBrouterServer) {
      await new Promise((resolve) => mockBrouterServer.close(resolve))
    }
    const actualProfile = fs.realpathSync(tmpUserData)
    assert.equal(path.dirname(actualProfile), fs.realpathSync(os.tmpdir()))
    assert.match(path.basename(actualProfile), /^roadplan-e2e-ud-[\w-]+$/)
    fs.rmSync(actualProfile, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('E2E failed:', err.message)
  process.exit(1)
})
