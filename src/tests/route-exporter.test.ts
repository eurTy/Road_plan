import { Decoder, Stream } from '@garmin/fitsdk'
import { describe, expect, it } from 'vitest'
import {
  buildRouteFitBytes,
  buildRouteGeoJson,
  buildRouteGpxXml,
  exportRouteToFile,
  generateAutoNavigationCuePoints,
  truncateUtf8Bytes
} from '../main/io/route-exporter'
import { computeDistanceAlongRouteMeters, computeGeodesicLengthMeters, navigationExportIssue } from '../shared/geo'
import { inferCueTypeFromText, formatCueDisplayText } from '../shared/opacity'
import type { RoutePlan, RouteRiskSegment } from '../shared/types'

const SAMPLE_PLAN: RoutePlan = {
  id: 'plan_1',
  name: '长安街辅路测试路书',
  waypoints: [
    { id: 'w1', lon: 116.39, lat: 39.908 },
    { id: 'w2', lon: 116.41, lat: 39.908 }
  ],
  legs: [
    {
      id: 'l1',
      fromIndex: 0,
      toIndex: 1,
      mode: 'cycle-frontage',
      coordinates: [
        [116.39, 39.908, 45],
        [116.4, 39.908, 48],
        [116.41, 39.908, 46]
      ],
      distanceM: 1710,
      ascentM: 3,
      descentM: 2
    }
  ],
  cuePoints: [
    {
      id: 'c1',
      name: '补水站',
      type: 'water',
      lon: 116.4,
      lat: 39.908,
      distanceM: 855
    },
    {
      id: 'c2',
      name: '汉庭酒店',
      type: 'lodging',
      lon: 116.41,
      lat: 39.908,
      distanceM: 1710
    }
  ],
  totalDistanceM: 1710,
  totalAscentM: 3,
  totalDescentM: 2
}

it('blocks navigation export for pending or partly connected cycling legs and preserves draft metadata', () => {
  const leg = SAMPLE_PLAN.legs[0]
  const pending = { ...SAMPLE_PLAN, legs: [{ ...leg, isPending: true }] }
  expect(() => exportRouteToFile(pending, 'gpx', '')).toThrow('未完成')
  expect(() => buildRouteGpxXml(pending)).toThrow('未完成')
  expect(buildRouteGeoJson(pending).features[0].properties).toMatchObject({ distanceM: 0, ascentM: 0, descentM: 0, pending: true })

  const partial: RoutePlan = {
    ...SAMPLE_PLAN,
    legs: [{
      ...leg,
      parts: [
        { startIndex: 0, endIndex: 1, source: 'online-brouter', profile: 'test' },
        { startIndex: 1, endIndex: 2, source: 'direct' }
      ]
    }]
  }
  expect(() => exportRouteToFile(partial, 'fit', '')).toThrow('骑行直连')
  expect(() => buildRouteFitBytes(partial)).toThrow('骑行直连')
  expect(generateAutoNavigationCuePoints(partial)).toEqual([])
  const geo = buildRouteGeoJson(partial)
  const firstEdgeM = Math.round(computeGeodesicLengthMeters(leg.coordinates.slice(0, 2)))
  expect(geo.features[0].properties).toMatchObject({ distanceM: firstEdgeM, ascentM: 3, descentM: 0, parts: partial.legs[0].parts })
  expect(geo.features[0].geometry).toMatchObject({ type: 'LineString', coordinates: leg.coordinates })
  expect(geo.features.at(-1)?.properties?.distanceM).toBe(firstEdgeM)
  expect(navigationExportIssue([{ ...leg, mode: 'ferry', parts: partial.legs[0].parts }])).toContain('手绘水上')
})

it('exports a selected 2D provider track without inventing elevations in GPX or FIT records', () => {
  const leg = SAMPLE_PLAN.legs[0]
  const plan: RoutePlan = { ...SAMPLE_PLAN, legs: [{ ...leg, auditIncomplete: true,
    selectedAlternativeId: 'provider-road-review-0', coordinates: leg.coordinates.map(([x, y]) => [x, y]),
    parts: [{ startIndex: 0, endIndex: 2, source: 'amap-cycling' }], ascentM: 0, descentM: 0 }] }
  const xml = buildRouteGpxXml(plan)
  expect(xml.match(/<trkpt /g)).toHaveLength(3)
  expect(xml).not.toContain('<ele>')
  const decoded = new Decoder(Stream.fromByteArray(Array.from(buildRouteFitBytes(plan)))).read()
  expect(decoded.errors).toHaveLength(0)
  expect(decoded.messages.recordMesgs).toHaveLength(3)
  for (const record of decoded.messages.recordMesgs ?? []) {
    expect(record.altitude).toBeUndefined()
    expect(record.enhancedAltitude).toBeUndefined()
  }
})

it('keeps ferry metadata and allows navigation for mapped crossings without known refusals', () => {
  const leg = SAMPLE_PLAN.legs[0]
  const plan: RoutePlan = { ...SAMPLE_PLAN, legs: [{ ...leg, parts: [
    { startIndex: 0, endIndex: 1, source: 'amap-cycling', ferry: { bicycle: 'allowed' } },
    { startIndex: 1, endIndex: 2, source: 'online-brouter', ferry: { bicycle: 'unknown' } }
  ] }] }
  expect(buildRouteFitBytes(plan)).toBeInstanceOf(Uint8Array)
  expect(buildRouteGpxXml(plan)).toContain('trkpt')
  expect(buildRouteGeoJson(plan).features[0].properties).toMatchObject({ parts: plan.legs[0].parts, ferryStatus: 'unknown' })
  expect(buildRouteGeoJson({ ...plan, legs: [{ ...leg, mode: 'ferry' }] }).features[0].properties?.ferryStatus).toBe('manual')
  plan.legs[0].parts![1].ferry!.bicycle = 'dismount'
  expect(navigationExportIssue(plan.legs)).toBeUndefined()
  expect(buildRouteGpxXml(plan)).toContain('trkpt')
  expect(navigationExportIssue([{ ...leg, warning: '路线含轮渡，请核对班次和自行车登船条件' }])).toBeUndefined()
  expect(navigationExportIssue([{ ...leg, mode: 'ferry' }])).toContain('手绘水上')
  expect(navigationExportIssue([{ ...leg, mode: 'freehand' }])).toBeUndefined()
})

it.each(['unverified', 'prohibited'] as const)('distinguishes %s crossing access from missing geometry', (access) => {
  const leg = SAMPLE_PLAN.legs[0]
  const risk: RouteRiskSegment = { kind: 'bridge', label: '测试跨水桥梁', access,
    coordinates: leg.coordinates.slice(0, 2), distanceM: 855 }
  const plan: RoutePlan = { ...SAMPLE_PLAN, legs: [{ ...leg, risks: [risk], parts: [
    { startIndex: 0, endIndex: 2, source: 'online-brouter' }
  ] }] }
  if (access === 'unverified') {
    expect(buildRouteFitBytes(plan)).toBeInstanceOf(Uint8Array)
    expect(buildRouteGpxXml(plan)).toContain('trkpt')
    return
  }
  expect(() => exportRouteToFile(plan, 'fit', '')).toThrow('请绕行')
  expect(() => exportRouteToFile(plan, 'gpx', '')).toThrow('请绕行')
  expect(generateAutoNavigationCuePoints(plan)).toEqual([])
  expect(buildRouteGeoJson(plan).features[0]).toMatchObject({ geometry: { coordinates: leg.coordinates },
    properties: { draftOnly: true, risks: [risk], navigationWarning: expect.stringContaining('请绕行') } })
})

it('blocks a refused bicycle ferry for both navigation formats even after crossing review', () => {
  const leg = { ...SAMPLE_PLAN.legs[0], routingIssue: { code: 'blocked-ferry' as const } }
  for (const format of ['gpx', 'fit'] as const) {
    expect(() => exportRouteToFile({ ...SAMPLE_PLAN, legs: [leg] }, format, '')).toThrow('轮渡未允许')
  }
})

it('blocks a prohibited crossing when the engine only has a diagnostic issue and no risk geometry', () => {
  const leg = { ...SAMPLE_PLAN.legs[0], routingIssue: { code: 'blocked-crossing' as const } }
  expect(navigationExportIssue([leg])).toContain('禁骑')
  expect(() => exportRouteToFile({ ...SAMPLE_PLAN, legs: [leg] }, 'gpx', '')).toThrow('禁骑')
})

it.each(['local-brouter', 'online-brouter'] as const)('exports %s crossings with missing tags and keeps the audit metadata', (source) => {
  const leg = SAMPLE_PLAN.legs[0]
  const risk: RouteRiskSegment = { kind: 'bridge', label: '测试跨水桥梁', access: 'unverified', requiresExportReview: true,
    coordinates: leg.coordinates.slice(0, 2), distanceM: 855 }
  const plan: RoutePlan = { ...SAMPLE_PLAN, legs: [{ ...leg, risks: [risk], parts: [
    { startIndex: 0, endIndex: 2, source }
  ] }] }
  expect(navigationExportIssue(plan.legs)).toBeUndefined()
  expect(buildRouteGeoJson(plan).features[0].properties).toMatchObject({ draftOnly: undefined, risks: [risk] })
  expect(buildRouteFitBytes(plan)).toBeInstanceOf(Uint8Array)
  expect(buildRouteGpxXml(plan)).toContain('trkpt')
  const prohibited: RoutePlan = { ...plan, legs: [{ ...plan.legs[0], risks: [{ ...risk, access: 'prohibited' }] }] }
  expect(() => buildRouteGpxXml(prohibited)).toThrow('禁骑')
})

it('exports a mixed online and local BRouter leg without an extra confirmation', () => {
  const leg = SAMPLE_PLAN.legs[0]
  const plan: RoutePlan = { ...SAMPLE_PLAN, legs: [{ ...leg, parts: [
    { startIndex: 0, endIndex: 1, source: 'local-brouter' }, { startIndex: 1, endIndex: 2, source: 'online-brouter' }
  ] }] }
  expect(buildRouteFitBytes(plan)).toBeInstanceOf(Uint8Array)
  expect(buildRouteGpxXml(plan)).toContain('trkpt')
  expect(buildRouteGeoJson(plan).features[0].properties?.draftOnly).toBeUndefined()
})

it('saves the waypoints of an over-limit draft with no invented road geometry', () => {
  const plan = { ...SAMPLE_PLAN, legs: [{ ...SAMPLE_PLAN.legs[0], coordinates: [], limitExceededM: 270_000 }] }
  expect(() => buildRouteGpxXml(plan)).toThrow('250 km')
  expect(buildRouteGeoJson(plan).features[0]).toMatchObject({ geometry: null,
    properties: { distanceM: 0, limitExceededM: 270_000, waypoints: [[116.39, 39.908], [116.41, 39.908]] } })
})

it('refuses to invent a cycling connection at independently snapped via points', () => {
  const first = SAMPLE_PLAN.legs[0]
  const second = { ...first, fromIndex: 1, toIndex: 2 }
  const plan: RoutePlan = { ...SAMPLE_PLAN, legs: [first, second] }
  expect(navigationExportIssue(plan.legs)).toContain('第 2 个途经点')
  expect(() => buildRouteGpxXml(plan)).toThrow('两侧道路未接通')
  expect(generateAutoNavigationCuePoints(plan)).toEqual([])
  second.coordinates = [[116.41, 39.908005], [116.42, 39.908]]
  expect(navigationExportIssue(plan.legs)).toBeUndefined()
})

describe('Route Exporter (GPX & Garmin FIT Course Round-Trip)', () => {
  it('spreads the cue quota over the entire itinerary including the last turns', () => {
    const coordinates = Array.from({ length: 121 }, (_, i): [number, number, number] =>
      [Math.floor(i / 2) * .003, Math.ceil(i / 2) * .003, 100])
    const distanceM = computeGeodesicLengthMeters(coordinates)
    const cues = generateAutoNavigationCuePoints({ ...SAMPLE_PLAN, cuePoints: [], totalDistanceM: distanceM,
      legs: [{ ...SAMPLE_PLAN.legs[0], coordinates, distanceM }] })
    expect(cues).toHaveLength(80)
    expect(cues[0].distanceM).toBeLessThan(.05 * distanceM)
    expect(cues.at(-1)!.distanceM).toBeGreaterThan(.95 * distanceM)
    expect(cues.every((c, i) => !i || c.distanceM > cues[i - 1].distanceM)).toBe(true)
  })
  it('generates valid GPX 1.1 XML with trkpt and wpt', () => {
    const xml = buildRouteGpxXml(SAMPLE_PLAN)
    expect(xml).toContain('<gpx version="1.1"')
    expect(xml).toContain('<wpt lat="39.9080000" lon="116.4000000">')
    expect(xml).toContain('<trkpt lat="39.9080000" lon="116.3900000"><ele>45.0</ele></trkpt>')
  })

  it('encodes a valid Garmin Course .fit file that decodes cleanly via @garmin/fitsdk Decoder', () => {
    const bytes = buildRouteFitBytes(SAMPLE_PLAN)
    expect(bytes.byteLength).toBeGreaterThan(50)

    const stream = Stream.fromByteArray(Array.from(bytes))
    const decoder = new Decoder(stream)
    expect(decoder.isFIT()).toBe(true)
    const { messages, errors } = decoder.read()
    expect(errors.length).toBe(0)
    expect(messages.fileIdMesgs?.[0]?.type).toBe('course')
    expect(messages.courseMesgs?.[0]?.sport).toBe('cycling')
    expect(messages.recordMesgs?.length).toBe(3)
    expect(messages.coursePointMesgs?.length).toBe(2)
    expect(messages.coursePointMesgs?.[1]?.type).toBe('campsite')

    const firstLatDeg = Number(messages.recordMesgs?.[0]?.positionLat) * (180 / 2147483648)
    expect(firstLatDeg).toBeCloseTo(39.908, 4)

    // D36/D37: Multi-byte UTF-8 names must truncate cleanly within byte bounds & reject out-of-range coords
    const longZh = '环青海湖东岸最美骑行路线超长测试名称前缀后缀'
    expect(Buffer.byteLength(truncateUtf8Bytes(longZh, 31), 'utf8')).toBeLessThanOrEqual(31)
    expect(() =>
      buildRouteGpxXml({
        ...SAMPLE_PLAN,
        legs: [{ ...SAMPLE_PLAN.legs[0], coordinates: [[250, 39.9], [116.4, 39.9]] }]
      })
    ).toThrow(/超出/)
  })

  it('infers cue point categories by text, avoids duplicate badge labels, and computes snapped route distance', () => {
    expect(inferCueTypeFromText('汉庭酒店（集美店）')).toBe('lodging')
    expect(inferCueTypeFromText('便利店买水')).toBe('water')
    expect(inferCueTypeFromText('中午吃饭补给')).toBe('food')
    expect(inferCueTypeFromText('山顶垭口')).toBe('summit')
    expect(inferCueTypeFromText('前方路段')).toBeNull()

    // No duplicate label when remark is empty or identical to category label
    expect(formatCueDisplayText({ name: '', type: 'lodging' })).toBe('住宿')
    expect(formatCueDisplayText({ name: '住宿', type: 'lodging' })).toBe('住宿')
    expect(formatCueDisplayText({ name: '如家酒店', type: 'lodging' })).toBe('住宿 · 如家酒店')

    const snapped = computeDistanceAlongRouteMeters(SAMPLE_PLAN.legs, 116.4, 39.9082)
    expect(snapped.distanceM).toBeGreaterThan(700)
    expect(snapped.distanceM).toBeLessThan(1000)
  })

  it('auto-generates Turn-by-Turn (left/right) and ClimbPro (summit) points and deduplicates against manual cues', () => {
    // 1. L-shaped 90-degree right turn (Northbound -> Eastbound) + sustained 10% climb -> summit
    const turnAndClimbPlan: RoutePlan = {
      id: 'plan_nav',
      name: '导航自动生成测试',
      waypoints: [
        { id: 'w0', lon: 118.100, lat: 24.500 },
        { id: 'w1', lon: 118.105, lat: 24.502 }
      ],
      legs: [
        {
          id: 'l0',
          fromIndex: 0,
          toIndex: 1,
          mode: 'cycle-main',
          coordinates: [
            [118.1000, 24.5000, 10],
            [118.1000, 24.5020, 10], // ~222m north, sharp 90° right turn at vertex 1
            [118.1020, 24.5020, 15], // ~202m east
            [118.1035, 24.5020, 32], // ~152m, +17m (~11%)
            [118.1050, 24.5020, 62]  // ~152m, +30m (~19.7%, total +47m -> ClimbPro summit)
          ],
          distanceM: 728,
          ascentM: 52,
          descentM: 0
        }
      ],
      cuePoints: [],
      totalDistanceM: 728,
      totalAscentM: 52,
      totalDescentM: 0
    }

    const autoCues = generateAutoNavigationCuePoints(turnAndClimbPlan)
    expect(autoCues.some((c) => c.type === 'right')).toBe(true)
    expect(autoCues.some((c) => c.type === 'summit')).toBe(true)

    const gpx = buildRouteGpxXml(turnAndClimbPlan)
    expect(gpx).toContain('<type>right</type>')
    expect(gpx).toContain('<type>summit</type>')

    const fitBytes = buildRouteFitBytes(turnAndClimbPlan)
    const decoded = new Decoder(Stream.fromByteArray(Array.from(fitBytes))).read()
    expect(decoded.errors.length).toBe(0)
    const types = (decoded.messages.coursePointMesgs ?? []).map((m) => m.type)
    expect(types).toContain('right')
    expect(types).toContain('summit')

    // Manual cue within 100m of turn vertex (~222m) deduplicates auto right turn
    const withManualTurn: RoutePlan = {
      ...turnAndClimbPlan,
      cuePoints: [
        {
          id: 'manual_turn',
          name: '路口补给',
          type: 'water',
          lon: 118.1000,
          lat: 24.5020,
          distanceM: 222
        }
      ]
    }
    const deduped = generateAutoNavigationCuePoints(withManualTurn)
    expect(deduped.some((c) => c.type === 'right')).toBe(false)
    expect(deduped.some((c) => c.type === 'summit')).toBe(true)
  })
})
