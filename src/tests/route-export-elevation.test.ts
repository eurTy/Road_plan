import { Decoder, Stream } from '@garmin/fitsdk'
import { describe, expect, it } from 'vitest'
import { buildRouteFitBytes, buildRouteGeoJson, buildRouteGpxXml, generateAutoNavigationCuePoints } from '../main/io/route-exporter'
import { computeGeodesicLengthMeters } from '../shared/geo'
import { measureCompletedRoutes, normalizeRouteElevations } from '../shared/route-measurements'
import type { Coord, RouteLeg, RoutePlan } from '../shared/types'

function route(...lines: Coord[][]): RoutePlan {
  const legs = lines.map((coordinates, i): RouteLeg => ({
    id: String(i), fromIndex: i, toIndex: i + 1, mode: 'cycle-main', coordinates,
    distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
    ascentM: 999, descentM: 999,
    parts: [{ source: 'local-brouter', startIndex: 0, endIndex: coordinates.length - 1 }]
  }))
  const waypoints = [lines[0][0], ...lines.map(line => line.at(-1)!)].map(([lon, lat], i) => ({ id: String(i), lon, lat }))
  return { id: 'export', name: '跨段高程', legs, waypoints, cuePoints: [],
    totalDistanceM: legs.reduce((m, leg) => m + leg.distanceM, 0), totalAscentM: 999, totalDescentM: 999 }
}

function readExports(plan: RoutePlan) {
  const before = structuredClone(plan)
  const expected = normalizeRouteElevations(plan.legs)
  const measured = measureCompletedRoutes(expected)
  const xml = buildRouteGpxXml(plan)
  const gpx = [...xml.matchAll(/<trkpt [^>]*>(?:<ele>([^<]*)<\/ele>)?<\/trkpt>/g)]
    .map(([, ele]) => ele === undefined ? undefined : Number(ele))
  const { messages, errors } = new Decoder(Stream.fromByteArray(Array.from(buildRouteFitBytes(plan)))).read()
  expect(errors).toEqual([])
  const fit = messages.recordMesgs!.map(m => m.enhancedAltitude ?? m.altitude)
  const lap = messages.lapMesgs![0]
  const geo = buildRouteGeoJson(plan).features.slice(0, plan.legs.length)
  for (const [i, feature] of geo.entries()) {
    expect(feature.geometry).toEqual({ type: 'LineString', coordinates: expected[i].coordinates })
    expect(feature.properties?.ascentM).toBe(measured.legs[i].ascentM)
    expect(feature.properties?.descentM).toBe(measured.legs[i].descentM)
  }
  expect(plan).toEqual(before)
  return { gpx, fit, lap, geo, measured }
}

describe('exported road elevations', () => {
  it('uses the corrected waypoint height on both sides of a spike split across legs', () => {
    const plan = route([[0, 0, 10], [0.00045, 0, 11], [0.0009, 0, 161]],
      [[0.0009, 0, 161], [0.00135, 0, 11], [0.0018, 0, 10]])
    plan.legs[0].risks = [{ kind: 'steep', label: '陡上坡 30%', coordinates: plan.legs[0].coordinates, distanceM: 100 }]
    const { gpx, fit, lap, geo } = readExports(plan)
    expect(gpx).toEqual([10, 11, 11, 11, 10])
    expect(fit).toEqual(gpx)
    expect(lap).toMatchObject({ totalAscent: 0, totalDescent: 0 })
    for (const feature of geo) expect(feature.properties).toMatchObject({ ascentM: 0, descentM: 0 })
    expect(geo[0].properties?.risks ?? []).toEqual([])
    expect(generateAutoNavigationCuePoints(plan).some(c => c.type === 'summit')).toBe(false)
  })

  it('preserves a missing height and counts only measured runs on either side', () => {
    const plan = route([[0, 0, 8], [0.001, 0, 11], [0.002, 0], [0.003, 0, 30], [0.004, 0, 26]])
    const { gpx, fit, lap, measured } = readExports(plan)
    expect(gpx).toEqual([8, 11, undefined, 30, 26])
    expect(fit).toEqual(gpx)
    expect(lap).toMatchObject({ totalAscent: 3, totalDescent: 4 })
    expect(measured.partialElevation).toBe(true)
  })

  it('omits no-data sentinels while retaining sea level and negative elevations', () => {
    const plan = route([[0, 0, -8], [0.001, 0, -4], [0.002, 0, -32768], [0.003, 0, 0], [0.004, 0, 2]])
    const { gpx, fit, lap, geo } = readExports(plan)
    expect(gpx).toEqual([-8, -4, undefined, 0, 2])
    expect(fit).toEqual(gpx)
    expect(geo[0].geometry).toMatchObject({ coordinates: [[0, 0, -8], [0.001, 0, -4], [0.002, 0], [0.003, 0, 0], [0.004, 0, 2]] })
    expect(lap).toMatchObject({ totalAscent: 6, totalDescent: 0 })
  })

  it('does not record unknown elevation as a flat course', () => {
    const plan = route([[0, 0], [0.001, 0], [0.002, 0]])
    plan.legs[0].parts![0].source = 'amap-cycling'
    plan.legs[0].auditIncomplete = true
    const { gpx, fit, lap } = readExports(plan)
    expect(gpx).toEqual([undefined, undefined, undefined])
    expect(fit).toEqual(gpx)
    expect(lap.totalAscent).toBeUndefined()
    expect(lap.totalDescent).toBeUndefined()
  })

  it('keeps trustworthy portal heights but never counts the unknown approach as a climb or a summit', () => {
    const plan = route([[0, 0, 100], [0.00091, 0, 103], [0.0011, 0, 145], [0.00291, 0, 149], [0.00381, 0, 146]])
    plan.legs[0].parts = [
      { startIndex: 0, endIndex: 1, source: 'local-brouter' },
      { startIndex: 1, endIndex: 2, source: 'local-brouter', gradeUnknown: true },
      { startIndex: 2, endIndex: 4, source: 'local-brouter' }
    ]
    const { gpx, fit, lap } = readExports(plan)
    expect(gpx).toEqual([100, 103, 145, 149, 146])
    expect(fit).toEqual(gpx)
    expect(lap).toMatchObject({ totalAscent: 7, totalDescent: 3 })
    expect(generateAutoNavigationCuePoints(plan).some(c => c.type === 'summit')).toBe(false)
  })

  it('uses the measured totals when a 2D leg meets a 3D leg at the same waypoint', () => {
    const plan = route([[0, 0], [0.001, 0]], [[0.001, 0, 42], [0.002, 0, 47], [0.003, 0, 46]])
    plan.legs[0].parts![0].source = 'amap-cycling'
    plan.legs[0].auditIncomplete = true
    const { gpx, fit, lap } = readExports(plan)
    expect(gpx).toEqual([undefined, 42, 47, 46])
    expect(fit).toEqual(gpx)
    expect(lap).toMatchObject({ totalAscent: 5, totalDescent: 0 })
    const reversed = route([...plan.legs[1].coordinates].reverse())
    expect(readExports(reversed).lap).toMatchObject({ totalAscent: 0, totalDescent: 5 })
  })

  it('respects verified merged boundaries over 250 km without weakening the navigation limit', () => {
    const plan = route([[5, 45, 103], [7, 45, 115], [9, 45, 108]])
    expect(plan.totalDistanceM).toBeGreaterThan(250_000)
    expect(() => buildRouteFitBytes(plan)).toThrow('250 km')
    expect(() => buildRouteGpxXml(plan)).toThrow('250 km')
    plan.legs[0].mergedBreaks = [1]
    plan.legs[0].viaCoords = [[7, 45]]
    const { gpx, fit, lap, measured } = readExports(plan)
    expect(gpx).toEqual([103, 115, 108])
    expect(fit).toEqual(gpx)
    expect(measured).toMatchObject({ ascentM: 12, descentM: 7 })
    expect(lap).toMatchObject({ totalAscent: measured.ascentM, totalDescent: measured.descentM })
  })
})
