import type { Map as MapLibreMap } from 'maplibre-gl'
import { afterEach, expect, it, vi } from 'vitest'
import { mountTerrain, saveCamera, savedCamera, terrainRestriction, terrainTileAllowed } from '../renderer/src/components/terrain-view'
import { cachedTerrainTile, reusableTile } from '../renderer/src/components/terrain-cache'
import { requestTile, serveTile, shadeDependencies } from '../renderer/src/components/terrain-channel'
import { attachMapProgress, tileProgress } from '../renderer/src/components/map-tile-progress'
import type { PrivacyZone, RouteLeg } from '../shared/types'

const zone: PrivacyZone = {
  zoneId: 'private', name: '', enabled: true, shapeType: 'circle', coordinates: [[1, 1]], radiusM: 300,
  exitGates: [], createdAt: ''
}

it('limits 3D to known WGS84 maps with connectivity and a readable privacy configuration', () => {
  for (const id of ['osm', 'cyclosm', 'strava-heatmap', 'esri-sat'] as const) {
    expect(terrainRestriction(id, false, [zone], [4, 4], [], [])).toBeUndefined()
  }
  for (const id of ['amap-road', 'custom'] as const) {
    expect(terrainRestriction(id, false, [], [4, 4], [], [])).toContain('切换')
  }
  expect(terrainRestriction('osm', true, [], [4, 4], [], [])).toContain('离线')
  expect(terrainRestriction('osm', false, undefined, [4, 4], [], [])).toContain('隐私')
})

it('guards the camera centre, explicit stops and hidden route bends', () => {
  const leg: RouteLeg = { id: 'leg', fromIndex: 0, toIndex: 1, mode: 'cycle-main', viaCoords: [[1, 1]],
    coordinates: [], ascentM: 0, descentM: 0, distanceM: 0 }
  expect(terrainRestriction('osm', false, [zone], [1, 1], [], [])).toContain('隐私')
  expect(terrainRestriction('osm', false, [zone], [4, 4], [{ id: 'a', lon: 1, lat: 1 }], [])).toContain('隐私')
  expect(terrainRestriction('osm', false, [zone], [4, 4], [], [leg])).toContain('隐私')
})

it('protects the entire requested tile and the contour worker’s adjacent tiles', () => {
  expect(terrainTileAllowed('dem-shared://8/128/127', [zone], false)).toBe(false)
  expect(terrainTileAllowed('dem-shared://8/128/127?shade', [zone], false)).toBe(false)
  expect(terrainTileAllowed('dem-shared://8/129/127', [zone], false)).toBe(true)
  expect(terrainTileAllowed('dem-contour://8/129/127?level=0', [zone], true)).toBe(false)
  expect(terrainTileAllowed('dem-contour://8/130/127', [zone], true)).toBe(true)
  expect(terrainTileAllowed('dem-contour://8/255/127', [{ ...zone, coordinates: [[-179.9, 1]] }], true)).toBe(false)
  expect(terrainTileAllowed('dem-contour://8/129/127', [{ ...zone, enabled: false }], true)).toBe(true)
  expect(terrainTileAllowed('dem-contour://8/129/127', [{ ...zone, radiusM: NaN }], true)).toBe(false)
  expect(terrainTileAllowed('dem-contour://8/129/127', undefined, true)).toBe(false)
  expect(terrainTileAllowed('invalid', [zone], true)).toBe(false)
})

function fakeTerrainMap() {
  const layers = new Map([['contour-lines', 'visible'], ['contour-labels', 'none'], ['terrain-hillshade', 'visible']])
  const sources = new Set<string>()
  const setTerrain = vi.fn()
  const on = vi.fn()
  const map = {
    getStyle: () => ({ layers: [] }),
    getLayer: (id: string) => layers.has(id),
    getLayoutProperty: (id: string) => layers.get(id),
    setLayoutProperty: (id: string, _: string, value: string) => layers.set(id, value),
    addLayer: (layer: { id: string }) => layers.set(layer.id, 'visible'),
    removeLayer: (id: string) => layers.delete(id),
    addSource: vi.fn((id: string) => sources.add(id)),
    removeSource: (id: string) => sources.delete(id),
    getSource: (id: string) => sources.has(id),
    getTerrain: () => setTerrain.mock.lastCall?.[0],
    setTerrain, on, off: vi.fn(), easeTo: vi.fn()
  } as unknown as MapLibreMap
  const options = { basemap: 'cyclosm' as const, dem: 'dem', contours: 'lines', showContours: true, onFailure: vi.fn() }
  return { map, sources, layers, setTerrain, on, options }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('restores the previous camera for this project only, including an explicit return to 2D', () => {
  const items = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: items.get.bind(items), setItem: items.set.bind(items), removeItem: items.delete.bind(items) })
  const camera = { center: [45, 20] as [number, number], zoom: 12.4, pitch: 41, bearing: -30,
    terrain: true, basemap: 'cyclosm' as const }
  saveCamera('one', camera)
  expect(savedCamera('one')).toEqual(camera)
  expect(savedCamera('two')).toBeUndefined()
  saveCamera('one', { ...camera, terrain: false, pitch: 0 })
  expect(savedCamera('one')).toMatchObject({ terrain: false, pitch: 0 })
  saveCamera('one', { ...camera, center: [42, Infinity] })
  expect(savedCamera('one')).toBeUndefined()
  saveCamera('one', { ...camera, basemap: 'amap-road' })
  expect(savedCamera('one')).toBeUndefined()
  saveCamera('one')
  expect(items.size).toBe(0)
})

it('counts finished tiles only once and excludes cancelled or irrelevant requests from progress', () => {
  const p = tileProgress(), a = {}, b = {}, c = {}
  for (const tile of [a, b, b, c]) p.start(tile)
  expect(p.percent).toBe(0)
  expect(p.finish(a, true)).toBe(true)
  expect(p.finish(a, true)).toBe(false)
  expect(p.finish({}, true)).toBe(false)
  expect(p.percent).toBe(33)
  p.finish(b, false)
  expect(p.percent).toBe(50)
  p.finish(c, true)
  expect(p.percent).toBe(100)
  expect(p.busy).toBe(false)
  p.reset()
  expect(p.percent).toBe(0)
})

it('waits for the first terrain frame to request its additional tiles before showing completion', () => {
  vi.useFakeTimers()
  const attrs = new Map<string, string>()
  const bar = {
    hidden: true, dataset: {}, style: { setProperty: vi.fn() }, remove: vi.fn(), setAttribute: attrs.set.bind(attrs)
  }
  vi.stubGlobal('document', { createElement: () => bar })
  const group = { append: vi.fn() } as unknown as HTMLDivElement
  const handlers = new Map<string, (event?: object) => void>()
  const map = {
    on: handlers.set.bind(handlers), off: handlers.delete.bind(handlers), getTerrain: () => ({}),
    isMoving: () => false, loaded: () => false
  } as unknown as MapLibreMap
  const progress = attachMapProgress(map, group)
  const emit = (type: string, tile?: object) => handlers.get(type)?.({
    type, tile, source: { type: 'raster-dem' }, sourceId: 'terrain-mesh'
  })
  const a = {}, b = {}, c = {}
  emit('sourcedataloading', a)
  emit('sourcedataloading', b)
  vi.advanceTimersByTime(180)
  expect(bar.hidden).toBe(false)
  emit('sourcedata', a)
  expect(attrs.get('aria-valuenow')).toBe('50')
  expect(bar.style.setProperty).toHaveBeenLastCalledWith('--loaded', '50')
  const extra = {}
  emit('sourcedataloading', extra)
  expect(attrs.get('aria-valuenow')).toBe('50')
  emit('sourcedataabort', extra)
  emit('sourcedata', b)
  emit('render')
  expect(attrs.get('aria-valuenow')).not.toBe('100')
  emit('sourcedataloading', c)
  expect(attrs.get('aria-valuenow')).toBe('66')
  emit('sourcedata', c)
  emit('render')
  emit('idle')
  expect(attrs.get('aria-valuenow')).toBe('100')
  expect(bar.style.setProperty).toHaveBeenLastCalledWith('--loaded', '100')
  vi.advanceTimersByTime(450)
  expect(bar.hidden).toBe(true)
  emit('sourcedataloading', a)
  vi.advanceTimersByTime(180)
  expect(attrs.get('aria-valuenow')).toBe('0')
  progress.reset()
  expect(bar.hidden).toBe(true)
  progress.destroy()
  expect(handlers.size).toBe(0)
})

it('admits compact terrain PNGs and empty contour tiles, excluding unknown URLs and bad PNGs', () => {
  const key = 'dem-shared://10/624/413'
  const bytes = new ArrayBuffer(80)
  expect(reusableTile(key, bytes)).toBe(false)
  const png = new DataView(bytes)
  png.setUint32(0, 0x89504e47)
  png.setUint32(4, 0x0d0a1a0a)
  png.setUint32(16, 256)
  png.setUint32(20, 256)
  png.setUint32(72, 0x49454e44)
  expect(reusableTile(key, bytes)).toBe(true)
  expect(reusableTile('https://other.test/10/624/413', bytes)).toBe(false)
  expect(reusableTile('dem-contour://10/624/413', new ArrayBuffer(0))).toBe(true)
  expect(reusableTile('dem-contour://10/624/413', new ArrayBuffer(131073))).toBe(false)
})

it('does not start a request if privacy changes during a read or if loading was cancelled', async () => {
  const load = vi.fn(async () => ({ data: new ArrayBuffer(0) }))
  const stop = new AbortController()
  const check = vi.fn<() => void>(() => { throw new Error('private') }).mockImplementationOnce(() => undefined)
  await expect(cachedTerrainTile('dem-contour://8/128/127', stop.signal, check, load)).rejects.toThrow('private')
  stop.abort()
  await expect(cachedTerrainTile('dem-contour://8/128/127', stop.signal, vi.fn(), load)).rejects.toMatchObject({ name: 'AbortError' })
  expect(load).not.toHaveBeenCalled()
  await cachedTerrainTile('dem-contour://8/128/127', new AbortController().signal, vi.fn(), load)
  expect(load).toHaveBeenCalledOnce()
})

it('delivers each terrain tile to the right consumer and reports corrupt tiles separately', async () => {
  const handle = serveTile(async url => {
    if (!url) throw new Error('缺少有效高程')
    return new Uint8Array([Number(url)]).buffer
  })
  const read = (url: string) => requestTile((data, port) => {
    void handle(new MessageEvent('message', { data, ports: [port] }))
  }, url, new AbortController().signal)
  const [a, b] = await Promise.all([read('1'), read('2')])
  expect(new Uint8Array(a)[0]).toBe(1)
  expect(new Uint8Array(b)[0]).toBe(2)
  await expect(read('')).rejects.toThrow('缺少有效高程')
})

it('allows a nearly completed DEM to finish on a view change, while discarding its stale response', async () => {
  vi.useFakeTimers()
  const view = new AbortController()
  const check = vi.fn()
  const read = cachedTerrainTile('dem-shared://12/10/11', view.signal, check, async signal => {
    view.abort()
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(signal.aborted).toBe(true)
    return { data: new ArrayBuffer(0) }
  })
  await expect(read).rejects.toMatchObject({ name: 'AbortError' })
  expect(check).toHaveBeenCalledTimes(3)
})

it('rechecks privacy even if the map moves immediately after a DEM finishes', async () => {
  const view = new AbortController()
  const read = cachedTerrainTile('dem-shared://12/10/11', view.signal, () => {
    if (view.signal.aborted) throw new Error('private')
  }, async signal => {
    view.abort()
    expect(signal.aborted).toBe(false)
    return { data: new ArrayBuffer(0) }
  })
  await expect(read).rejects.toThrow('private')
})

it('propagates cancelled terrain requests to the worker and skips pre-cancelled reads', async () => {
  const stop = new AbortController()
  const aborted = vi.fn()
  const handle = serveTile((_, controller) => new Promise<ArrayBuffer>(resolve => {
    controller.signal.addEventListener('abort', () => { aborted(); resolve(new ArrayBuffer(0)) })
  }))
  const post = vi.fn((data: string, port: MessagePort) => {
    void handle(new MessageEvent('message', { data, ports: [port] }))
  })
  const reading = requestTile(post, 'dem', stop.signal)
  stop.abort()
  await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce())
  await expect(requestTile(post, 'dem', stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(post).toHaveBeenCalledOnce()
})

it('invalidates only provisional shading waiting for the DEM that actually arrived', () => {
  const pending = shadeDependencies()
  const a = { z: 12, x: 1, y: 3 }, b = { z: 12, x: 3, y: 3 }
  pending.record('left', a, ['center'])
  pending.record('right', b, ['center', 'above'])
  expect(pending.available('unrelated')).toEqual([])
  expect(pending.available('center')).toEqual([a, b])
  expect(pending.available('center')).toEqual([])
  pending.record('right', b, ['above'])
  pending.record('right', b, [])
  expect(pending.available('above')).toEqual([])
})

it('coalesces shade refreshes after the first frame and removes the worker listener on exit', () => {
  vi.useFakeTimers()
  const { map, on, options } = fakeTerrainMap()
  const worker = new EventTarget() as Worker
  const ready = vi.fn(() => false), refreshTiles = vi.fn()
  Object.assign(map, { isSourceLoaded: ready, refreshTiles })
  const view = mountTerrain(map, { ...options, worker })
  const idle = on.mock.calls.find(([event]) => event === 'idle')![1]
  const tile = { z: 12, x: 1, y: 3 }
  const notify = () => worker.dispatchEvent(new MessageEvent('message', { data: { refreshShades: [tile] } }))
  worker.dispatchEvent(new MessageEvent('message', { data: 'dem-shared://12/1/3' }))
  notify()
  notify()
  vi.advanceTimersByTime(150)
  expect(refreshTiles).not.toHaveBeenCalled()
  ready.mockReturnValue(true)
  idle()
  idle()
  expect(refreshTiles).toHaveBeenCalledExactlyOnceWith('terrain-shade', [tile])
  notify()
  view.destroy()
  notify()
  vi.advanceTimersByTime(500)
  expect(refreshTiles).toHaveBeenCalledTimes(1)
})

it('uses one terrain surface, suppresses duplicate isolines and restores the previous 2D settings', () => {
  vi.useFakeTimers()
  const { map, sources, layers, setTerrain, on, options } = fakeTerrainMap()
  const original = new Map(layers)
  const view = mountTerrain(map, options)
  expect(setTerrain).toHaveBeenCalledWith({ source: 'terrain-mesh', exaggeration: 1 })
  expect(map.addSource).toHaveBeenCalledWith('terrain-mesh', expect.objectContaining({ tiles: ['dem'] }))
  expect(map.addSource).toHaveBeenCalledWith('terrain-shade', expect.objectContaining({ tiles: ['dem?shade'] }))
  expect(layers.get('contour-lines')).toBe('none')
  view.setContours(false)
  expect(layers.get('terrain-isolines')).toBe('none')
  expect(layers.get('terrain-elevations')).toBe('none')
  on.mock.calls[0][1]({ sourceId: 'terrain-mesh', tile: { dem: {} } })
  vi.advanceTimersByTime(15000)
  expect(options.onFailure).not.toHaveBeenCalled()
  view.destroy()
  view.destroy()
  expect(setTerrain).toHaveBeenLastCalledWith(null)
  expect(sources.size).toBe(0)
  expect(layers).toEqual(original)
})

it('times out only when no elevation tile arrives and cancels the timeout on manual exit', () => {
  vi.useFakeTimers()
  const { map, options, on } = fakeTerrainMap()
  mountTerrain(map, options).destroy()
  const next = mountTerrain(map, options)
  on.mock.lastCall?.[1]({ sourceId: 'terrain-shade', tile: { dem: {} } })
  vi.advanceTimersByTime(14000)
  expect(options.onFailure).toHaveBeenCalledOnce()
  next.destroy()
})

it('rolls back partial setup when the renderer rejects terrain', () => {
  vi.useFakeTimers()
  const { map, sources, layers, options, setTerrain } = fakeTerrainMap()
  const original = new Map(layers)
  setTerrain.mockImplementationOnce(() => { throw new Error('unsupported') })
  expect(() => mountTerrain(map, options)).toThrow('unsupported')
  expect(layers).toEqual(original)
  expect(sources.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('distinguishes terrain mesh, empty viewport, visible lines and failed contours', () => {
  vi.useFakeTimers()
  const { map, on, options } = fakeTerrainMap()
  const onStatus = vi.fn()
  let zoom = 9
  const features: object[] = []
  Object.assign(map, { getZoom: () => zoom, isSourceLoaded: () => true, queryRenderedFeatures: () => features })
  const view = mountTerrain(map, { ...options, onStatus })
  const emit = (kind: string, event = {}) => on.mock.calls.find(([type]) => type === kind)![1](event)
  emit('sourcedata', { sourceId: 'terrain-mesh', tile: { dem: {} } })
  expect(onStatus).toHaveBeenLastCalledWith('放大地图可查看等高线')
  zoom = 13
  emit('moveend')
  expect(onStatus).toHaveBeenLastCalledWith('已显示地形，等高线载入中')
  emit('idle')
  expect(onStatus).toHaveBeenLastCalledWith('当前视野无可显示的连续等高线')
  features.push({})
  emit('moveend')
  emit('idle')
  expect(onStatus).toHaveBeenLastCalledWith('地形与等高线已显示')
  emit('error', { sourceId: 'terrain-contours' })
  emit('idle')
  expect(onStatus).toHaveBeenLastCalledWith('部分等高线未载入，可关闭后重试')
  view.destroy()
})
