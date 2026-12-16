import { PbfReader } from 'pbf'
import { VectorTile } from '@mapbox/vector-tile'
import { fromVectorTileJs } from '@maplibre/vt-pbf'
import Point from '@mapbox/point-geometry'
import mlcontour from 'maplibre-contour'
import { expect, it } from 'vitest'
import { lowReliefIntervals, contourPlan, contourIntervalsFor, filterContourTile } from '../shared/contour-quality'

const ring = (width: number, height: number) => [[20, 20], [20 + width, 20], [20 + width, 20 + height],
  [20, 20 + height], [20, 20]]
const ridge = [[-1, 300], [256, 220], [513, 260]]
const seam = [[-1, 20], [20, -1]]

function tile(paths: number[][][], ele = 0, scale = 8) {
  return fromVectorTileJs({ layers: { contours: {
    version: 2, name: 'contours', extent: 512 * scale, length: 1,
    feature: () => ({
      id: 7, type: 2, properties: { ele, level: 1 }, extent: 512 * scale,
      loadGeometry: () => paths.map(path => path.map(([x, y]) => new Point(x * scale, y * scale)))
    })
  } } }).slice().buffer
}

it.each([1, 8])('filters individual rings, slender fragments and same-edge stubs at scale %s', scale => {
  const shallow = [[125, 514], [155, 504], [185, 514]]
  const halfRing = [[125, 514], [155, 482], [185, 514]]
  const data = tile([ring(5, 5), ridge, ring(90, 85), ring(200, 6), [[-1, 3], [15, 20], [-1, 40]],
    [[10, 15], [31, 31]], seam, shallow, halfRing, ring(250, 110)], -100, scale)
  const result = new VectorTile(new PbfReader(new Uint8Array(filterContourTile(data)))).layers.contours
  const feature = result.feature(0)
  expect(feature.properties).toEqual({ ele: -100, level: 1 })
  expect(feature.loadGeometry().map(path => path.map(p => [p.x / scale, p.y / scale])))
    .toEqual([ridge, seam, shallow, ring(250, 110)])
})

it('keeps a winding ridge across adjacent maplibre-contour tiles while removing a ring at the same elevation', async () => {
  const manager = new mlcontour.LocalDemManager({
    demUrlPattern: 'synthetic/{z}/{x}/{y}', cacheSize: 2, maxzoom: 15, timeoutMs: 1000, encoding: 'terrarium'
  })
  // Supply only the input pixels. Use the real neighbour sampling, clipping and MVT encoder.
  manager.fetchAndParseTile = async (_z, tx, ty) => {
    const data = new Float32Array(128 * 128)
    for (let i = 0; i < data.length; i++) {
      const x = (tx - 1) * 128 + i % 128 + 0.5, y = (ty - 1) * 128 + Math.floor(i / 128) + 0.5
      data[i] = Math.max(x - 128 - 4 * Math.cos(y * Math.PI / 16), 10 - Math.hypot(x - 64, y - 64)) / 10
    }
    return { width: 128, height: 128, data }
  }
  const firstFeature = (data: ArrayBuffer) => new VectorTile(new PbfReader(new Uint8Array(data))).layers.contours.feature(0)
  for (const x of [1, 2]) {
    const { arrayBuffer } = await manager.fetchContourTile(13, x, 1, { levels: lowReliefIntervals[13] }, new AbortController())
    const input = firstFeature(arrayBuffer).loadGeometry()
    const output = firstFeature(filterContourTile(arrayBuffer))
    expect(output.properties).toEqual({ ele: 0, level: 1 })
    expect(input).toHaveLength(5)
    const open = input.filter(path => !path[0].equals(path[path.length - 1]))
    expect(open).toHaveLength(x === 1 ? 4 : 5)
    expect(output.loadGeometry()).toEqual(open)
  }
})

it('skips re-encoding empty or clean tiles, including zero-metre ridges, and removes isolated labels', () => {
  for (const data of [tile([ridge]), new ArrayBuffer(0)]) expect(filterContourTile(data)).toBe(data)
  expect(filterContourTile(tile([ring(100, 100)])).byteLength).toBe(0)
  for (const [minor, major] of Object.values(lowReliefIntervals)) {
    expect(major % minor).toBe(0)
    expect(minor).toBeGreaterThanOrEqual(25)
  }
})

it.each([false, true])('keeps supported seam bends without restoring isolated dots on a cached tile (detail %s)', detail => {
  const crossing = [[470, -2], [492, 40], [514, 74]]
  const bend = [[514, 98], [509, 109], [514, 120]]
  const isolated = [[514, 252], [509, 263], [514, 274]]
  const point = [[-2, 4], [4, -2]]
  const sweep = [[-2, 320], [58, 371], [-2, 420]]
  const noise = Array.from({ length: 90 }, (_, i) => ring(5 + i, 8 + i))
  const original = tile([bend, crossing, ...noise, point, isolated, sweep], 25)
  const filtered = filterContourTile(original, detail)
  const feature = new VectorTile(new PbfReader(new Uint8Array(filtered))).layers.contours.feature(0)
  expect(feature.loadGeometry().map(path => path.map(p => [p.x / 8, p.y / 8]))).toEqual([bend, crossing, sweep])
  expect(filterContourTile(filtered, detail)).toBe(filtered)
})

it('selects the same 425 m line on both sides of a continuous slope with a 400 m line on one side only', async () => {
  const manager = new mlcontour.LocalDemManager({
    demUrlPattern: 'fixture/{z}/{x}/{y}', cacheSize: 12, maxzoom: 15, timeoutMs: 2000, encoding: 'terrarium'
  })
  const surface = (dx: number) => new mlcontour.HeightTile(256, 256,
    (x, y) => 390 + .04 * (x + 256 * dx + .5) + .14 * (y + .5))
  manager.fetchAndParseTile = async (_z, tx, ty) => {
    const heights = surface(tx - 2)
    return { width: 256, height: 256, data: Float32Array.from({ length: 256 * 256 },
      (_, i) => heights.get(i % 256, (ty - 2) * 256 + Math.floor(i / 256))) }
  }
  const lines: number[][] = []
  for (const dx of [0, 1]) {
    const heights = surface(dx)
    const { levels, primary } = contourPlan(15, heights)
    const { arrayBuffer } = await manager.fetchContourTile(15, 2 + dx, 2, { levels }, new AbortController())
    const data = filterContourTile(arrayBuffer, false, heights, levels[0], primary)
    const layer = new VectorTile(new PbfReader(new Uint8Array(data))).layers.contours
    lines.push(Array.from({ length: layer?.length ?? 0 }, (_, i) => Number(layer.feature(i).properties.ele)))
  }
  expect(lines[0]).toContain(400)
  expect(lines[1]).not.toContain(400)
  expect(lines.every(side => side.includes(425))).toBe(true)
})

it('never reintroduces tiny rings, thin slivers, short seam fragments or invalid elevations as detail', () => {
  const small = Array.from({ length: 60 }, (_, i) => ring(10 + i, 16 + i))
  const fragments = [...small, ring(180, 120), ring(300, 8), seam, [[-1, 10], [51, 52], [-1, 90]]]
  expect(filterContourTile(tile(fragments, 25), true).byteLength).toBe(0)
  expect(filterContourTile(tile([ridge], -8192), true).byteLength).toBe(0)
  for (const ele of [-25, 0, 25]) {
    const filtered = filterContourTile(tile([...fragments, ridge], ele), true)
    const f = new VectorTile(new PbfReader(new Uint8Array(filtered))).layers.contours.feature(0)
    expect(f.properties.ele).toBe(ele)
    expect(f.loadGeometry()).toHaveLength(1)
  }
})

// Use the production marching-squares implementation across all nine DEMs.
// A shape centred on a corner will otherwise look like four open contours.
async function traced(
  elevation: (x: number, y: number) => number, interval: number, detail: boolean
) {
  const width = 128
  const manager = new mlcontour.LocalDemManager({
    demUrlPattern: 'fixture/{z}/{x}/{y}', cacheSize: 12, maxzoom: 15, timeoutMs: 2000, encoding: 'terrarium'
  })
  const surface = new mlcontour.HeightTile(width, width, (x, y) => Math.round(elevation(x + .5, y + .5) * 256) / 256)
  manager.fetchAndParseTile = async (_z, tx, ty) => ({
    width, height: width, data: Float32Array.from({ length: width * width },
      (_, i) => surface.get((tx - 2) * width + i % width, (ty - 2) * width + Math.floor(i / width)))
  })
  const { arrayBuffer } = await manager.fetchContourTile(15, 2, 2, { levels: [interval] }, new AbortController())
  const paths = (data: ArrayBuffer) => {
    const layer = new VectorTile(new PbfReader(new Uint8Array(data))).layers.contours
    if (!layer) return []
    return Array.from({ length: layer.length }, (_, i) => layer.feature(i).loadGeometry()).flat()
  }
  const filtered = filterContourTile(arrayBuffer, detail, surface, interval)
  expect(filterContourTile(filtered, detail, surface, interval)).toBe(filtered)
  return { before: paths(arrayBuffer), after: paths(filtered) }
}

it.each([[-200, 50], [0, 50], [25, 25], [3025, 25], [3600, 200], [5400, 100]])(
  'removes bumps and depressions across tile corners at %s m and a %s m interval', async (level, interval) => {
    for (const direction of [-1, 1]) {
      const relief = (x: number, y: number) => {
        const dx = x - 32 * Math.round(x / 32), dy = y - 32 * Math.round(y / 32)
        return level + direction * Math.max(-22, 12 - Math.hypot(dx, dy))
      }
      const { before, after } = await traced(relief, interval, interval === 25)
      expect(before.length).toBeGreaterThan(16)
      expect(before.some(path => !path[0].equals(path[path.length - 1]))).toBe(true)
      expect(after).toHaveLength(0)
    }
  }
)

it('preserves the identical long contour when the entire relief is shifted vertically', async () => {
  const results = []
  for (const level of [-125, 25, 3025, 5925]) {
    const { before, after } = await traced((x, y) => {
      const rise = Math.max(-20, Math.min(20, (x - 64 + 6 * Math.cos(y / 16)) / 3))
      if (x > 40) return level + rise
      return level + Math.max(rise, 9 - Math.hypot(x - 20, y - 32 * Math.round(y / 32)))
    }, 25, true)
    expect(before.length).toBeGreaterThan(4)
    expect(after).toHaveLength(1)
    expect(after[0]).toEqual(before.find(path => path.length > 100))
    results.push(after[0])
  }
  for (const line of results) expect(line).toEqual(results[0])
})

it('keeps an edge bend between two broad slopes but removes the identical arc around a small island', () => {
  const arc = tile([[[514, 332], [507, 347], [514, 361]]], 500)
  const crossing = new mlcontour.HeightTile(512, 512, (x, y) => 500 + (x - 507 - Math.min(22, (y - 347) ** 2 / 32)) / 2)
  const bump = new mlcontour.HeightTile(512, 512, (x, y) => 500 + 19 - Math.hypot(x - 526, y - 347))
  expect(filterContourTile(arc, false, crossing, 50)).toBe(arc)
  expect(filterContourTile(arc, false, bump, 50).byteLength).toBe(0)
  expect(filterContourTile(arc, true, crossing, 25).byteLength).toBe(0)
})

it('removes repeated long but shallow ripples and narrow ribbons while retaining a real broad summit', async () => {
  for (const displacement of [
    (x: number) => .3 * Math.sin(x * Math.PI / 36),
    (x: number) => Math.abs(x - 10 * Math.round(x / 10)) < 2 ? 9 : -8
  ]) {
    const result = await traced(x => 1200 + displacement(x), 50, false)
    expect(result.before.length).toBeGreaterThan(2)
    expect(result.after).toHaveLength(0)
  }
  const summit = await traced((x, y) => 1200 + 18 - .5 * Math.hypot(x - 64, y - 64), 50, false)
  expect(summit.after).toHaveLength(1)
  expect(summit.after).toEqual(summit.before)
})

it.each([[8, 1], [16, 2], [32, 4]])('thins crowded slopes by whole lines for a rise of %s m per sample', async (rise, multiple) => {
  const { before, after } = await traced(x => 4000 + (x - 64) * rise, 50, false)
  // The centre line at 4000 m is always retained. Each side contributes
  // ten more full lines at the selected spacing, including on the steepest grid.
  expect(after).toHaveLength(21)
  expect(after).toEqual(before.filter(path => {
    const height = 4000 + (path[0].x / 32 - 64) * rise
    return Math.round(height / 50) % multiple === 0
  }))
  for (const path of after) {
    expect(Math.abs(path[0].y - path[path.length - 1].y)).toBeGreaterThanOrEqual(4096)
  }
})

it.each([
  ['auto', 100, 50],
  [200, 200, 200],
  [100, 100, 100],
  [50, 100, 50]
] as const)('applies the 3D interval limit %s and marks every 200 m in the contour protocol', async (mode, mid, near) => {
  const source = new mlcontour.DemSource({ url: 'synthetic/{z}/{x}/{y}', maxzoom: 15, worker: false })
  // A continuous slope from -224 to +224 m across the centre tile.
  source.manager.fetchAndParseTile = async (_z, tx) => {
    const data = new Float32Array(128 * 128)
    for (let i = 0; i < data.length; i++) data[i] = ((tx - 1) * 128 + i % 128 + 0.5 - 64) * 3.5
    return { width: 128, height: 128, data }
  }
  const template = source.contourProtocolUrl({ thresholds: contourIntervalsFor(mode) })
  for (const [z, step] of [[10, 200], [11, 200], [12, 200], [13, mid], [14, mid], [15, near]]) {
    const url = template.replace('{z}/{x}/{y}', `${z}/1/1`)
    const { data } = await source.contourProtocolV4({ url }, new AbortController())
    const layer = new VectorTile(new PbfReader(new Uint8Array(filterContourTile(data)))).layers.contours
    const values = Array.from({ length: layer.length }, (_, i) => layer.feature(i).properties)
      .sort((a, b) => Number(a.ele) - Number(b.ele))
    expect(values, `z${z}`).toEqual(Array.from({ length: 400 / step + 1 }, (_, i) => {
      const ele = i * step - 200
      return { ele, level: ele % 200 === 0 ? 1 : 0 }
    }))
  }
})
