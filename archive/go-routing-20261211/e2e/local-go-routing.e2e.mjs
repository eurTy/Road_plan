import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright-core'
import gcoord from 'gcoord'
import { PbfWriter } from 'pbf'

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-e2e-ud-'))
const graph = process.argv[2] && path.resolve(process.argv[2])
const fixture = path.join(temp, 'roads.osm')
const p = [[119.295, 26.061], [119.303, 26.061], [119.310, 26.061], [119.320, 26.061], [119.300, 26.064], [119.315, 26.064]]
const detourEnds = [[119.295, 26.06145], [119.320, 26.06155]]
const closedTunnel = [[118.6397206, 24.8805301], [118.635606, 24.8836902], [118.6222407, 24.8912901]]
const restrictedRoad = [[-150, 40], [-149.997, 40]]

const nodes = [...p, ...detourEnds, ...closedTunnel, ...restrictedRoad].map(([lon, lat], i) =>
  `<node id="${i + 1}" lon="${lon}" lat="${lat}"><tag k="ele" v="15"/></node>`).join('')
fs.writeFileSync(fixture, `<osm version="0.6">${nodes}
<way id="11"><nd ref="1"/><nd ref="2"/><tag k="highway" v="secondary"/></way>
<way id="12"><nd ref="2"/><nd ref="3"/><tag k="highway" v="secondary"/><tag k="bridge" v="yes"/></way>
<way id="13"><nd ref="3"/><nd ref="4"/><tag k="highway" v="secondary"/></way>
<way id="14"><nd ref="7"/><nd ref="5"/><nd ref="6"/><nd ref="8"/><tag k="highway" v="cycleway"/></way>
<way id="15"><nd ref="9"/><nd ref="10"/><nd ref="11"/><tag k="highway" v="primary"/><tag k="tunnel" v="yes"/></way>
<way id="16"><nd ref="12"/><nd ref="13"/><tag k="highway" v="residential"/><tag k="bicycle" v="no"/></way>
</osm>`, 'utf8')
if (graph) {
  const folder = path.join(temp, 'local-routing')
  fs.mkdirSync(folder)
  fs.copyFileSync(graph, path.join(folder, 'road-network.rpg'))
}

function pbfBlock(type, payload) {
  const blob = new PbfWriter()
  blob.writeBytesField(1, payload)
  const data = blob.finish()
  const header = new PbfWriter()
  header.writeStringField(1, type)
  header.writeVarintField(3, data.length)
  const metadata = header.finish()
  const size = Buffer.alloc(4)
  size.writeUInt32BE(metadata.length)
  return Buffer.concat([size, metadata, data])
}

function extractPbf(firstId, wayId, points) {
  const header = new PbfWriter()
  header.writeStringField(4, 'OsmSchema-V0.6')
  const block = new PbfWriter()
  block.writeMessage(1, (_, strings) => {
    for (const label of ['', 'highway', 'cycleway']) strings.writeStringField(1, label)
  })
  block.writeMessage(2, (_, group) => {
    for (const [index, [lon, lat]] of points.entries()) group.writeMessage(1, (_, node) => {
      node.writeSVarintField(1, firstId + index)
      node.writeSVarintField(8, Math.round(lat * 1e7))
      node.writeSVarintField(9, Math.round(lon * 1e7))
    })
  })
  block.writeMessage(2, (_, group) => group.writeMessage(3, (_, way) => {
    way.writeVarintField(1, wayId)
    way.writePackedVarint(2, [1])
    way.writePackedVarint(3, [2])
    way.writePackedSVarint(8, [firstId, ...points.slice(1).map(() => 1)])
  }))
  return Buffer.concat([pbfBlock('OSMHeader', header.finish()), pbfBlock('OSMData', block.finish())])
}

// Both extracts share the same OSM node at their boundary.
const seam = [14.1, 52]
const crossRegion = [[14.09, 52], [14.11, 52]]
const coverageOrigin = 'https://download.geofabrik.de'
const extractUrl = (name) => `${coverageOrigin}/europe/${name}-latest.osm.pbf`
const coverageIndex = { type: 'FeatureCollection', features: [
  ['fixture-west', 13.7, seam[0]], ['fixture-east', seam[0], 14.5]
].map(([id, west, east]) => ({
  type: 'Feature', properties: { id, name: id, urls: { pbf: extractUrl(id) } },
  geometry: { type: 'Polygon', coordinates: [[[west, 51.7], [east, 51.7], [east, 52.3], [west, 52.3], [west, 51.7]]] }
})) }
const archives = {
  [extractUrl('fixture-west')]: extractPbf(1, 11, [crossRegion[0], seam]).toString('base64'),
  [extractUrl('fixture-east')]: extractPbf(2, 12, [seam, crossRegion[1]]).toString('base64')
}

let app
try {
  const entry = path.join(root, 'out/main/index.js')
  const renderer = pathToFileURL(path.join(root, 'out/renderer/index.html')).href
  app = await electron.launch({
    args: [entry, '--roadplan-hidden-fixture', `--user-data-dir=${temp}`],
    env: { ...process.env, ROADPLAN_HIDDEN_FIXTURE: '1', ROADPLAN_ALLOW_MULTI_INSTANCE: '1',
      ELECTRON_RENDERER_URL: renderer, AMAP_WEB_SERVICE_KEY: '' }
  })
  const win = await app.firstWindow()
  const providerLine = [detourEnds[0], p[4], p[5], detourEnds[1]]
    .map((coord) => gcoord.transform(coord, gcoord.WGS84, gcoord.GCJ02).join(',')).join(';')
  await app.evaluate(({ dialog, net }, { fixture, providerLine, coverageOrigin, coverageIndex, archives }) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] })
    globalThis.routingHTTP = { brouter: 0, amap: 0, regions: [], navigationExports: 0 }
    dialog.showSaveDialog = async () => {
      globalThis.routingHTTP.navigationExports++
      return { canceled: true }
    }
    const archiveGate = new Promise((resolve) => { globalThis.releaseFixtureArchives = resolve })
    const fetch = net.fetch.bind(net)
    net.fetch = async (url, options) => {
      const address = String(url)
      if (address.startsWith('https://brouter.de/')) {
        globalThis.routingHTTP.brouter++
        throw new Error('Unexpected BRouter request')
      }
      if (address.startsWith('https://restapi.amap.com/v5/direction/bicycling?')) {
        globalThis.routingHTTP.amap++
        return new Response(JSON.stringify({ status: '1', infocode: '10000', count: '1',
          route: { paths: [{ distance: 2710, steps: [{ polyline: providerLine }] }] } }),
        { headers: { 'content-type': 'application/json' } })
      }
      if (address.startsWith(coverageOrigin + '/')) {
        globalThis.routingHTTP.regions.push(address)
        if (address === coverageOrigin + '/index-v1.json') return Response.json(coverageIndex)
        if (archives[address]) {
          await archiveGate
          return new Response(Buffer.from(archives[address], 'base64'))
        }
        throw new Error('Unexpected regional coverage request')
      }
      return fetch(url, options)
    }
  }, { fixture, providerLine, coverageOrigin, coverageIndex, archives })
  await win.waitForFunction(() => !!window.roadplan?.getLocalRoutingStatus)
  const status = () => win.evaluate(() => window.roadplan.getLocalRoutingStatus())
  const compute = (points, mode = 'cycle-shortest', options) => win.evaluate(
    ({ points, mode, options }) => window.roadplan.computeRoute(points, mode, options), { points, mode, options }
  )

  if (graph) {
    const info = await status()
    assert.equal(info.state, 'ready')
    console.log(`本地路网 ${info.map.sources.join(' / ')}，${info.map.segments} 条边`)
    for (const [name, points, mode] of [
      ['福州至晋江', [[119.31161, 26.05336], [118.46630, 24.63825]], 'cycle-main'],
      ['福建 G228 多途经点', [[118.09375, 24.264743], [118.0142, 24.2052], [117.881065, 24.093543]], 'cycle-low-climb'],
      ['广岛', [[132.47537, 34.39726], [132.45485, 34.39553]], 'cycle-shortest'],
      ['开普敦', [[18.42667, -33.92543], [18.41532, -33.90261]], 'cycle-shortest']
    ]) {
      const start = performance.now()
      const result = await compute(points, mode)
      assert.equal(result.source, 'local-go', `${name} · ${result.warning}`)
      assert(result.coordinates.length > 4 && result.distanceM > 100)
      assert(result.parts.every((part) => part.source === 'local-go'))
      console.log(`${name} ${(result.distanceM / 1000).toFixed(3)} km，${result.coordinates.length} 点，${Math.round(performance.now() - start)} ms`)
    }
  } else if ((await status()).state === 'missing') {
    const missing = await compute([p[0], p[3]])
    assert.equal(missing.source, 'direct')
    assert.equal(missing.routingIssue?.code, 'missing-map')
    assert.deepEqual(missing.coordinates, [])
    assert.match(missing.warning, /导入/)
  }

  await win.getByRole('button', { name: '离线算路' }).click()
  await win.getByTestId('import-local-road-map').click()
  await win.getByText('roads.osm', { exact: true }).waitFor()
  const installed = await status()
  assert.equal(installed.state, 'ready')
  assert.deepEqual(installed.map.sources, ['roads.osm'])
  assert.equal(installed.map.segments, 8)
  const initial = await compute([p[0], p[3]])
  assert.equal(initial.source, 'local-go')
  assert(initial.coordinates.every((coord) => coord[1] === p[0][1]))
  const preview = await win.evaluate((points) => window.roadplan.previewRoute([{ waypoints: points, mode: 'cycle-shortest' }]), [p[0], p[3]])
  assert(!preview.aborted && preview.coordinatesList[0].length >= 4)
  const countRegionalRequests = () => app.evaluate(() => globalThis.routingHTTP.regions.length)
  const beforePreview = await countRegionalRequests()
  const previewOutside = await win.evaluate((points) =>
    window.roadplan.previewRoute([{ waypoints: points, mode: 'cycle-shortest' }]), crossRegion)
  assert.equal(previewOutside.coordinatesList[0]?.length ?? 0, 0)
  assert.equal(await countRegionalRequests(), beforePreview)
  const outside = await compute([[0, 0], [0.01, 0]])
  assert.equal(outside.source, 'direct')
  assert.deepEqual(outside.routingIssue, { code: 'outside-coverage', stop: 1 })
  assert.deepEqual(outside.coordinates, [])
  const beforeRestrictions = await countRegionalRequests()
  const noAccess = await compute(restrictedRoad)
  assert.deepEqual(noAccess.routingIssue, { code: 'no-nearby-road', stop: 1 })
  assert.deepEqual(noAccess.coordinates, [])

  const reviewed = await compute([p[0], p[3]], 'cycle-shortest', { amapReviewKey: 'fixture-key' })
  assert.equal(reviewed.source, 'local-go')
  assert.equal(reviewed.review?.amapCheck?.status, 'detour', reviewed.review?.amapCheck?.detail)
  assert.equal(reviewed.accessRerouted, 'amap')
  assert.deepEqual(reviewed.coordinates.map((coord) => coord.slice(0, 2)), [detourEnds[0], p[4], p[5], detourEnds[1]])
  const blocked = await compute([closedTunnel[0], closedTunnel.at(-1)])
  assert.equal(blocked.source, 'direct')
  assert.equal(blocked.blockedByProhibition, true)
  assert.deepEqual(blocked.coordinates, [])
  assert.equal(await countRegionalRequests(), beforeRestrictions)
  await win.getByRole('button', { name: '关闭弹窗', exact: true }).click()
  await win.waitForFunction(() => window.__roadplanMap?.getSource('planner-route'))
  const clickPin = async (coord, first) => {
    const point = await win.evaluate((center) => {
      const map = window.__roadplanMap
      map.jumpTo({ center, zoom: 16, pitch: 0, bearing: 0 })
      const rect = map.getCanvas().getBoundingClientRect()
      const { x, y } = map.project(center)
      return [rect.x + x, rect.y + y]
    }, coord)
    if (first) await win.mouse.dblclick(...point)
    else await win.mouse.click(...point)
  }
  await clickPin(crossRegion[0], true)
  await clickPin(crossRegion[1], false)
  const preparing = win.locator('[data-testid="leg-progress-0"][data-stage="preparing-coverage"]')
  await preparing.waitFor()
  assert.match(await preparing.textContent(), /准备路网/)
  const pins = win.locator('[title="点击定位到该途经点"] .tabular-nums')
  const originalPins = await pins.allTextContents()
  assert.equal(originalPins.length, 2)
  await win.getByRole('button', { name: 'FIT 路书', exact: true }).click()
  await win.getByText('路线仍有未完成的分段，请先完成算路', { exact: true }).waitFor()
  await app.evaluate(() => globalThis.releaseFixtureArchives())
  await win.getByTestId('leg-local-go-0').waitFor()
  assert.deepEqual(await pins.allTextContents(), originalPins)
  const connected = await compute(crossRegion)
  assert.equal(connected.source, 'local-go')
  assert.deepEqual(connected.coordinates.map((coord) => coord.slice(0, 2)), [crossRegion[0], seam, crossRegion[1]])
  assert.deepEqual((await status()).map.sources, ['roads.osm'])
  const requests = await app.evaluate(() => globalThis.routingHTTP)
  assert.equal(requests.brouter, 0)
  assert.equal(requests.amap, 1)
  assert.equal(requests.navigationExports, 0)
  assert.deepEqual(requests.regions.sort(), [
    coverageOrigin + '/index-v1.json', ...Object.keys(archives)
  ].sort())
  console.log('本地 Go 桌面测试通过。规划路线时自动补齐两个相邻地区，按原点重算，补齐期间阻止导航导出。')
} finally {
  await app?.close()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 125 })
}
