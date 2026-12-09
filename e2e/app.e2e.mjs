import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import assert from 'assert'
import { fileURLToPath } from 'url'
import { _electron as electron } from 'playwright-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-e2e-ud-'))

const STUB_PBF = Buffer.alloc(0)
const STUB_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

async function main() {
  let app
  let mockBrouterServer
  try {
    mockBrouterServer = http.createServer((req, res) => {
      const reqUrl = req.url || ''
      if (reqUrl.includes('/brouter/profile/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ profileid: 'custom_rp_e2e' }))
        return
      }
      if (reqUrl.includes('/brouter?lonlats=')) {
        const parsed = new URL(reqUrl, 'http://127.0.0.1')
        const rawLonlats = parsed.searchParams.get('lonlats') || '116.39,39.9|116.41,39.91'
        const pairs = rawLonlats.split('|').map((p) => p.split(',').map(Number))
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
            idx < 3 ? 'highway=primary bridge=yes' : 'highway=secondary'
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
      args: [path.join(rootDir, 'out/main/index.js'), `--user-data-dir=${tmpUserData}`],
      env: {
        ...process.env,
        ROADPLAN_ALLOW_MULTI_INSTANCE: '1',
        ROADPLAN_BROUTER_URL: `http://127.0.0.1:${mockPort}/brouter`,
        HTTP_PROXY: 'http://127.0.0.1:7899',
        HTTPS_PROXY: 'http://127.0.0.1:7899'
      }
    })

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
    const runtimeErrors = []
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
    await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    // Verify 4 legs exist (no dropped leg on fast consecutive clicks)
    await win.waitForFunction(
      () => document.querySelectorAll('select[class*="text-[11px]"]').length >= 4,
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

    // 6b. Bridge & Steep collapsed summaries -> expand on demand -> jump map & mark chart -> check-tick dismiss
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
    await win.locator('[data-dismiss-risk="bridge"]').first().click()
    await win.locator('[data-testid="sidebar-bridge-toggle"]').waitFor({ state: 'detached', timeout: 5000 })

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
    await win.locator('[data-testid="sidebar-bridge-toggle"]').first().waitFor({ state: 'visible', timeout: 5000 })
    await win.locator('[data-testid="elevation-steep-toggle"]').first().waitFor({ state: 'visible', timeout: 5000 })

    if ((await win.locator('[data-avoid-risk="bridge"]').count()) === 0) {
      await win.locator('[data-testid="sidebar-bridge-toggle"]').first().click()
    }
    await win.locator('[data-avoid-risk="bridge"]').first().waitFor({ state: 'visible', timeout: 5000 })
    await win.locator('[data-avoid-risk="bridge"]').first().click()
    await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    await win.locator('[data-nogo-id]').first().waitFor({ state: 'visible', timeout: 5000 })
    assert.strictEqual(await win.locator('[data-nogo-id]').count(), 1, 'Expected 1 nogo marker after one-click bridge avoid')
    await win.locator('[data-testid="clear-nogos-btn"]').click()
    await win.locator('text=算路中...').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    assert.strictEqual(await win.locator('[data-nogo-id]').count(), 0, 'Expected nogo markers cleared')

    // 7. Switch across all 6 basemaps and ensure 0 errors, no extra top-bar contour toggle, and preserved waypoints
    const basemapSelect = win.locator('header select')
    for (const id of ['cyclosm', 'strava-heatmap', 'esri-sat', 'amap-road', 'custom', 'osm']) {
      await basemapSelect.selectOption(id)
      await win.waitForTimeout(250)
    }
    assert.strictEqual(await win.locator('header button:has-text("等高线")').count(), 0, 'Header contour button should not exist')
    assert.strictEqual(await win.locator('text=途经点 (2)').count(), 1, 'Basemap switch lost planner waypoints')

    // 8. Switch to Footprint mode and back, open Privacy & BRouter modals
    await win.locator('button:has-text("历史足迹台账")').click()
    await win.waitForSelector('text=待核草线队列', { timeout: 5000 })
    await win.locator('button:has-text("隐私裁切区")').click()
    await win.waitForSelector('text=隐私区配置与整段几何裁切', { timeout: 5000 })
    await win.locator('div.fixed button:has(svg.lucide-x)').first().click()

    await win.locator('button:has-text("离线算路")').click()
    await win.waitForSelector('text=本地 BRouter 离线算路引擎', { timeout: 5000 })

    assert.strictEqual(runtimeErrors.length, 0, `Runtime errors observed:\n${runtimeErrors.join('\n')}`)
    console.log('✅ E2E PASS: Rapid waypoint marking, isolation, drag, cue dedupe, merge, delete, all 6 basemaps, and modals verified with 0 runtime errors!')
  } finally {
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
