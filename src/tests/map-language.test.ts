import { createExpression, validateStyleMin } from '@maplibre/maplibre-gl-style-spec'
import { describe, expect, it } from 'vitest'
import {
  buildUnifiedMapStyle,
  customXyzSource,
  isPointInChinaLabelZone,
  isValidXyzUrl,
  resolveLocalizedFeatureName
} from '../shared/map-style'

describe('Map Style Validation & Global Bilingual Localization Rules', () => {
  it('validates XYZ queries in any coordinate order and credits the default raster source', () => {
    const url = 'https://tiles.example.test/map?x={x}&y={y}&z={z}'
    expect(isValidXyzUrl(url)).toBe(true)
    expect(isValidXyzUrl('file:///tiles/{x}/{y}/{z}')).toBe(false)
    expect(customXyzSource(url).tiles).toEqual([url])
    expect(customXyzSource('').attribution).toContain('OpenStreetMap')
  })

  it('produces a valid MapLibre GL v8 StyleSpecification with rich layers and terrain contours', () => {
    const counts: Record<string, number> = {}
    const contourUrl = 'contour://dem/{z}/{x}/{y}?thresholds=10:100:500'
    const demUrl = 'dem://https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'

    for (const id of ['osm', 'cyclosm', 'strava-heatmap', 'esri-sat', 'amap-road', 'custom'] as const) {
      const style = buildUnifiedMapStyle({
        initialBasemapId: id,
        customTileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        heatmapTileUrl: '',
        showHeatmapOverlay: id === 'strava-heatmap',
        contourTilesUrl: contourUrl,
        demTilesUrl: demUrl
      })
      const errors = validateStyleMin(style as Parameters<typeof validateStyleMin>[0])
      expect(errors, `Style errors for ${id}: ${JSON.stringify(errors)}`).toEqual([])
      counts[id] = style.layers.length

      const layerIds = new Set(style.layers.map((l) => l.id))
      if (id === 'cyclosm') {
        expect(layerIds.has('terrain-hillshade')).toBe(true)
        expect(style.sources['terrain-dem']).toMatchObject({ tiles: [demUrl + '?shade'] })
        expect(layerIds.has('contour-lines')).toBe(true)
        expect(layerIds.has('contour-labels')).toBe(true)
        const hillshadeIdx = style.layers.findIndex((l) => l.id === 'terrain-hillshade')
        const contourIdx = style.layers.findIndex((l) => l.id === 'contour-lines')
        const waterIdx = style.layers.findIndex((l) => l.id === 'water')
        expect(hillshadeIdx).toBeGreaterThanOrEqual(0)
        expect(contourIdx).toBeGreaterThan(hillshadeIdx)
        expect(contourIdx).toBeLessThan(waterIdx)
      } else {
        expect(style.sources['contour-source']).toBeUndefined()
        expect(style.sources['terrain-dem']).toBeUndefined()
        expect(layerIds.has('terrain-hillshade')).toBe(false)
        expect(layerIds.has('contour-lines')).toBe(false)
        expect(layerIds.has('contour-labels')).toBe(false)
      }
    }
    expect(counts.osm).toBeGreaterThan(80)
    expect(counts.cyclosm).toBeGreaterThan(80)
    expect(counts['strava-heatmap']).toBeGreaterThan(50)
    expect(counts['esri-sat']).toBeGreaterThan(15)
  })

  it('masks both contours and labels under water while leaving cycling overlays above roads', () => {
    const { layers } = buildUnifiedMapStyle({
      initialBasemapId: 'cyclosm', customTileUrl: '', heatmapTileUrl: '', showHeatmapOverlay: true,
      contourTilesUrl: 'dem-contour://{z}/{x}/{y}'
    })
    const ids = layers.map(layer => layer.id)
    const order = ['contour-lines', 'contour-labels', 'waterway_tunnel', 'water', 'highway-primary', 'cyclosm-dedicated-cycleway']
    expect(ids.filter(id => order.includes(id))).toEqual(order)
    const labels = layers.find(layer => layer.id === 'contour-labels')
    if (labels?.type !== 'symbol') throw Error('Missing contour labels')
    const passes = createExpression(labels.filter, 'filter')
    const label = createExpression(labels.layout?.['text-field'], 'text-field')
    if (passes.result !== 'success' || label.result !== 'success') throw Error('Invalid contour expressions')
    for (const ele of [-100, 0, 100, 1550]) {
      const line = { type: 'LineString' as const, properties: { level: 1, ele } }
      expect(passes.value.evaluate({ zoom: 14 }, line)).toBe(true)
      expect(label.value.evaluate({ zoom: 14 }, line)).toBe(`${ele} m`)
    }
  })

  it.each([[undefined, 'visible'], [false, 'none'], [true, 'visible']] as const)(
    'uses clear CyclOSM contour defaults and respects the saved preference %s', (showContours, visibility) => {
      const { layers } = buildUnifiedMapStyle({
        initialBasemapId: 'cyclosm', customTileUrl: '', heatmapTileUrl: '', showHeatmapOverlay: false,
        contourTilesUrl: 'dem-contour://{z}/{x}/{y}', showContours
      })
      for (const id of ['contour-lines', 'contour-labels']) {
        const layer = layers.find(item => item.id === id)
        expect(layer && 'layout' in layer && layer.layout?.visibility).toBe(visibility)
      }
    })

  it('classifies China vs foreign cities accurately in CHINA_LABEL_POLYGON', () => {
    const insideChina: [string, number, number][] = [
      ['Beijing', 116.397, 39.908],
      ['Shanghai', 121.474, 31.23],
      ['Xiamen', 118.089, 24.479],
      ['Hong Kong', 114.169, 22.319],
      ['Taipei', 121.565, 25.033],
      ['Sanya', 109.512, 18.253],
      ['Kashgar', 75.99, 39.47],
      ['Lhasa', 91.132, 29.653],
      ['Mohe', 122.536, 52.972],
      ['Yanji', 129.509, 42.891],
      ['Dandong', 124.384, 40.127],
      ['Fuyuan', 134.286, 48.362],
      ['Jinghong', 100.797, 22.008],
      ['Fangchenggang', 108.355, 21.686]
    ]
    for (const [name, lon, lat] of insideChina) {
      expect(isPointInChinaLabelZone(lon, lat), `${name} should be inside China`).toBe(true)
    }

    const outsideChina: [string, number, number][] = [
      ['Seoul', 126.978, 37.566],
      ['Jeju', 126.531, 33.499],
      ['Tokyo', 139.691, 35.689],
      ['Okinawa', 127.68, 26.212],
      ['Vladivostok', 131.886, 43.115],
      ['Khabarovsk', 135.072, 48.48],
      ['Ulaanbaatar', 106.906, 47.921],
      ['Almaty', 76.889, 43.238],
      ['Kathmandu', 85.324, 27.717],
      ['Hanoi', 105.834, 21.028],
      ['Bangkok', 100.502, 13.756],
      ['Johor Bahru', 103.761, 1.466],
      ['Singapore', 103.82, 1.352],
      ['Moscow', 37.618, 55.756]
    ]
    for (const [name, lon, lat] of outsideChina) {
      expect(isPointInChinaLabelZone(lon, lat), `${name} should be outside China`).toBe(false)
    }
  })

  it('never leaks raw local non-Chinese scripts abroad while keeping Chinese villages inside China', () => {
    expect(resolveLocalizedFeatureName({ name: '曹碾村', name_en: '曹碾村' }, true)).toBe('曹碾村')
    expect(
      resolveLocalizedFeatureName(
        { name: 'Johor Bahru', 'name:zh': '新山', 'name:en': 'Johor Bahru' },
        false
      )
    ).toBe('新山')
    expect(
      resolveLocalizedFeatureName({ name: 'Woodlands', 'name:en': 'Woodlands' }, false)
    ).toBe('Woodlands')
    // Planetiler tiles in Russia often mirror Cyrillic in legacy `name_en`; must yield '' rather than Cyrillic
    expect(
      resolveLocalizedFeatureName(
        { name: 'Потылиха', name_en: 'Потылиха', 'name:nonlatin': 'Потылиха' },
        false
      )
    ).toBe('')
    // Japanese street with English translation
    expect(
      resolveLocalizedFeatureName(
        { name: '三宅坂ジャンクション', 'name:en': 'Miyakezaka Junction' },
        false
      )
    ).toBe('Miyakezaka Junction')
  })
})
