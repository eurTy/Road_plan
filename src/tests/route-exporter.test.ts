import { Decoder, Stream } from '@garmin/fitsdk'
import { describe, expect, it } from 'vitest'
import {
  buildRouteFitBytes,
  buildRouteGpxXml,
  generateAutoNavigationCuePoints,
  truncateUtf8Bytes
} from '../main/io/route-exporter'
import { computeDistanceAlongRouteMeters } from '../shared/geo'
import { inferCueTypeFromText, formatCueDisplayText } from '../shared/opacity'
import type { RoutePlan } from '../shared/types'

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

describe('Route Exporter (GPX & Garmin FIT Course Round-Trip)', () => {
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
