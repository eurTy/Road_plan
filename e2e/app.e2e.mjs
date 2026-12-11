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
const rootDir = path.resolve(__dirname, '..')
const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-e2e-ud-'))

const STUB_PBF = Buffer.alloc(0)
const STUB_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

// A connected fixture graph. All three corridors have the same two junctions
// and shared approaches. Local queries and full queries traverse the same edges.
const reviewStops = [[116.34, 39.90], [116.50, 39.90]]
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

async function main() {
  let app
  let mockBrouterServer
  let routeGate
  let releaseRouteGate
  let bridgeNeedsReview = false
  let allowBridgeBypass = false
  let reviewBridge = false
  let mainFerry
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
        const query = new URL(reqUrl, 'http://127.0.0.1').searchParams
        const [a, b] = ['origin', 'destination'].map((key) => gcoord.transform(query.get(key).split(',').map(Number), gcoord.GCJ02, gcoord.WGS84))
        const points = Array.from({ length: 25 }, (_, i) => a.map((v, j) => v + (b[j] - v) * i / 24))
        const polyline = points.map((p) => gcoord.transform(p, gcoord.WGS84, gcoord.GCJ02).map((v) => v.toFixed(6)).join(',')).join(';')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: '1', count: '1', route: { paths: [{ distance: String(Math.round(length({ type: 'LineString', coordinates: points }, { units: 'meters' }))), steps: [{ polyline }] }] } }))
        return
      }
      if (reqUrl.includes('/brouter/profile/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ profileid: 'custom_rp_e2e' }))
        return
      }
      if (reqUrl.includes('/brouter?lonlats=')) {
        if (routeGate) await routeGate
        if (res.destroyed) return
        const parsed = new URL(reqUrl, 'http://127.0.0.1')
        const rawLonlats = parsed.searchParams.get('lonlats') || '116.39,39.9|116.41,39.91'
        const pairs = rawLonlats.split('|').map((p) => p.split(',').map(Number))
        const a = pairs[0] || [116.39, 39.9]
        const b = pairs[pairs.length - 1] || [116.41, 39.91]
        const network = reviewBridge ? reviewNetworkPath(pairs, parsed.searchParams.get('alternativeidx')) : null
        const pts2d = network?.coordinates ?? []
        for (let i = 0; !network && i <= 12; i++) {
          const t = i / 12
          pts2d.push([
            a[0] + (b[0] - a[0]) * t + Math.sin(t * Math.PI) * 0.002,
            a[1] + (b[1] - a[1]) * t
          ])
        }
        let ele = 45
        const coords = pts2d.map((pt, i) => {
          if (i >= 4 && i <= 8) {
            const prev = pts2d[i - 1]
            const dM = Math.hypot((pt[0] - prev[0]) * 85000, (pt[1] - prev[1]) * 111000)
            ele += Math.round(Math.max(15, dM * 0.12))
          }
          return [pt[0], pt[1], ele]
        })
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
            network?.baseline && c[0] > 116.411 && c[0] < 116.431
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
                properties: { messages },
                geometry: { type: 'LineString', coordinates: coords }
              }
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
        return productionFetch(url, options)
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
        const a = pairs[0] || [116.39, 39.9]
        const b = pairs[pairs.length - 1] || [116.41, 39.91]
        const pts2d = []
        for (let i = 0; i <= 12; i++) {
          const t = i / 12
          pts2d.push([
            a[0] + (b[0] - a[0]) * t + Math.sin(t * Math.PI) * 0.002,
            a[1] + (b[1] - a[1]) * t
          ])
        }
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
    win.on('pageerror', (err) => runtimeErrors.push(`pageerror: ${err.message}`))
    win.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) {
        runtimeErrors.push(`console.error: ${msg.text()}`)
      }
    })

    await win.waitForSelector('text=RoadPlan Studio', { timeout: 15000 })
    await win.waitForSelector('.maplibregl-canvas', { timeout: 15000 })
    // Let MapLibre initialize and complete first idle/style.load cycle
    await win.waitForTimeout(800)

    const canvas = win.locator('.maplibregl-canvas')
    const box = await canvas.boundingBox()
    assert(box && box.width > 300 && box.height > 200, 'Map canvas bounding box invalid')
    const visibilityToggle = win.getByTestId('toggle-route-alternatives')
    const toDraft = win.getByRole('button', { name: '转为历史足迹“待核草线”' })
    assert.equal(await visibilityToggle.count(), 0, 'Ordinary routes do not need an alternatives toggle')
    const traceWaypoints = async (stage) => {
      if (process.env.ROADPLAN_TRACE_FIXTURE_WAYPOINTS !== '1') return
      const points = await win.evaluate(() => [...document.querySelectorAll('[title="点击定位到该途经点"] .tabular-nums')].map((el) => {
        const [lat, lon] = el.textContent.trim().split(',').map(Number)
        const pixel = window.__roadplanMap.project([lon, lat])
        return { lon, lat, x: Math.round(pixel.x * 10) / 10, y: Math.round(pixel.y * 10) / 10 }
      }))
      console.log('FIXTURE_WAYPOINTS ' + JSON.stringify({ stage, points }))
    }

    // An outgoing strategy lives on the waypoint row, including a lone start or an endpoint.
    const globalMode = win.getByRole('combobox', { name: '新路段策略' })
    await globalMode.selectOption('cycle-main')
    await win.mouse.click(box.x + box.width * 0.32, box.y + box.height * 0.60)
    const pointMode = (i) => win.locator('[data-waypoint-mode="' + i + '"]')
    await pointMode(0).selectOption({ label: '水上（手绘）' })
    assert.equal(await globalMode.inputValue(), 'cycle-main')
    assert.equal(await pointMode(0).locator('option', { hasText: /^手绘$/ }).count(), 1)
    await win.mouse.click(box.x + box.width * 0.50, box.y + box.height * 0.62)
    await pointMode(1).waitFor()
    assert.equal(await pointMode(0).inputValue(), 'ferry')
    await win.getByTestId('ferry-status-0').waitFor()
    assert.equal(await win.getByTestId('ferry-status-0').innerText(), '手绘水上 · 渡线待核')
    await win.getByRole('button', { name: 'GPX', exact: true }).click()
    await win.getByText('手绘水上段缺少实际渡线，请改用骑行算路或用 GeoJSON 保存草稿').waitFor()
    assert.equal(await pointMode(1).inputValue(), '')
    await win.mouse.click(box.x + box.width * 0.68, box.y + box.height * 0.43)
    await pointMode(2).waitFor()
    assert.equal(await pointMode(1).inputValue(), 'cycle-main')
    await pointMode(1).selectOption('cycle-frontage')
    assert.equal(await globalMode.inputValue(), 'cycle-main')
    await win.getByTitle('撤销 (Ctrl+Z)').click()
    assert.equal(await pointMode(1).inputValue(), 'cycle-main')
    await win.getByTitle('重做 (Ctrl+Y)').click()
    assert.equal(await pointMode(1).inputValue(), 'cycle-frontage')
    assert.equal(await pointMode(1).locator('option:checked').innerText(), '骑行 · 辅路优先')
    await win.mouse.click(box.x + box.width * 0.73, box.y + box.height * 0.70)
    await pointMode(3).waitFor()
    await win.waitForFunction(async () => (await window.__roadplanMap.getSource('planner-route').getData()).features.length === 3)
    const allLegLines = () => win.evaluate(async () => (await window.__roadplanMap.getSource('planner-route').getData()).features)
    const originalLines = await allLegLines()
    assert.deepEqual(originalLines.map(({ properties }) => properties.legIndex), [0, 1, 2])
    const originalTotal = await win.getByTestId('plan-distance').innerText()
    const retry = win.getByTestId('retry-leg-1')
    assert.equal(await retry.getAttribute('title'), '重算本段')
    assert.equal(await pointMode(2).locator('option:checked').innerText(), '骑行 · 顺畅主路')
    routeGate = new Promise((resolve) => { releaseRouteGate = resolve })
    await retry.click()
    await win.locator('[data-testid="retry-leg-1"][aria-busy="true"]:disabled').waitFor()
    assert.equal(await win.locator('[data-testid^="retry-leg-"][aria-busy="true"]').count(), 1)
    assert(await win.getByTestId('retry-leg-0').isEnabled() && await win.getByTestId('retry-leg-2').isEnabled())
    assert.deepEqual(await allLegLines(), originalLines, 'Recalculating a leg keeps its last verified path until the replacement is ready')
    assert.equal(await win.getByTestId('plan-distance').innerText(), originalTotal)
    releaseRouteGate()
    routeGate = undefined
    await win.locator('[data-testid="retry-leg-1"][aria-busy="false"]:enabled').waitFor()
    const replacementLines = await allLegLines()
    assert.deepEqual([replacementLines[0], replacementLines[2]], [originalLines[0], originalLines[2]])
    assert.equal(await pointMode(1).inputValue(), 'cycle-frontage')
    await win.getByTitle('清空路线').click()
    await pointMode(0).waitFor({ state: 'detached' })

    // 1. Rapidly click 5 distinct coordinates on map canvas without waiting between clicks (fast-click test)
    const offsets = [
      [0.25, 0.3],
      [0.35, 0.4],
      [0.48, 0.35],
      [0.6, 0.55],
      [0.72, 0.45]
    ]
    for (const [fx, fy] of offsets) {
      await win.mouse.click(box.x + box.width * fx, box.y + box.height * fy)
      await win.waitForTimeout(40)
    }

    await win.waitForSelector('text=途经点 (5)', { timeout: 8000 })
    await traceWaypoints('five-clicks')
    await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    // Four current departures and one selector for the next leg.
    await win.waitForFunction(
      () => document.querySelectorAll('[data-waypoint-mode]').length === 5 &&
        document.querySelector('[data-waypoint-mode="4"]').value === '',
      null,
      { timeout: 8000 }
    )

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

    // 3b. Right-click route line -> insert mid-route waypoint + interactive segment reshape (Esc cancel + click drop stress)
    const findRouteMidpointScreen = async () => {
      await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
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
          if (hitCheck.length === 0) continue
          const minD = markerCenters.reduce(
            (min, mc) => Math.min(min, Math.hypot(vx - mc.x, vy - mc.y)),
            Infinity
          )
          if (minD > 28 && minD > bestDist) {
            bestDist = minD
            best = { x: vx, y: vy }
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
    await routeMenu.locator('[data-action="insert-waypoint"]').click()
    await win.waitForSelector('text=途经点 (6)', { timeout: 5000 })
    await traceWaypoints('insert-six')

    // Test interactive segment reshape + Esc cancellation -> count reverts from 7 back to 6
    const midPt2 = await findRouteMidpointScreen()
    assert(midPt2, 'Expected rendered route midpoint for reshape Esc test')
    await win.mouse.click(midPt2.x, midPt2.y, { button: 'right' })
    await routeMenu.waitFor({ state: 'visible', timeout: 5000 })
    await routeMenu.locator('[data-action="reshape-leg"]').click()
    await win.locator('[data-testid="reshape-banner"]').waitFor({ state: 'visible', timeout: 5000 })
    await win.mouse.move(midPt2.x + 60, midPt2.y - 40, { steps: 6 })
    await win.keyboard.press('Escape')
    await win.waitForSelector('text=途经点 (6)', { timeout: 5000 })

    // Repeat 4 consecutive right-click segment reshape & drop cycles under rapid cursor movement
    for (let r = 0; r < 4; r++) {
      const mPt = await findRouteMidpointScreen()
      assert(mPt, `Expected rendered route midpoint on reshape cycle ${r}`)
      await win.mouse.click(mPt.x, mPt.y, { button: 'right' })
      await routeMenu.waitFor({ state: 'visible', timeout: 5000 })
      await routeMenu.locator('[data-action="reshape-leg"]').click()
      await win.locator('[data-testid="reshape-banner"]').waitFor({ state: 'visible', timeout: 5000 })
      const ddx = (r % 2 === 0 ? 1 : -1) * (35 + r * 12)
      const ddy = (r % 2 === 0 ? -1 : 1) * (25 + r * 8)
      await win.mouse.move(mPt.x + ddx * 0.5, mPt.y + ddy * 0.5, { steps: 3 })
      await win.mouse.move(mPt.x + ddx, mPt.y + ddy, { steps: 4 })
      await win.mouse.click(mPt.x + ddx, mPt.y + ddy)
      await win.waitForSelector(`text=途经点 (${7 + r})`, { timeout: 5000 })
      if (r === 0) await traceWaypoints('reshape-seven')
    }
    // Undo the reshape drop/insert snapshots cleanly back to 5 waypoints
    for (let u = 0; u < 12; u++) {
      if ((await win.locator('text=途经点 (5)').count()) > 0) break
      await win.getByTitle('撤销 (Ctrl+Z)').click()
      await win.waitForTimeout(50)
    }
    await win.waitForSelector('text=途经点 (5)', { timeout: 5000 })

    // 3c. Right-click dynamic Nogo blacklist loop & Climb preference tiers
    await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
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

    await win.locator('[data-climb-pref="flat"]').click()
    await win.waitForTimeout(120)
    await win.locator('[data-climb-pref="climber"]').click()
    await win.waitForTimeout(120)
    await win.locator('[data-climb-pref="balanced"]').click()
    await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})

    // 4. Right-click waypoint 1 -> inspect cue options (no 危险/左转/右转/直行), save empty remark -> verify clean single badge
    await wp1.click({ button: 'right' })
    await win.waitForSelector('text=新增路点提示', { timeout: 5000 })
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
    await win.getByTitle('合并两段及以上连续路线').click()
    await win.locator('button:has-text("全部合并")').click()
    await win.waitForSelector('text=途经点 (2)', { timeout: 5000 })

    // Undo merge
    await win.getByTitle('撤销 (Ctrl+Z)').click()
    await win.waitForSelector('text=途经点 (5)', { timeout: 5000 })

    // 6. Delete start, middle, and end waypoints sequentially -> verify route shrinks cleanly
    const delButtons = win.locator('[title="删除点位"]')
    await delButtons.nth(0).click()
    await win.waitForSelector('text=途经点 (4)', { timeout: 5000 })
    await delButtons.nth(1).click()
    await win.waitForSelector('text=途经点 (3)', { timeout: 5000 })
    await delButtons.nth(2).click()
    await win.waitForSelector('text=途经点 (2)', { timeout: 5000 })

    // 6b. An unresolved bridge stays a draft, while ordinary elevation warnings can be dismissed.
    bridgeNeedsReview = true
    const changeFirstLegMode = async () => {
      const defaultMode = win.getByRole('combobox', { name: '新路段策略' })
      const originalDefault = await defaultMode.inputValue()
      const legMode = win.getByRole('combobox', { name: '第 1 个点的出发策略' })
      await legMode.selectOption((await legMode.inputValue()) === 'cycle-main' ? 'cycle-frontage' : 'cycle-main')
      assert.equal(await defaultMode.inputValue(), originalDefault)
    }
    await changeFirstLegMode()
    await win.getByText('桥隧通行受限', { exact: true }).waitFor({ timeout: 8000 })
    assert(await toDraft.isDisabled(), 'A failed cycling leg has no footprint to convert')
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
    await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    await win.locator('[data-nogo-id]').first().waitFor({ state: 'visible', timeout: 5000 })
    assert.strictEqual(await win.locator('[data-nogo-id]').count(), 1, 'Expected 1 nogo marker after one-click bridge avoid')
    bridgeNeedsReview = false
    await win.locator('[data-testid="clear-nogos-btn"]').click()
    await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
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
    await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    await win.locator('[data-testid="elevation-steep-toggle"]').first().waitFor({ state: 'visible', timeout: 5000 })

    // The fixture has one ambiguous carriageway and two connected alternative corridors.
    await app.evaluate(({ shell }) => {
      globalThis.reviewTestOpenedUrls = []
      shell.openExternal = async (url) => { globalThis.reviewTestOpenedUrls.push(url) }
      process.env.AMAP_WEB_SERVICE_KEY = 'fixture-local-only'
    })
    await win.getByTitle('清空路线').click()
    await win.getByRole('combobox', { name: '新路段策略' }).selectOption('cycle-main')
    reviewBridge = true
    routeGate = new Promise((resolve) => { releaseRouteGate = resolve })
    for (const [index, point] of reviewStops.entries()) {
      const pixel = await win.evaluate((point) => {
        const m = window.__roadplanMap
        m.jumpTo({ center: point, zoom: 18 })
        const p = m.project(point), rect = m.getCanvas().getBoundingClientRect()
        return { x: rect.x + p.x, y: rect.y + p.y }
      }, point)
      await win.mouse.click(pixel.x, pixel.y)
      await win.locator('[data-waypoint-index="' + index + '"]').waitFor()
    }
    await win.getByText('算路中…', { exact: true }).first().waitFor()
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
    await win.evaluate((points) => window.__roadplanMap.fitBounds(points, { padding: 85, duration: 0 }), reviewStops)
    const reviewCard = win.getByTestId('route-review').first()
    await reviewCard.waitFor({ timeout: 20000 })
    const badges = win.getByTestId('route-choice-badge')
    await badges.nth(1).waitFor()
    const count = await badges.count()
    assert.equal(count, 2, 'Equivalent corridors should share a badge, and the original should have none')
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
    await badges.nth(1).waitFor()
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
    assert.equal(await visibilityToggle.innerText(), '隐藏备选')
    await visibilityToggle.click()
    await badges.first().waitFor({ state: 'detached' })
    await info.waitFor({ state: 'detached' })
    assert.equal((await source('planner-route-review')).length, 0)
    assert.deepEqual(await source('planner-route'), selectedTrace, 'Hiding alternatives must preserve the entire selected path')
    assert.equal(await distance.innerText(), chosenDistance)
    assert.equal(await visibilityToggle.innerText(), '显示备选')
    await visibilityToggle.click()
    await badges.nth(1).waitFor()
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
    const pickPaleLine = async (choiceId) => {
      const location = await win.waitForFunction(palePixel, { choiceId, radius: 3 }, { timeout: 6000 })
      const pixel = await location.jsonValue()
      await win.mouse.click(pixel.x, pixel.y)
    }
    await pickPaleLine('')
    assert.equal(await distance.innerText(), baselineDistance)
    await pickPaleLine(firstChoiceId)
    assert.equal(await distance.innerText(), chosenDistance)
    assert.equal(await info.count(), 0, 'Clicking a line selects it without showing details')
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
    await pickPaleLine('')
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
    await badges.nth(1).waitFor()
    assert.equal(await win.locator('[data-choice-id="' + hiddenSelection + '"][aria-pressed="true"]').count(), 1,
      'Returning to a detailed zoom should restore the selected badge')
    await checkBadgeFootprints(win)
    assert.equal(await win.locator('[data-waypoint-index]').count(), 2)
    await reviewCard.locator('summary').click()
    const reviewLink = reviewCard.getByRole('link', { name: '高德自行车' })
    const reviewUrl = new URL(await reviewLink.getAttribute('href'))
    assert.strictEqual(reviewUrl.origin + reviewUrl.pathname, 'https://www.amap.com/ssr/embed/dir')
    assert.strictEqual(reviewUrl.searchParams.get('type'), 'ride')
    assert.strictEqual(reviewUrl.searchParams.get('ride_type'), 'bike')
    assert.strictEqual((await app.evaluate(() => globalThis.reviewTestOpenedUrls)).length, 0, 'Review opens only on click')
    await reviewLink.click()
    const openedReview = await app.evaluate(() => globalThis.reviewTestOpenedUrls[0])
    assert.strictEqual(openedReview, reviewUrl.href)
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
    await changeFirstLegMode()
    await win.waitForFunction((previousTint) => {
      const features = window.__roadplanMap.queryRenderedFeatures({ layers: ['planner-route-review-line'] })
      return new Set(features.map((f) => f.properties.choiceId)).size === 2 && features.every((f) => f.properties.color !== previousTint) &&
        new Set(features.map((f) => f.properties.color)).size === 1
    }, candidates[0].properties.color)
    await win.waitForFunction((expected) =>
      document.querySelector('[data-testid="plan-distance"]')?.textContent === expected, baselineDistance)
    assert.equal(await win.locator('[data-testid="route-choice-badge"][aria-pressed="true"]').count(), 0,
      'Recomputing a strategy starts with its original route')
    reviewBridge = false
    await changeFirstLegMode()
    await reviewCard.waitFor({ state: 'detached', timeout: 8000 })
    for (const [policy, text] of [['yes', '轮渡 · 可携车'], ['unknown', '轮渡 · 携车待核']]) {
      mainFerry = policy
      await win.getByTestId('retry-leg-0').click()
      await win.getByTestId('ferry-status-0').getByRole('button', { name: text }).waitFor()
      if (policy === 'unknown') {
        await win.getByText('草案里程', { exact: true }).waitFor()
        await win.getByRole('button', { name: 'GPX', exact: true }).click()
        await win.getByText('轮渡携车条件待核，请选择可携车路线或用 GeoJSON 保存草稿').waitFor()
      }
    }
    mainFerry = 'no'
    await win.getByTestId('retry-leg-0').click()
    await win.getByText('轮渡通行受限', { exact: true }).waitFor()
    assert.equal(await win.getByTestId('ferry-status-0').count(), 0)
    assert.equal((await source('planner-route')).length, 0, 'An explicitly prohibited ferry must not be drawn as a usable crossing')
    mainFerry = undefined
    await win.getByTestId('retry-leg-0').click()
    await win.getByText('轮渡通行受限', { exact: true }).waitFor({ state: 'detached' })

    // 7. Switch across all 6 basemaps and ensure 0 errors, no extra top-bar contour toggle, and preserved waypoints
    const basemapSelect = win.getByRole('combobox', { name: '底图', exact: true })
    for (const id of ['cyclosm', 'strava-heatmap', 'esri-sat', 'amap-road', 'custom', 'osm']) {
      await basemapSelect.selectOption(id)
      await win.waitForTimeout(250)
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

    // 9. Open Privacy & BRouter modals from the Footprint workspace.
    await win.locator('button:has-text("历史足迹台账")').click()
    await win.waitForSelector('text=待核草线队列', { timeout: 5000 })
    await win.locator('button:has-text("隐私裁切区")').click()
    await win.waitForSelector('text=隐私区配置与整段几何裁切', { timeout: 5000 })
    await win.locator('div.fixed button:has(svg.lucide-x)').first().click()

    await win.locator('button:has-text("离线算路")').click()
    await win.waitForSelector('text=本地 BRouter 离线算路引擎', { timeout: 5000 })

    await assertIsolated()
    assert.strictEqual(runtimeErrors.length, 0, `Runtime errors observed:\n${runtimeErrors.join('\n')}`)
    console.log('E2E PASS: hidden window, planner edits, road and ferry choices, export guards, six basemaps and workspace dialogs. No runtime errors.')
  } catch (error) {
    if (runtimeErrors.length) console.error(runtimeErrors.join('\n'))
    throw error
  } finally {
    releaseRouteGate?.()
    if (app) {
      await app.close()
    }
    if (mockBrouterServer) {
      await new Promise((resolve) => mockBrouterServer.close(resolve))
    }
    fs.rmSync(tmpUserData, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('❌ E2E FAILED:', err)
  process.exit(1)
})
