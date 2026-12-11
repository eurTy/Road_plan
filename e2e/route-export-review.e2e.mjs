import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright-core'

const [exe, reportFile] = process.argv.slice(2).filter((arg) => arg !== '--baseline' && arg !== '--delta')
const baseline = process.argv.includes('--baseline')
const delta = process.argv.includes('--delta')
assert(exe && !(baseline && delta), 'Usage: node e2e/route-export-review.e2e.mjs <packaged.exe> [report.json] [--baseline|--delta]')

const root = fs.realpathSync(os.tmpdir())
const profile = fs.mkdtempSync(path.join(root, 'roadplan-export-review-'))
const exportDirectory = path.join(profile, 'exports')
fs.mkdirSync(exportDirectory)

const coordinates = [[118.002, 24.502], [118.006, 24.502], [118.013, 24.502]]
const waypoints = [coordinates[0], coordinates[2]].map(([lon, lat], index) => ({ id: `pin-${index}`, lon, lat }))
const testLeg = {
  id: 'test-crossing', fromIndex: 0, toIndex: 1, mode: 'cycle-main', coordinates,
  distanceM: 1110, ascentM: 0, descentM: 0
}
const plan = (name, source, access) => ({
  id: name, name, waypoints, totalDistanceM: 1110, totalAscentM: 0, totalDescentM: 0, cuePoints: [],
  legs: [{ ...testLeg, parts: [{ startIndex: 0, endIndex: 2, source }],
    risks: access ? [{ kind: 'bridge', label: '测试跨水桥梁', coordinates: coordinates.slice(0, 2), distanceM: 400, access }] : [] }]
})

let app
try {
  const env = { ...process.env, AMAP_WEB_SERVICE_KEY: '', ROADPLAN_ALLOW_MULTI_INSTANCE: '1' }
  delete env.ROADPLAN_HIDDEN_FIXTURE
  delete env.ELECTRON_RENDERER_URL
  app = await electron.launch({ executablePath: path.resolve(exe), env,
    args: [`--user-data-dir=${profile}`, '--proxy-server=http://127.0.0.1:1', '--offline-routing'] })
  await app.evaluate(({ app, dialog, net, session }, { exportDirectory, profile }) => {
    const nodePath = process.getBuiltinModule('node:path')
    if (nodePath.resolve(app.getPath('userData')) !== nodePath.resolve(profile) || process.env.AMAP_WEB_SERVICE_KEY) {
      throw new Error('refusing to run export fixture without a clean profile')
    }
    const state = globalThis.exportReviewFixture = { review: 0, events: [], blockedFetches: 0 }
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      callback({ cancel: new URL(details.url).hostname !== '127.0.0.1' })
    })
    net.fetch = async () => {
      state.blockedFetches++
      throw new Error('Export fixture blocks outbound requests')
    }
    dialog.showMessageBox = async (...args) => {
      const prompt = args.at(-1)
      state.events.push({ type: 'review', prompt: prompt.title, detail: prompt.detail, defaultId: prompt.defaultId, cancelId: prompt.cancelId })
      return { response: state.review, checkboxChecked: false }
    }
    dialog.showSaveDialog = async ({ defaultPath }) => {
      state.events.push({ type: 'save', defaultPath })
      return { canceled: false, filePath: nodePath.join(exportDirectory, nodePath.basename(defaultPath)) }
    }
  }, { exportDirectory, profile })
  const win = await app.firstWindow()
  await win.waitForFunction(() => typeof window.roadplan?.exportRoute === 'function')
  await win.getByRole('button', { name: '离线算路', exact: true }).click()
  await win.getByText('本地 BRouter 离线算路', { exact: true }).waitFor()
  const localStatus = await win.evaluate(() => window.roadplan.getLocalRoutingStatus())
  assert.equal(localStatus.state, 'ready')
  await win.getByTestId('local-road-map-status').filter({ hasText: /本地引擎正在运行|本地引擎就绪/ }).waitFor()
  await win.getByText(`内置 ${localStatus.segments.bundled.length} 块`, { exact: true }).waitFor()
  await win.getByText(`已缓存 ${localStatus.segments.cached.length} 块`, { exact: true }).waitFor()
  await win.getByRole('button', { name: '关闭弹窗', exact: true }).click()
  const exportRoute = (plan, format) => win.evaluate(({ plan, format }) => window.roadplan.exportRoute(plan, format), { plan, format })
  const state = () => app.evaluate(() => globalThis.exportReviewFixture)
  const decision = (response) => app.evaluate((_electron, response) => { globalThis.exportReviewFixture.review = response }, response)

  for (const [source, access] of [
    ['local-brouter', 'unverified'], ['local-brouter', 'prohibited'], ['online-valhalla', 'unverified'], ['online-osrm', 'prohibited']
  ]) {
    const unsafe = plan(`${source}-${access}`, source, access)
    await decision(1)
    const initial = (await state()).events.length
    for (const format of ['gpx', 'fit']) await assert.rejects(exportRoute(unsafe, format), /禁骑或通行待核实/)
    assert.equal((await state()).events.length, initial, 'hard hold precedes confirmation and save dialogs')
    const saved = await exportRoute(unsafe, 'geojson')
    const draft = JSON.parse(fs.readFileSync(saved.savedPath, 'utf8')).features[0]
    assert.equal(draft.properties.draftOnly, baseline ? undefined : true)
    assert.equal(draft.properties.risks[0].access, access)
    assert.deepEqual(draft.geometry.coordinates, coordinates)
  }

  const osrm = plan('osrm-route', 'online-osrm')
  const valhalla = plan('valhalla-route', 'online-valhalla')
  await decision(0)
  const initial = (await state()).events.length
  if (!baseline) {
    assert.equal(await exportRoute(osrm, 'fit'), null)
    assert.deepEqual((await state()).events.slice(initial).map(({ detail: _detail, ...event }) => event), [
      { type: 'review', prompt: '核验在线应急路线', defaultId: 0, cancelId: 0 }
    ])
    await decision(1)
  }
  const gpx = await exportRoute(valhalla, 'gpx')
  assert.match(fs.readFileSync(gpx.savedPath, 'utf8'), /<trkpt lat="24\.5020000" lon="118\.0130000">/)
  const fit = await exportRoute(osrm, 'fit')
  assert.equal(fs.readFileSync(fit.savedPath).toString('ascii', 8, 12), '.FIT')
  if (!baseline) {
    await decision(0)
    assert.equal(await exportRoute(osrm, 'fit'), null, 'consent is requested again for the same saved route')
  }
  assert.deepEqual((await state()).events.slice(initial).map(({ type }) => type), baseline ? ['save', 'save'] :
    ['review', 'review', 'save', 'review', 'save', 'review'])
  let reviewedOfflineNavigationExports = 0
  if (delta) {
    const offline = plan('offline-crossings', 'local-brouter', 'unverified')
    offline.legs[0].risks = [
      { ...offline.legs[0].risks[0], label: '缺标河口桥', requiresExportReview: true },
      { ...offline.legs[0].risks[0], kind: 'tunnel', label: '缺标河口隧道', requiresExportReview: true }
    ]
    const beforeReview = (await state()).events.length
    assert.equal(await exportRoute(offline, 'fit'), null)
    const review = (await state()).events.slice(beforeReview)
    assert.equal(review.length, 1, 'cancel leaves the file chooser unopened')
    assert.equal(review[0].prompt, '核验路线桥隧通行')
    assert.match(review[0].detail, /缺标河口桥/)
    assert.match(review[0].detail, /缺标河口隧道/)
    assert.equal(review[0].defaultId, 0)
    assert.equal(review[0].cancelId, 0)
    await decision(1)
    for (const format of ['gpx', 'fit']) {
      const saved = await exportRoute(offline, format)
      assert(fs.statSync(saved.savedPath).size > 0)
      reviewedOfflineNavigationExports++
    }
    const draft = await exportRoute(offline, 'geojson')
    assert.equal(JSON.parse(fs.readFileSync(draft.savedPath, 'utf8')).features[0].properties.draftOnly, true)
    const prohibited = plan('flagged-prohibited', 'local-brouter', 'prohibited')
    prohibited.legs[0].risks[0].requiresExportReview = true
    await assert.rejects(exportRoute(prohibited, 'gpx'), /禁骑/)
    await decision(0)
    assert.equal(await exportRoute(offline, 'fit'), null)
    assert.deepEqual((await state()).events.slice(beforeReview).map(({ type }) => type), [
      'review', 'review', 'save', 'review', 'save', 'save', 'review'
    ])
  }
  assert.equal((await state()).blockedFetches, 0)
  const report = { baseline, hardBlockedNavigationExports: 8, savedBridgeDrafts: 4,
    testedProviders: ['online-valhalla', 'online-osrm'], consentPrompts: baseline ? 0 : 4,
    reviewedNavigationExports: baseline ? 0 : 2, reviewedOfflineNavigationExports, unreviewedNavigationExports: baseline ? 2 : 0,
    outboundRoutingRequests: 0, localStatusPanelVerified: true, bundledTiles: localStatus.segments.bundled.length }
  console.log(JSON.stringify(report, null, 2))
  if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n')
} finally {
  if (app) await app.close()
  assert.equal(path.dirname(fs.realpathSync(profile)), root)
  assert.match(path.basename(profile), /^roadplan-export-review-[\w-]+$/)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
