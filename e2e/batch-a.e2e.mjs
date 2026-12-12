// Run after electron-vite build. Pass --live to exercise the configured ordinary bicycle service.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright-core'
import { length, lineString, pointToLineDistance } from '@turf/turf'

const live = process.argv.includes('--live')
const quality = process.argv.includes('--quality')
const probe = process.argv.includes('--probe')
const root = fs.realpathSync(os.tmpdir())
const profile = fs.mkdtempSync(path.join(root, 'roadplan-e2e-ud-batch-a-'))
const output = path.resolve('dist/batch-a')
fs.mkdirSync(output, { recursive: true })
const log = path.join(output, live ? 'live.log' : 'offline.log')
fs.writeFileSync(log, '')
const emit = (data) => {
  const line = JSON.stringify(data)
  console.log(line)
  fs.appendFileSync(log, line + '\n')
}
const cases = {
  fengkai: [[111.50366,23.42376],[113.27213,23.10872]],
  donghai: [[118.6406664, 24.8798037], [118.6211907, 24.8918872]],
  zhonggushan: [[118.0893788, 24.4557219], [118.0900073, 24.4425323]],
  nanchang: [[115.8401, 28.6805], [115.8983, 28.685]]
}
const errors = []
let app, win
// Each poll must await MapLibre's asynchronous getData before testing its result.
async function pollMap(predicate, argument, timeout) {
  const until = Date.now() + timeout
  do {
    const result = await win.evaluate(predicate, argument)
    if (result) return result
    await win.waitForTimeout(80)
  } while (Date.now() < until)
  throw new Error('No matching map state within ' + timeout + ' ms')
}
async function frame() {
  await win.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}
async function draw(points) {
  if (await win.locator('[data-waypoint-index]').count()) await win.getByTitle('清空路线', { exact: true }).click()
  await win.locator('[data-waypoint-index]').first().waitFor({ state: 'detached' })
  for (const [index, point] of points.entries()) {
    const [x, y] = await win.evaluate((point) => {
      const m = window.__roadplanMap
      m.stop().jumpTo({ center: point, zoom: 18 })
      const p = m.project(point), box = m.getCanvas().getBoundingClientRect()
      return [box.left + p.x, box.top + p.y]
    }, point)
    await frame()
    if (index) await win.mouse.click(x, y)
    else await win.mouse.dblclick(x, y)
    await win.locator('[data-waypoint-index="' + index + '"]').waitFor()
  }
  await win.waitForFunction(() => document.querySelector('[data-testid="leg-routing-details-0"]'), null, { timeout: 40000 })
  await win.evaluate((points) => {
    const map = window.__roadplanMap
    const xs = points.map((p) => p[0]), ys = points.map((p) => p[1])
    map.stop().fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 100, duration: 0 })
  }, points)
  await frame()
  emit({ source: await win.getByTestId('leg-routing-details-0').innerText() })
}
async function data(source) {
  return win.evaluate(async (name) => (await window.__roadplanMap.getSource(name).getData()).features, source)
}
async function hitTest(layer, choiceId) {
  return win.evaluate(async ({ layer, choiceId }) => {
    const map = window.__roadplanMap
    const canvas = map.getCanvas(), rect = canvas.getBoundingClientRect()
    const selected = 'planner-route-line'
    const source = map.getSource(layer === selected ? 'planner-route' : 'planner-route-review')
    const points = (await source.getData()).features
      .filter((f) => choiceId === undefined || f.properties.choiceId === choiceId)
      .flatMap((f) => f.geometry.coordinates)
    const mid = points.length / 2
    for (let i = 0; i < points.length; i++) {
      const point = points[Math.floor(mid) + (i % 2 ? -(i + 1) / 2 : i / 2)]
      if (!point) continue
      const p = map.project(point), x = rect.left + p.x, y = rect.top + p.y
      if (document.elementFromPoint(x, y) !== canvas || p.y < 55 || p.y > rect.height - 60) continue
      if (!map.queryRenderedFeatures(p, { layers: [layer] }).length) continue
      if (layer !== selected && map.queryRenderedFeatures([[p.x - 5, p.y - 5], [p.x + 5, p.y + 5]], { layers: [selected] }).length) continue
      return { x, y }
    }
  }, { layer, choiceId })
}
async function nanchang() {
  await draw(cases.nanchang)
  const before = await data('planner-route')
  assert(before.length, 'No original route')
  const hit = await hitTest('planner-route-line')
  assert(hit, 'Missing draggable road')
  // A shaping point on a road west of the river. Both halves must remain independent.
  const target = await win.evaluate(() => {
    const m = window.__roadplanMap, rect = m.getCanvas().getBoundingClientRect()
    const p = m.project([115.8465, 28.6908])
    return [rect.left + p.x, rect.top + p.y]
  })
  await win.mouse.move(hit.x, hit.y)
  await win.mouse.down()
  await win.mouse.move(hit.x + 3, hit.y)
  assert.equal(await win.locator('[data-bending="true"]').count(), 0)
  await win.mouse.move(target[0], target[1], { steps: 15 })
  await win.locator('[data-bending="true"]').waitFor()
  const solved = await pollMap(async () => {
    const m = window.__roadplanMap
    const features = (await m.getSource('planner-preview').getData()).features
    return features.length === 2 && features.every((f) => !f.properties.provisional && f.geometry.coordinates.length > 2)
  }, null, 7000)
  const lines = await data('planner-preview')
  const summary = lines.map((f) => ({ ...f.properties, vertices: f.geometry.coordinates.length,
    west: Math.min(...f.geometry.coordinates.map((p) => p[0])), east: Math.max(...f.geometry.coordinates.map((p) => p[0])) }))
  const hint = await win.getByTestId('route-preview-hint').allTextContents()
  emit({ nanchang: summary, hint })
  assert(solved && summary.some((s) => !s.provisional && s.west < 115.855 && s.east > 115.88), 'No solved cross-river preview')
  assert.deepEqual(await data('planner-route'), before)
  if (summary.some((s) => s.review)) assert(hint.join('').includes('桥隧预览'))
  await win.keyboard.press('Escape')
  await win.mouse.up()
  await frame()
  assert.equal((await data('planner-preview')).length, 0)
  assert.deepEqual(await data('planner-route'), before)
}
// Real long leg, a short move of its first stop. The preview ends on an existing road vertex.
async function longStop() {
  const points = [cases.nanchang[0], [115.9946, 29.711]]
  await draw(points)
  const original = await data('planner-route')
  const metres = (features) => Math.round(features.reduce((sum, f) => sum + length(f, { units: 'meters' }), 0))
  const originalM = metres(original)
  assert(originalM > 60000)
  const target = await win.evaluate((point) => {
    const m = window.__roadplanMap
    m.stop().jumpTo({ center: point, zoom: 13 })
    const p = m.project([115.8465, 28.6908]), rect = m.getCanvas().getBoundingClientRect()
    return [rect.left + p.x, rect.top + p.y]
  }, points[0])
  await frame()
  const marker = await win.locator('[data-waypoint-index="0"]').first().boundingBox()
  assert(marker)
  await win.mouse.move(marker.x + marker.width / 2, marker.y + marker.height / 2)
  await win.mouse.down()
  await win.mouse.move(...target, { steps: 8 })
  await pollMap(async () => {
    const lines = (await window.__roadplanMap.getSource('planner-preview').getData()).features
    return lines.length === 1 && !lines[0].properties.provisional && lines[0].geometry.coordinates.length > 2
  }, null, 10000)
  const preview = await data('planner-preview')
  const previewM = metres(preview)
  const last = preview[0].geometry.coordinates.at(-1)
  const onOriginal = original.some((f) => f.geometry.coordinates.some(([x,y]) => x === last[0] && y === last[1]))
  emit({ longStop: { originalM, previewM, vertices: preview[0].geometry.coordinates.length, onOriginal } })
  assert.deepEqual(await data('planner-route'), original)
  assert(onOriginal && previewM > 8000 && previewM < 18000)
  await win.mouse.up()
  // Drag end first clears the preview, then invalidates the previous completed leg.
  // Read a single committed snapshot once the replacement has finished routing.
  const updated = await pollMap(async (old) => {
    if (!document.querySelector('[data-testid="leg-routing-details-0"]') ||
        document.querySelector('[data-testid="retry-leg-0"]')?.getAttribute('aria-busy') !== 'false') return
    const map = window.__roadplanMap
    const route = (await map.getSource('planner-route').getData()).features
    const start = route[0]?.geometry.coordinates[0]
    if (start && Math.hypot(start[0] - old[0], start[1] - old[1]) > 0.002 &&
        !(await map.getSource('planner-preview').getData()).features.length) return route
  }, original[0].geometry.coordinates[0], 40000)
  const replannedM = metres(updated)
  emit({ replannedM })
  assert(replannedM > 60000)
  assert.equal(await win.locator('[data-waypoint-index]').count(), 2)
  assert.deepEqual(updated.at(-1).geometry.coordinates.at(-1), original.at(-1).geometry.coordinates.at(-1))
}

async function tunnel(name) {
  await draw(cases[name])
  const card = win.getByTestId('route-review').first()
  await card.locator('summary').click()
  const sidebar = card.getByTestId('sidebar-amap-choice').first()
  await sidebar.waitFor()
  await frame()
  const before = await data('planner-route')
  const choice = (await data('planner-route-review')).find((f) => f.properties.choiceId.startsWith('provider-road'))
  emit({ name, choices: await card.getByTestId('sidebar-amap-choice').allTextContents(),
    amap: await app.evaluate(() => globalThis.batchATraffic.amap) })
  assert(choice, name + ' requires an AMap alternative')
  const verify = async () => {
    await win.waitForFunction(() => document.querySelector('[data-testid="sidebar-amap-choice"][aria-pressed="true"]'))
    await frame()
    assert.equal(await win.getByTestId('route-choice-prompt').count(), 0)
    const changed = await data('planner-route')
    assert.notDeepEqual(changed.map(f => f.geometry), before.map(f => f.geometry))
    assert(changed.every(f => f.properties.choiceId === choice.properties.choiceId))
    assert.equal(await win.locator('[data-waypoint-index]').count(), 2)
    await card.getByText('恢复原路线', { exact: true }).click()
    await frame()
    assert.deepEqual(await data('planner-route'), before)
  }
  assert.equal(await sidebar.getAttribute('data-review-only'), null)
  assert(!/通行待核|重新核对|算路记录/.test(await card.innerText()))
  await card.getByText('按此走向试算 3D 路网').first().waitFor()
  await sidebar.click()
  await verify()
  const badge = win.locator('[data-testid="route-choice-badge"][data-choice-source="amap"]').first()
  const line = choice.geometry.coordinates
  const move = async (point, zoom) => {
    await win.evaluate(({ point, zoom }) => window.__roadplanMap.jumpTo({ center: point, zoom }) && true, { point, zoom })
    await frame()
  }
  for (const zoom of [13, 15, 17]) {
    await move(line[Math.floor(line.length / 2)], zoom)
    if (await badge.waitFor({ timeout: 2000 }).then(() => true, () => false)) break
    emit({ noBadge: await win.evaluate(() => {
      const m = window.__roadplanMap
      return { zoom: m.getZoom(), moving: m.isMoving(), mainLoaded: m.isSourceLoaded('planner-route'),
        choicesLoaded: m.isSourceLoaded('planner-route-review'), rendered: m.queryRenderedFeatures({ layers: ['planner-route-review-line'] }).length }
    }), errors })
  }
  await badge.click()
  await verify()
  // Force the independent stroke path even where the badge cannot be used.
  const hide = await win.addStyleTag({ content: '[data-testid="route-choice-badge"] { visibility:hidden!important }' })
  let lineHit
  for (const fraction of [0.5, 0.3, 0.7, 0.15, 0.85]) {
    await move(line[Math.floor(line.length * fraction)], 17)
    lineHit = await hitTest('planner-route-review-line', choice.properties.choiceId)
    if (lineHit) break
  }
  assert(lineHit, 'No isolated AMap stroke')
  await win.mouse.click(lineHit.x, lineHit.y)
  await verify()
  await hide.evaluate((el) => el.remove())
  emit({ name, id: choice.properties.choiceId, meters: choice.properties.distanceM, sidebar: true, badge: true, stroke: true, restored: true })
}

try {
  const brfs = path.join(profile, 'brouter', 'profiles2')
  fs.mkdirSync(brfs, { recursive: true })
  for (const name of ['cycling-main-road', 'cycling-frontage-first']) {
    for (const suffix of ['flat', 'climber']) fs.writeFileSync(path.join(brfs, name + '-' + suffix + '.brf'), 'legacy')
  }
  if (quality) {
    const cache = path.join(profile, 'brouter', 'segments4')
    fs.mkdirSync(cache, { recursive: true })
    fs.copyFileSync('dist/brouter-stage3-data/E110_N20.rd5', path.join(cache, 'E110_N20.rd5'))
  }
  const env = { ...process.env, ROADPLAN_ALLOW_MULTI_INSTANCE: '1', ROADPLAN_HIDDEN_FIXTURE: '1' }
  delete env.ROADPLAN_BROUTER_URL
  delete env.ELECTRON_RENDERER_URL
  if (!live) delete env.AMAP_WEB_SERVICE_KEY
  if (live && !env.AMAP_WEB_SERVICE_KEY) {
    // Mirror the existing tunnel-live harness. Only the disposable profile is opened by Electron.
    const rel = path.join('Local Storage', 'leveldb')
    const from = path.join(process.env.APPDATA, 'roadplan-studio', rel)
    fs.mkdirSync(path.join(profile, rel), { recursive: true })
    for (const name of fs.readdirSync(from)) {
      if (/^(CURRENT|MANIFEST-\d+|\d+\.(?:log|ldb))$/.test(name)) fs.copyFileSync(path.join(from, name), path.join(profile, rel, name))
    }
  }
  app = await electron.launch({ args: [path.resolve('out/main/index.js'), '--roadplan-hidden-fixture', '--user-data-dir=' + profile], env })
  win = await app.firstWindow()
  win.setDefaultTimeout(9000)
  win.on('pageerror', (e) => errors.push(e.name))
  const actual = await app.evaluate(({ app, net, BrowserWindow, session }, { live, probe }) => {
    assertHidden()
    BrowserWindow.getAllWindows()[0].webContents.setBackgroundThrottling(false)
    function assertHidden() {
      if (BrowserWindow.getAllWindows().some((w) => w.isVisible())) throw Error('Expected hidden fixture')
    }
    const traffic = globalThis.batchATraffic = { amap: [], brouter: 0, rd5: 0 }
    const fetch = net.fetch.bind(net)
    let offline = true
    globalThis.batchAOffline = (flag) => { offline = flag }
    net.isOnline = () => !offline
    net.fetch = async (input, options) => {
      const url = new URL(String(input))
      if (!offline && live && url.hostname === 'restapi.amap.com' && url.pathname === '/v5/direction/bicycling') {
        const response = await fetch(input, options)
        traffic.amap.push({ http: response.status, api: (await response.clone().json()).infocode })
        return response
      }
      if (url.pathname.endsWith('.rd5')) traffic.rd5++
      if (url.hostname === 'brouter.de') {
        traffic.brouter++
        if (!offline && probe && url.pathname.startsWith('/brouter')) return fetch(input, options)
      }
      return new Response(null, { status: 503 })
    }
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, callback) => {
      const host = new URL(url).hostname
      callback({ cancel: host !== '127.0.0.1' && !(live && host === 'restapi.amap.com') && !(probe && host === 'brouter.de') })
    })
    return app.getPath('userData')
  }, { live, probe })
  assert.equal(path.resolve(actual), profile)
  await pollMap(async () => window.__roadplanMap?.getLayer('planner-route-line') &&
    (await window.roadplan.getLocalRoutingStatus()).running, null, 25000)
  assert.equal(await win.getByRole('combobox', { name: '骑行坡度偏好' }).count(), 0)
  const profiles = fs.readdirSync(brfs).filter((name) => name.endsWith('.brf')).sort()
  assert.deepEqual(profiles, ['cycling-distance.brf', 'cycling-frontage-first.brf', 'cycling-main-road.brf'])
  emit({ profiles })
  await nanchang()
  for (const mode of ['cycle-main', 'cycle-low-climb', 'cycle-shortest']) {
    const result = await win.evaluate(async ({ points, mode }) => {
      const r = await window.roadplan.computeRoute(points, mode, { onlineFallback: 'never' })
      return { mode, source: r.source, distanceM: r.distanceM, ascentM: r.ascentM,
        profiles: [...new Set(r.parts?.map((part) => part.profile))] }
    }, { points: cases.nanchang, mode })
    emit({ strategy: result })
    assert.equal(result.source, 'local-brouter')
    assert(result.distanceM > 0 && result.profiles.every((p) => profiles.includes(p + '.brf')))
  }
  if (process.argv.includes('--long')) await longStop()
  if (quality) {
    const corridor = cases.fengkai
    for (const [name, points, mode, tunnel] of [
      ['donghai', cases.donghai, 'cycle-main', [118.631207804,24.886191267]],
      ['zhonggushan', cases.zhonggushan, 'cycle-main', [118.089565320,24.449155488]],
      ['fengkai', corridor, 'cycle-main'], ['fengkai', corridor, 'cycle-low-climb']
    ]) {
      const result = await win.evaluate(({ points, mode }) =>
        window.roadplan.computeRoute(points, mode, { onlineFallback: 'never' }), { points, mode })
      const { coordinates, distanceM, ascentM, source } = result
      const maxHeight = Math.max(...coordinates.map(p => p[2]))
      const gap = tunnel && pointToLineDistance(tunnel, lineString(coordinates), { units: 'meters' })
      emit({ name, mode, source, distanceM, ascentM, maxHeight, tunnelClearanceM: gap && Math.round(gap) })
      assert.equal(source, 'local-brouter')
      assert(distanceM > 0 && distanceM <= 250000 && coordinates.every(p => Number.isFinite(p[2])))
      assert(tunnel ? gap > 25 : maxHeight < 328)
    }
  }
  if (live) {
    await win.getByRole('button', {name:'算路与缓存', exact:true}).click()
    await win.getByLabel('算路优先级').selectOption('local')
    await win.keyboard.press('Escape')
  }
  await app.evaluate(() => globalThis.batchAOffline(false))
  if (live) {
    await tunnel('donghai')
    await tunnel('zhonggushan')
  }
  const traffic = await app.evaluate(() => globalThis.batchATraffic)
  assert.equal(traffic.brouter, 0)
  assert.equal(traffic.rd5, 0)
  emit({ traffic })
  if (probe) {
    await win.getByRole('button', { name: '算路与缓存', exact: true }).click()
    const button = win.getByRole('button', { name: '测试在线 BRouter' })
    await button.click()
    assert(await button.isDisabled())
    const result = win.getByTestId('brouter-probe-result')
    await result.waitFor({ timeout: 18000 })
    const summary = await result.innerText()
    emit({ probe: summary })
    assert.match(summary, /BRF 上传 \d+ ms · GET 算路 \d+ ms · 成功/)
    assert(await button.isDisabled())
  }
  assert.deepEqual(errors, [])
  emit({ pass: true })
} finally {
  await app?.close()
  if (path.dirname(fs.realpathSync(profile)) === root && path.basename(profile).startsWith('roadplan-e2e-ud-batch-a-')) {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
  }
}
