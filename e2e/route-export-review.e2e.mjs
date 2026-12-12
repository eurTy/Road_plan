import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'

const [entry, reportFile] = process.argv.slice(2).filter((arg) => arg !== '--baseline' && arg !== '--delta')
const baseline = process.argv.includes('--baseline')
const delta = process.argv.includes('--delta')
const workspace = entry === '--workspace'
assert(entry && !(baseline && delta), 'Usage: node e2e/route-export-review.e2e.mjs <packaged.exe|--workspace> [report.json] [--baseline|--delta]')

const root = fs.realpathSync(os.tmpdir())
const profilePrefix = workspace ? 'roadplan-e2e-ud-' : 'roadplan-export-review-'
const profile = fs.mkdtempSync(path.join(root, profilePrefix))
const exportDirectory = path.join(profile, 'exports')
fs.mkdirSync(exportDirectory)
const cacheDirectory = path.join(profile, 'brouter', 'segments4')
const cachedFixtures = ['E0_N45.rd5', 'E5_N45.rd5']
if (workspace) {
  fs.mkdirSync(cacheDirectory, { recursive: true })
  // Exercise real cache-management IPC without downloading tiles or routing on these files.
  for (const name of cachedFixtures) fs.writeFileSync(path.join(cacheDirectory, name), Buffer.alloc(1024 * 1024))
}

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
  delete env.ROADPLAN_BROUTER_URL
  const args = [`--user-data-dir=${profile}`, '--proxy-server=http://127.0.0.1:1', '--offline-routing']
  if (workspace) {
    env.ROADPLAN_HIDDEN_FIXTURE = '1'
    args.unshift(fileURLToPath(new URL('../out/main/index.js', import.meta.url)), '--roadplan-hidden-fixture')
  }
  app = await electron.launch({ executablePath: workspace ? undefined : path.resolve(entry), env, args })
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
  await win.getByRole('button', { name: '算路与缓存', exact: true }).click()
  await win.getByText('本地 BRouter 算路与缓存', { exact: true }).waitFor()
  const localStatus = await win.evaluate(() => window.roadplan.getLocalRoutingStatus())
  assert.equal(localStatus.state, 'ready')
  if (workspace) assert(localStatus.cache, 'The workspace fixture must use the bundled BRouter runtime')
  await win.getByTestId('local-road-map-status').filter({ hasText: /本地引擎正在运行|本地引擎就绪/ }).waitFor()
  await win.getByText(`内置 ${localStatus.segments.bundled.length} 块`, { exact: true }).waitFor()
  if (localStatus.cache) {
    const readStatus = () => win.evaluate(() => window.roadplan.getLocalRoutingStatus())
    const limit = win.getByLabel('容量上限')
    assert.equal(await limit.inputValue(), '1024')
    await limit.selectOption('512')
    await win.waitForFunction(async () => (await window.roadplan.getLocalRoutingStatus()).cache.limitMiB === 512)
    await limit.selectOption('2048')
    await win.waitForFunction(async () => (await window.roadplan.getLocalRoutingStatus()).cache.limitMiB === 2048)
    const clear = win.getByRole('button', { name: '一键清理非内置缓存' })
    if (workspace) {
      assert.equal(localStatus.cache.usageBytes, 2 * 1024 * 1024)
      for (const bundled of localStatus.segments.bundled) {
        assert.equal(await win.getByRole('button', { name: `删除 ${bundled}`, exact: true }).count(), 0)
      }
      await win.getByRole('button', { name: `删除 ${cachedFixtures[0]}`, exact: true }).click()
      await win.waitForFunction(async () => (await window.roadplan.getLocalRoutingStatus()).cache.entries.length === 1)
      assert(!fs.existsSync(path.join(cacheDirectory, cachedFixtures[0])))
      assert(fs.existsSync(path.join(cacheDirectory, cachedFixtures[1])))
      await clear.click()
      await win.waitForFunction(async () => (await window.roadplan.getLocalRoutingStatus()).cache.entries.length === 0)
      assert(!fs.existsSync(path.join(cacheDirectory, cachedFixtures[1])))
      assert.deepEqual((await readStatus()).segments.bundled, localStatus.segments.bundled)
    }
    await clear.waitFor()
    await win.waitForFunction(() => {
      const clear = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === '一键清理非内置缓存')
      return clear?.disabled
    })
    const address = win.getByLabel('备用 BRouter 地址')
    await address.fill('http://127.0.0.1:16778/brouter')
    await win.getByRole('button', { name: '保存地址' }).click()
    await win.waitForFunction(async () => Boolean((await window.roadplan.getLocalRoutingStatus()).onlineBackupUrl))
    assert.match((await readStatus()).onlineBackupUrl, /^http:\/\/127\.0\.0\.1:16778\/brouter\/?$/)
  } else {
    await win.getByText(`已缓存 ${localStatus.segments.cached.length} 块`, { exact: true }).waitFor()
  }
  await win.getByRole('button', { name: '关闭弹窗', exact: true }).click()
  const exportRoute = (plan, format) => win.evaluate(({ plan, format }) => window.roadplan.exportRoute(plan, format), { plan, format })
  const state = () => app.evaluate(() => globalThis.exportReviewFixture)
  const decision = (response) => app.evaluate((_electron, response) => { globalThis.exportReviewFixture.review = response }, response)

  for (const [source, access] of [
    ['local-brouter', 'unverified'], ['local-brouter', 'prohibited'], ['online-brouter', 'unverified'], ['amap-cycling', 'prohibited']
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

  await decision(0)
  const initial = (await state()).events.length
  const gpx = await exportRoute(plan('online-brouter-route', 'online-brouter'), 'gpx')
  assert.match(fs.readFileSync(gpx.savedPath, 'utf8'), /<trkpt lat="24\.5020000" lon="118\.0130000">/)
  const fit = await exportRoute(plan('amap-route', 'amap-cycling'), 'fit')
  assert.equal(fs.readFileSync(fit.savedPath).toString('ascii', 8, 12), '.FIT')
  assert.deepEqual((await state()).events.slice(initial).map(({ type }) => type), ['save', 'save'])
  let reviewedNavigationExports = 0
  if (delta) {
    const pending = plan('pending-review', 'local-brouter')
    pending.legs[0].reviewPending = { projectRevision: 1, legId: pending.legs[0].id,
      requestKey: 'pending', legRevision: 7, inputHash: 'fixture' }
    const beforeHold = (await state()).events.length
    for (const format of ['fit', 'gpx']) await assert.rejects(exportRoute(pending, format), /桥隧复核进行中/)
    assert.equal((await state()).events.length, beforeHold, 'pending review must precede all native dialogs')
    for (const source of ['local-brouter', 'online-brouter']) {
      const crossing = plan(`${source}-crossings`, source, 'unverified')
      crossing.legs[0].risks = [
        { ...crossing.legs[0].risks[0], label: '缺标河口桥', requiresExportReview: true },
        { ...crossing.legs[0].risks[0], kind: 'tunnel', label: '缺标河口隧道', requiresExportReview: true }
      ]
      const beforeReview = (await state()).events.length
      assert.equal(await exportRoute(crossing, 'fit'), null)
      const review = (await state()).events.slice(beforeReview)
      assert.equal(review.length, 1, 'cancel leaves the file chooser unopened')
      assert.equal(review[0].prompt, '核验路线桥隧通行')
      assert.match(review[0].detail, /缺标河口桥/)
      assert.match(review[0].detail, /缺标河口隧道/)
      assert.equal(review[0].defaultId, 0)
      assert.equal(review[0].cancelId, 0)
      await decision(1)
      for (const format of ['gpx', 'fit']) {
        const saved = await exportRoute(crossing, format)
        assert(fs.statSync(saved.savedPath).size > 0)
        reviewedNavigationExports++
      }
      const draft = await exportRoute(crossing, 'geojson')
      assert.equal(JSON.parse(fs.readFileSync(draft.savedPath, 'utf8')).features[0].properties.draftOnly, true)
      const prohibited = plan(`${source}-flagged-prohibited`, source, 'prohibited')
      prohibited.legs[0].risks[0].requiresExportReview = true
      await assert.rejects(exportRoute(prohibited, 'gpx'), /禁骑/)
      await decision(0)
      assert.equal(await exportRoute(crossing, 'fit'), null)
      assert.deepEqual((await state()).events.slice(beforeReview).map(({ type }) => type), [
        'review', 'review', 'save', 'review', 'save', 'save', 'review'
      ])
    }
  }
  assert.equal((await state()).blockedFetches, 0)
  const report = { baseline, workspace, hardBlockedNavigationExports: 8, savedBridgeDrafts: 4,
    testedSources: ['local-brouter', 'online-brouter', 'amap-cycling'], reviewedNavigationExports, pendingReviewHolds: delta ? 2 : 0,
    navigationExportsWithoutReviewableRisks: 2,
    outboundRoutingRequests: 0, localStatusPanelVerified: true, cacheLimitAndBackupVerified: Boolean(localStatus.cache),
    cacheDeletionVerified: workspace && Boolean(localStatus.cache), bundledTiles: localStatus.segments.bundled.length }
  console.log(JSON.stringify(report, null, 2))
  if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n')
} finally {
  if (app) await app.close()
  assert.equal(path.dirname(fs.realpathSync(profile)), root)
  assert(path.basename(profile).startsWith(profilePrefix))
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
