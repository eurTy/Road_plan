import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRouterService, type SingleRouteResult } from '../src/main/routing/brouter-service'
import type { NationalRoadSource } from '../src/main/routing/national-roads'
import * as network from '../src/main/routing/net-fetch'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { computeGeodesicLengthMeters, destinationPointMeters, detectSteepGradeRisks } from '../src/shared/geo'
import { gcj02ToWgs84Coord, wgs84ToGcj02Coord } from '../src/shared/coords'
import type { ClimbPreference, Coord, PrivacyZone } from '../src/shared/types'

type Point = [number, number]

const profilesDir = resolve('resources/profiles')
const tempRoot = realpathSync(tmpdir())
const fixturePrefix = 'roadplan-audit-'
const tiers = [
  ['flat', 145, '0.8'],
  ['balanced', 65, '1.5'],
  ['climber', 18, '3.5']
] as const

let fixtureNumber = 0
let origin: Point
let engineUserData: string

function point(i: number): Point {
  return [origin[0] + i * 0.001, origin[1]]
}

function roadResult(points: Point[]): SingleRouteResult {
  const coordinates: Coord[] = [points[0]]
  for (let i = 1; i < points.length; i++) {
    const [fromLon, fromLat] = points[i - 1]
    const [toLon, toLat] = points[i]
    coordinates.push([(fromLon + toLon) / 2, (fromLat + toLat) / 2 + 0.0003, 60], points[i])
  }
  return {
    coordinates,
    distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
    ascentM: 0,
    descentM: 0,
    source: 'online-brouter'
  }
}

function bindStore(computeRoute: (points: Point[]) => Promise<SingleRouteResult>) {
  vi.stubGlobal('window', { roadplan: { computeRoute, cancelRoute: vi.fn() } })
  return useAppStore.getState()
}

function deferredRoute() {
  let settle: (value: SingleRouteResult) => void = () => {
    throw new Error('Route promise was not initialized')
  }
  const response = new Promise<SingleRouteResult>((resolve) => { settle = resolve })
  return { response, settle }
}

function geoJson(points: Point[], wayTags: string | string[] | null = 'highway=tertiary') {
  const rows = Array.isArray(wayTags) ? points.slice(1).map((point, i) => ({ point, tags: wayTags[i] }))
    : [{ point: points.at(-1)!, tags: wayTags }]
  const endMessage = wayTags
    ? [
        ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
        ...rows.map(({ point, tags }) => [Math.round(point[0] * 1e6), Math.round(point[1] * 1e6), 30, 350, 0, 0, 0, 0, 0, tags])
      ]
    : undefined
  return Response.json({
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { messages: endMessage },
      geometry: { type: 'LineString', coordinates: points }
    }]
  })
}

function recordOnline(
  respond: (request: URL, points: Point[]) => Promise<Response> | Response = (_, points) => geoJson(points),
  nationalRoads?: NationalRoadSource
) {
  const routes: URL[] = []
  const uploads: { profile: string; body: string }[] = []
  vi.spyOn(network, 'fetchWithProxy').mockImplementation(async (url, init) => {
    const request = new URL(url)
    if (request.pathname.includes('/profile/')) {
      const profile = request.pathname.split('/').at(-1)!
      uploads.push({ profile, body: String(init?.body ?? '') })
      return Response.json({ profileid: profile })
    }
    routes.push(request)
    const points = (request.searchParams.get('lonlats') ?? '').split('|').map((pair) =>
      pair.split(',').map(Number) as Point
    )
    return respond(request, points)
  })
  return { engine: new BRouterService(engineUserData, profilesDir, nationalRoads), routes, uploads }
}

function circle(zoneId: string, coordinates: Point[], radiusM = 300): PrivacyZone {
  return {
    zoneId, name: zoneId, shapeType: 'circle', coordinates, radiusM, enabled: true,
    exitGates: [], createdAt: '2026-01-01T00:00:00Z'
  }
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true)
  origin = [114 + (++fixtureNumber) / 100, 30]
  engineUserData = mkdtempSync(join(tempRoot, fixturePrefix))
})

afterEach(async () => {
  if (globalThis.window?.roadplan) {
    const store = useAppStore.getState()
    store.clearRoute()
    await store.setClimbPreference('balanced')
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  const fixtureDir = realpathSync(engineUserData)
  if (dirname(fixtureDir) !== tempRoot || !basename(fixtureDir).startsWith(fixturePrefix)) {
    throw new Error('Unexpected audit fixture directory: ' + fixtureDir)
  }
  rmSync(fixtureDir, { recursive: true })
})

describe('routing preference and fault matrix', () => {
  it('checks a long divided crossing with missing lane counts even when it is the original route, then adopts the verified bypass', async () => {
    const [a, entry, exit, b] = [0, 20, 40, 65].map(point)
    const traffic = ['highway=trunk oneway=yes', 'highway=trunk oneway=yes bridge=yes', 'highway=trunk oneway=yes']
    const detour = ([from, to]: Point[]): Point[] => [from, [from[0], origin[1] + 0.025], [to[0], origin[1] + 0.025], to]
    const { engine, routes } = recordOnline((request, points) => {
      if (request.hostname === 'restapi.amap.com') {
        const ends = ['origin', 'destination'].map((key) =>
          gcj02ToWgs84Coord(request.searchParams.get(key)!.split(',').map(Number) as Point)) as Point[]
        const path = detour(ends)
        return Response.json({ status: '1', count: '1', route: { paths: [{
          distance: Math.round(computeGeodesicLengthMeters(path)),
          steps: [{ polyline: path.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';') }]
        }] } })
      }
      if (request.searchParams.has('nogos')) return geoJson(detour(points))
      return points[0][0] === a[0] ? geoJson([a, entry, exit, b], traffic) : geoJson(points)
    })
    const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result.review?.amapCheck?.status).toBe('detour')
    expect(result.coordinates).toEqual(detour([a, b]))
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(detour([a, b]))))
    expect(result.review?.alternatives?.some((c) => c.path.coordinates.some((p) => p[0] === entry[0] && p[1] === entry[1]))).toBe(false)
    expect(result.source).toBe('online-brouter')
    const queries = routes.filter((r) => r.hostname === 'restapi.amap.com')
    expect(queries).toHaveLength(1)
    expect(queries[0].searchParams.get('origin')).not.toBe(wgs84ToGcj02Coord(a).slice(0, 2).map((v) => v.toFixed(6)).join(','))
  })

  it.each(['valid', 'wrong via', 'prohibited'] as const)('audits a %s detour against every original stop and the full graph', async (scenario) => {
    const [a, x, enter, exit, b] = [0, 6, 32, 45, 80].map(point)
    const via: Point = [x[0], x[1] - 0.006]
    const base = [a, via, enter, exit, b]
    const mustVisit: Point = scenario === 'wrong via' ? [via[0], via[1] + 0.00045] : via
    const from = point(22), to = point(58)
    const detour: Point[] = [a, mustVisit, from, [from[0], from[1] + 0.016], [to[0], to[1] + 0.016], to, b]
    const { engine, routes } = recordOnline((url, stops) => {
      if (url.hostname === 'restapi.amap.com') {
        const [from, to] = ['origin', 'destination'].map((key) =>
          gcj02ToWgs84Coord(url.searchParams.get(key)!.split(',').map(Number) as Point)) as Point[]
        const local: Point[] = [from, [from[0], from[1] + 0.016], [to[0], to[1] + 0.016], to]
        return Response.json({ status: '1', count: '1', route: { paths: [{
          distance: Math.round(computeGeodesicLengthMeters(local)),
          steps: [{ polyline: local.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';') }]
        }] } })
      }
      if (Math.abs(stops[0][0] - a[0]) > 0.00001) return geoJson(stops)
      if (stops.length === 3 && !url.searchParams.has('nogos')) {
        return geoJson(base, ['highway=primary', 'highway=trunk oneway=yes lanes=4', 'highway=trunk oneway=yes bridge=yes', 'highway=trunk oneway=yes'])
      }
      return geoJson(detour, detour.slice(1).map((_, i) => scenario === 'prohibited' && i === 3 ?
        'highway=primary bridge=yes bicycle=no' : 'highway=primary'))
    })
    const result = await engine.route([a, via, b], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result.review?.amapCheck?.status).toBe('detour')
    expect(routes.filter((r) => r.hostname === 'restapi.amap.com')).toHaveLength(1)
    const choices = result.review!.alternatives!
    if (scenario === 'valid') {
      expect(result.coordinates).toEqual(detour)
      expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(detour)))
      expect(result.source).toBe('online-brouter')
    } else {
      expect(result.source).toBe('direct')
      expect(result.risks?.some((r) => r.access === 'unverified')).toBe(true)
      expect(result.risks?.some((r) => r.access === 'prohibited')).toBe(false)
      expect(choices).toHaveLength(0)
    }
  })

  it.each(['cycle-main', 'cycle-frontage'] as const)('reviews a dubious bridge locally in %s and compares separate BRouter alternatives', async (mode) => {
    const [a, enter, exit, b] = [0, 6, 12, 28].map(point)
    const original = [a, enter, exit, b]
    const traffic = ['highway=primary', 'highway=primary bridge=yes bicycle:conditional=no @ (Mo-Fr 07:00-09:00)', 'highway=primary']
    const { engine, routes } = recordOnline((request, points) => {
      if (Math.abs(points[0][0] - a[0]) < 0.00001) return geoJson(original, traffic)
      const [from, to] = points
      const delta = request.searchParams.get('alternativeidx') === '1' ? 0.0012 : -0.0009
      return geoJson([from, [(from[0] + to[0]) / 2, from[1] + delta], to])
    })
    const result = await engine.route([a, b], mode)
    expect(result.source).toBe('direct')
    expect(result.review?.reason).toBe('structure')
    expect(result.review?.options.map(({ id }) => id)).toEqual(['unverified', 'alternate', 'other-mode'])
    const url = new URL(result.review!.amapUrl)
    expect(url.origin + url.pathname).toBe('https://www.amap.com/ssr/embed/dir')
    expect(url.searchParams.get('type')).toBe('ride')
    expect(url.searchParams.get('ride_type')).toBe('bike')
    const originalReview = result.review!.options[0].coordinates
    expect(originalReview[0][0]).toBeGreaterThan(a[0])
    expect(originalReview.at(-1)![0]).toBeLessThan(b[0])
    expect(routes.every((route) => route.hostname === 'brouter.de')).toBe(true)
  })

  it.each(['allowed ferry', 'unknown ferry', 'dry road', 'frontage detour only', 'separate cycleway on same deck', 'no crossing', 'provider outage on replacement'] as const)(
    'enforces both local reviews for the primary and every returned path: %s', async (scenario) => {
      const [a, west, east, b] = [0, 26, 47, 76].map(point)
      const shifted = (p: Point, n: number): Point => [p[0], p[1] + n]
      const first = [a, west, east, b]
      const second = [a, shifted(west, 0.018), shifted(east, 0.018), b]
      const final = [a, shifted(west, 0.037), shifted(east, 0.037), b]
      const traffic = ['highway=trunk oneway=yes lanes=3', 'highway=trunk bridge=yes lanes=3 oneway=yes', 'highway=trunk lanes=3 oneway=yes']
      const { engine, routes, uploads } = recordOnline((url, stops) => {
        if (url.hostname === 'restapi.amap.com') {
          const [left, right] = ['origin', 'destination'].map((key) =>
            gcj02ToWgs84Coord(url.searchParams.get(key)!.split(',').map(Number) as Point)) as Point[]
          if (scenario === 'provider outage on replacement' && left[1] > a[1] + 0.003) {
            return Response.json({ status: '0', infocode: '10003' })
          }
          const path = [left, shifted(left, 0.04), shifted(right, 0.04), right]
          return Response.json({ status: '1', count: '1', route: { paths: [{ distance: Math.round(computeGeodesicLengthMeters(path)),
            steps: [{ polyline: path.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';') }] }] } })
        }
        if (Math.abs(stops[0][0] - a[0]) > 0.00001) return geoJson(stops)
        const avoids = url.searchParams.get('nogos')?.split('|').length ?? 0
        if (!avoids) return geoJson(first, traffic)
        const frontage = uploads.find((u) => u.body.includes('assign uphillcost = 65'))?.profile
        if (avoids === 1 || scenario === 'no crossing' || scenario === 'provider outage on replacement' ||
            (scenario === 'frontage detour only' && url.searchParams.get('profile') !== frontage)) {
          return geoJson(second, traffic.map((t) => t.replace(' lanes=3', '')))
        }
        const ferry = scenario === 'allowed ferry' ? 'route=ferry bicycle=yes' : scenario === 'unknown ferry' ? 'route=ferry' : undefined
        return geoJson(scenario === 'separate cycleway on same deck' ? first : final,
          ['highway=tertiary', ferry ?? 'highway=cycleway bridge=yes', 'highway=tertiary'])
      })
      const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture' })
      expect(routes.filter((r) => r.hostname === 'restapi.amap.com')).toHaveLength(2)
      expect(result.review?.otherSections).toHaveLength(1)
      if (scenario === 'no crossing' || scenario === 'provider outage on replacement') {
        expect(result.source).toBe('direct')
        expect(result.risks?.some((r) => r.access === 'unverified')).toBe(true)
        expect(result.review?.alternatives).toHaveLength(0)
      } else {
        expect(result.coordinates).toEqual(scenario === 'separate cycleway on same deck' ? first : final)
        expect(result.source).toBe('online-brouter')
        const ferries = result.parts?.filter((p) => p.ferry)
        expect(ferries).toHaveLength(scenario.includes('ferry') ? 1 : 0)
        if (scenario === 'unknown ferry') expect(ferries?.[0].ferry?.bicycle).toBe('unknown')
        const paths = result.review?.alternatives?.map((c) => c.path.coordinates)
        expect(paths).not.toContainEqual(first)
        expect(paths).not.toContainEqual(second)
        if (scenario === 'frontage detour only') {
          const frontage = uploads.find((u) => u.body.includes('assign uphillcost = 65'))!.profile
          expect(routes.some((url) => url.searchParams.get('profile') === frontage &&
            url.searchParams.get('nogos')?.split('|').length === 2 &&
            url.searchParams.get('lonlats') === [a, b].map((p) => p.map((v) => v.toFixed(6)).join(',')).join('|'))).toBe(true)
        }
      }
    })

  it.each(['positive', 'unavailable', 'parallel uncertain'] as const)('preserves an original road without a conflicting crossing finding (%s)', async (amap) => {
    const [a, enter, exit, b] = [0, 20, 40, 60].map(point)
    const first = [a, enter, exit, b]
    const { engine } = recordOnline((url, stops) => {
      if (url.hostname === 'restapi.amap.com') {
        if (amap === 'unavailable') return Response.json({ status: '0', infocode: '10003' })
        const ends = ['origin', 'destination'].map((key) =>
          gcj02ToWgs84Coord(url.searchParams.get(key)!.split(',').map(Number) as Point)) as Point[]
        const offset = amap === 'parallel uncertain' ? 0.00017 : 0
        const local = [ends[0], [enter[0], enter[1] + offset] as Point, [exit[0], exit[1] + offset] as Point, ends[1]]
        return Response.json({status: '1', count: '1', route: { paths: [{ distance: Math.round(computeGeodesicLengthMeters(local)),
          steps: [{ polyline: local.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';') }] }] } })
      }
      if (stops[0][0] === a[0]) return geoJson(first, ['highway=trunk oneway=yes lanes=3', 'highway=trunk bridge=yes lanes=3 oneway=yes', 'highway=primary'])
      return geoJson(stops)
    })
    const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toEqual(first)
    const expected = amap === 'parallel uncertain' ? 'uncertain' : amap === 'positive' ? 'corroborated' : 'unavailable'
    expect(result.review?.amapCheck?.status).toBe(expected)
  })

  it.each(['connected alternative', 'no full connection', 'incomplete provider response'] as const)(
    'separates a bypassed viaduct entrance from the shared deck (%s)', async (scenario) => {
      const [a, decision, enter, join, exit, b] = [0, 14, 25, 46, 65, 90].map(point)
      const original = [a, enter, join, exit, b]
      const trunk = 'highway=trunk lanes=3 oneway=yes'
      const traffic = [trunk, trunk + ' bridge=yes', trunk + ' bridge=yes', trunk]
      const bypass = (left: Point, right: Point, offset: number): Point[] => [left, decision,
        [enter[0], enter[1] + offset], [join[0] - 0.006, join[1] + offset], join, exit, right]
      const { engine, routes, uploads } = recordOnline((url, stops) => {
        if (url.hostname === 'restapi.amap.com') {
          const [left, right] = ['origin', 'destination'].map((k) =>
            gcj02ToWgs84Coord(url.searchParams.get(k)!.split(',').map(Number) as Point)) as Point[]
          const paths = [0.012, 0.016].map((offset) => {
            const line = bypass(left, right, offset)
            return { distance: Math.round(computeGeodesicLengthMeters(line)),
              steps: [{ polyline: line.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';') }] }
          })
          return Response.json({ status: '1', count: scenario === 'incomplete provider response' ? '3' : '2', route: { paths } })
        }
        const frontage = uploads.find((u) => u.body.includes('assign uphillcost = 65'))?.profile
        const isOther = url.searchParams.get('profile') === frontage
        if (stops[0][0] === a[0]) {
          if ((!isOther && stops.length === 2) || scenario === 'no full connection') return geoJson(original, traffic)
          return geoJson(bypass(a, b, 0.012), 'highway=cycleway')
        }
        return isOther ? geoJson(bypass(stops[0], stops.at(-1)!, 0.012), 'highway=cycleway') :
          geoJson([stops[0], enter, join, exit, stops.at(-1)!], traffic)
      })
      const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture' })
      expect(routes.filter((u) => u.hostname === 'restapi.amap.com')).toHaveLength(1)
      expect(result.source).toBe('online-brouter')
      expect(result.review?.amapCheck?.status).toBe('uncertain')
      expect(result.review?.options.some((c) => c.id === 'other-mode' && c.amapMatched)).toBe(true)
      expect(result.coordinates).toEqual(scenario === 'connected alternative' ? bypass(a, b, 0.012) : original)
      expect(result.risks?.some((r) => r.access === 'prohibited')).toBe(false)
    })

  it('selects a confirmed ferry before spending provider requests on an uncompetitive inland diversion', async () => {
    const [a, enter, exit, b] = [0, 21, 38, 65].map(point)
    const base = [a, enter, exit, b]
    const traffic = ['highway=trunk lanes=3 oneway=yes', 'highway=trunk bridge=yes lanes=3 oneway=yes', 'highway=tertiary']
    const dockA: Point = [enter[0], enter[1] + 0.013], dockB: Point = [exit[0], exit[1] + 0.013]
    const { engine, routes } = recordOnline((url, stops) => {
      if (url.hostname === 'restapi.amap.com') {
        const [left, right] = ['origin', 'destination'].map((key) =>
          gcj02ToWgs84Coord(url.searchParams.get(key)!.split(',').map(Number) as Point)) as Point[]
        const edges = [[left, dockA], [dockA, dockB], [dockB, right]]
        return Response.json({ status: '1', count: '1', route: { paths: [{
          distance: Math.round(computeGeodesicLengthMeters([left, dockA, dockB, right])),
          steps: edges.map((edge, i) => ({ navi: { walk_type: i === 1 ? '30' : '0' },
            polyline: edge.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';') }))
        }] } })
      }
      if (stops.length === 2 && stops.every((p) => Math.abs(p[1] - dockA[1]) < 0.00001)) return geoJson(stops, 'route=ferry bicycle=yes')
      if (stops[0][0] === a[0] && stops.at(-1)![0] === b[0]) {
        if (!url.searchParams.has('nogos')) return geoJson(base, traffic)
        return geoJson([a, [enter[0], a[1] + 0.35], [exit[0], a[1] + 0.35], b], traffic)
      }
      return geoJson(stops)
    })
    const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result.source).toBe('amap-cycling')
    expect(result.parts?.filter((p) => p.ferry).map((p) => p.ferry?.bicycle)).toEqual(['allowed'])
    expect(result.distanceM).toBeLessThan(12000)
    expect(routes.filter((r) => r.hostname === 'restapi.amap.com')).toHaveLength(1)
    expect(result.review?.alternatives?.every((c) => c.path.distanceM < 20000)).toBe(true)
  })

  it.each([3, 50])('rechecks only the affected real stops once when a local sailing cannot connect (endpoint offset %im)', async (offsetM) => {
    const [a, enter, exit, b] = [0, 27, 46, 78].map(point)
    const base = [a, enter, exit, b]
    const traffic = ['highway=trunk lanes=3 oneway=yes', 'highway=trunk bridge=yes lanes=3 oneway=yes', 'highway=primary']
    const dockA: Point = [enter[0], enter[1] + 0.015], dockB: Point = [exit[0], exit[1] + 0.015]
    const { engine, routes } = recordOnline((url, stops) => {
      if (url.hostname === 'restapi.amap.com') {
        const [left, right] = ['origin', 'destination'].map((key) =>
          gcj02ToWgs84Coord(url.searchParams.get(key)!.split(',').map(Number) as Point)) as Point[]
        const isExactSpan = Math.abs(left[0] - a[0]) < 0.00001 && Math.abs(right[0] - b[0]) < 0.00001
        const providerStops = isExactSpan ? [left, right].map(([lon, lat]): Point => [lon, lat + offsetM / 111200]) : [left, right]
        const edges = [[providerStops[0], dockA], [dockA, dockB], [dockB, providerStops[1]]]
        return Response.json({ status: '1', count: '1', route: { paths: [{
          distance: Math.round(computeGeodesicLengthMeters([providerStops[0], dockA, dockB, providerStops[1]])),
          steps: edges.map((edge, i) => ({ navi: { walk_type: i === 1 ? '30' : '0' },
            polyline: edge.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';') }))
        }] } })
      }
      if (stops.length === 2 && stops.every((p) => Math.abs(p[1] - dockA[1]) < 0.00001)) return geoJson(stops, 'route=ferry bicycle=yes')
      // Both profiles would reach these local docks only by using the rejected bridge.
      return geoJson(base, traffic)
    })
    const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture' })
    const queries = routes.filter((url) => url.hostname === 'restapi.amap.com')
    expect(queries).toHaveLength(2)
    const exact = [a, b].map((p) => wgs84ToGcj02Coord(p).slice(0, 2).map((v) => v.toFixed(6)).join(','))
    expect(queries.filter((q) => q.searchParams.get('origin') === exact[0] && q.searchParams.get('destination') === exact[1])).toHaveLength(1)
    if (offsetM === 3) {
      expect(result.source).toBe('amap-cycling')
      expect(result.parts?.filter((p) => p.ferry).map((p) => p.ferry?.bicycle)).toEqual(['allowed'])
      expect([result.coordinates[0], result.coordinates.at(-1)]).toEqual([a, b])
      expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(result.coordinates)))
    } else {
      expect(result.source).toBe('direct')
      expect(result.needsManualVerify).toBe(true)
    }
  })

  it.each(['outside mainland coverage', 'with an approach in a privacy zone'])(
    'withholds the independent page for doubtful bridges %s', async (context) => {
      if (context === 'outside mainland coverage') origin = [126.978, 37.566]
      const [a, enter, exit, b] = [0, 6, 12, 28].map(point)
      const zones = context === 'with an approach in a privacy zone' ? [circle('approach', [point(4)], 90)] : []
      const { engine } = recordOnline(() => geoJson([a, enter, exit, b], [
        'highway=primary', 'highway=primary bridge=yes bicycle:conditional=no @ (Su)', 'highway=primary'
      ]))
      const result = await engine.route([a, b], 'cycle-main', undefined, undefined, zones)
      expect(result.risks?.some(({ access }) => access === 'unverified')).toBe(true)
      expect(result.review).toBeUndefined()
    }
  )

  it.each([0.035, 0.003])('screens a national-road detour with offset %f before offering a local review', async (offset) => {
    const [a, leave, rejoin, b] = [0, 5, 30, 35].map(point)
    const original = [a, leave, [leave[0], origin[1] + offset] as Point,
      [rejoin[0], origin[1] + offset] as Point, rejoin, b]
    const { engine, routes } = recordOnline((request, points) => {
      if (Math.abs(points[0][0] - a[0]) < 0.00001) return geoJson(original)
      const [from, to] = points
      if (request.searchParams.get('alternativeidx') === '1') return geoJson([from, to])
      return geoJson([from, [(from[0] + to[0]) / 2, origin[1] - 0.0015], to])
    }, {
      find: async () => ({ roads: [{ ref: 'G228', coordinates: [a, b] }], toleranceM: 16 })
    })
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.coordinates).toEqual(original)
    if (offset < 0.01) {
      expect(result.review).toBeUndefined()
      expect(routes.every((request) => request.searchParams.get('lonlats')?.startsWith(a[0].toFixed(6)))).toBe(true)
      return
    }
    expect(result.review?.reason).toBe('national-road-detour')
    expect(result.review?.options[1].roadRef).toBe('G228')
    expect(result.review?.options[1].distanceM).toBeLessThan(result.review!.options[0].distanceM)
    expect(result.review?.options[0].coordinates[0][0]).toBeGreaterThan(a[0])
  })

  it.each(tiers)(
    'sends frontage / %s to the matching uploaded profile',
    async (climbPreference: ClimbPreference, cost: number, cutoff: string) => {
      const { engine, routes, uploads } = recordOnline()
      const result = await engine.route([point(0), point(3)], 'cycle-frontage', { climbPreference })
      expect(result.source).toBe('online-brouter')
      expect(uploads).toHaveLength(1)
      expect(uploads[0].body).toMatch(new RegExp('assign uphillcost = ' + cost + '\\s'))
      expect(uploads[0].body).toContain('assign uphillcutoff = ' + cutoff)
      expect(routes[0].searchParams.get('profile')).toBe(uploads[0].profile)
    }
  )

  it('reuses the same distance profile for every climb preference in main-road mode', async () => {
    const { engine, routes, uploads } = recordOnline()
    for (const [climbPreference] of tiers) {
      const result = await engine.route([point(0), point(3)], 'cycle-main', { climbPreference })
      expect(result.source).toBe('online-brouter')
    }
    expect(uploads).toHaveLength(1)
    expect(uploads[0].body).toContain('assign uphillcost = 0')
    expect(routes.map((route) => route.searchParams.get('profile'))).toEqual(Array(3).fill(uploads[0].profile))
  })

  it('keeps one national road through the leg and ranks qualifying choices by geometry length', async () => {
    const a = point(0)
    const b = point(18)
    const via: Point = [point(9)[0], origin[1] + 0.005]
    const corridor = [a, via, b]
    const { engine, routes } = recordOnline((request, points) => {
      if (request.searchParams.get('alternativeidx') === '1') return geoJson([a, via, a, via, b])
      return geoJson(points.length === 3 ? corridor : [a, b])
    }, {
      find: async () => ({ roads: [{ ref: 'G228', coordinates: corridor }], toleranceM: 16 })
    })
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.parts?.[0].roadRef).toBe('G228')
    expect(result.coordinates).toEqual(corridor)
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(corridor)))
    expect(routes).toHaveLength(3)
  })

  it('retains direct distance ranking when endpoints lie on different national roads', async () => {
    const a = point(0)
    const via = point(9)
    const b = point(18)
    const { engine, routes } = recordOnline(undefined, {
      find: async () => ({
        roads: [{ ref: 'G228', coordinates: [a, via] }, { ref: 'G324', coordinates: [via, b] }],
        toleranceM: 16
      })
    })
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.parts?.[0].roadRef).toBeUndefined()
    expect(routes).toHaveLength(1)
  })

  it('sends the ordered waypoint chain at once and preserves both national refs across a connector', async () => {
    const points = [0, 6, 12, 20, 26, 32].map(point)
    const { engine, routes } = recordOnline(undefined, {
      find: async () => ({
        roads: [
          { ref: 'G324', coordinates: points.slice(0, 3) },
          { ref: 'G356', coordinates: points.slice(3) }
        ],
        toleranceM: 16
      })
    })
    const result = await engine.route(points, 'cycle-main')
    expect(routes).toHaveLength(1)
    expect(routes[0].searchParams.get('lonlats')).toBe(points.map((pair) => pair.map((v) => v.toFixed(6)).join(',')).join('|'))
    expect(result.parts?.map(({ startIndex, endIndex, roadRef }) => [startIndex, endIndex, roadRef])).toEqual([
      [0, 2, 'G324'], [2, 3, undefined], [3, 5, 'G356']
    ])
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(points)))
  })

  it('gains a confirmed national road span without dropping any original waypoint', async () => {
    const [a, b, c, d] = [0, 12, 20, 28].map(point)
    const guide: Point = [point(6)[0], origin[1] + 0.005]
    const points = [a, b, c, d]
    const { engine, routes } = recordOnline((request, requested) =>
      geoJson(requested.length > points.length || request.searchParams.get('alternativeidx') === '1'
        ? [a, guide, b, c, d]
        : points), {
      find: async () => ({
        roads: [{ ref: 'G107', coordinates: [a, guide, b, c, d] }],
        toleranceM: 16
      })
    })
    const result = await engine.route(points, 'cycle-main')
    expect(routes).toHaveLength(3)
    expect(result.coordinates).toEqual([a, guide, b, c, d])
    expect(result.parts?.map(({ roadRef }) => roadRef)).toEqual(['G107'])
  })

  it.each(['bridge', 'tunnel'])('keeps the same national ref across an unnamed %s', async (structure) => {
    const points = [0, 5, 10, 15].map(point)
    const { engine, routes } = recordOnline(async () => {
      const response = await geoJson(points).json()
      response.features[0].properties.messages = [
        ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
        ...points.slice(1).map(([lon, lat], i) => [
          Math.round(lon * 1e6), Math.round(lat * 1e6), 30, 480, 1000, 0, 0, 0, 0,
          i === 1 ? `highway=primary ${structure}=yes bicycle=designated` : 'highway=primary'
        ])
      ]
      return Response.json(response)
    }, {
      find: async () => ({
        roads: [
          { ref: 'G324', coordinates: points.slice(0, 2) },
          { ref: 'G324', coordinates: points.slice(2) }
        ],
        toleranceM: 16
      })
    })
    const result = await engine.route([points[0], points[3]], 'cycle-main')
    expect(routes).toHaveLength(1)
    expect(result.parts?.[0].roadRef).toBe('G324')
    expect(result.coordinates).toEqual(points)
    expect(result).not.toHaveProperty('auditRows')
  })

  it('places the national-road guide on the carriageway facing the route direction', async () => {
    const a = point(0)
    const b = point(30)
    const eastbound: Point[] = [a, [point(5)[0], a[1] + 0.005], [point(25)[0], a[1] + 0.005], b]
    const westbound: Point[] = [b, [point(25)[0], a[1] + 0.0048], [point(5)[0], a[1] + 0.0048], a]
    const { engine, routes } = recordOnline((_, points) => geoJson(points.length > 2 ? eastbound : [a, b]), {
      find: async () => ({
        roads: [
          { ref: 'G107', coordinates: westbound, oneway: 1 },
          { ref: 'G107', coordinates: eastbound, oneway: 1 }
        ],
        toleranceM: 16
      })
    })
    const result = await engine.route([a, b], 'cycle-main')
    const guided = routes.find((route) => route.searchParams.get('lonlats')?.split('|').length === 3)
    expect(guided?.searchParams.get('lonlats')?.split('|')[1]).toMatch(new RegExp(',' + (a[1] + 0.005).toFixed(6) + '$'))
    expect(result.coordinates).toEqual(eastbound)
  })

  it.each([false, true])('checks endpoint detour retries against the original ordered points (farther snap: %s)', async (fartherSnap) => {
    const [start, via, end] = [0, 15, 30].map(point)
    const offset = ([lon, lat]: Point, delta: number): Point => [lon, lat + delta]
    const rejoinStart = offset(start, 0.0001)
    const rejoinEnd = offset(end, 0.0001)
    const original = [
      offset(start, 0.00033), offset(point(-12), 0.002),
      rejoinStart, via, rejoinEnd, offset(point(42), 0.002), offset(end, 0.00033)
    ]
    const retried = [rejoinStart, via, fartherSnap ? offset(end, 0.0008) : rejoinEnd]
    const isEndpointRetry = (points: Point[]) => {
      const expected = [rejoinStart, via, rejoinEnd]
      return points.length === expected.length && points.every(([lon, lat], i) =>
        Math.abs(lon - expected[i][0]) < 0.000003 && Math.abs(lat - expected[i][1]) < 0.000003
      )
    }
    const { engine, routes } = recordOnline((_, points) =>
      geoJson(isEndpointRetry(points) ? retried : original), {
      find: async () => ({
        roads: [{ ref: 'G228', coordinates: [start, via, end] }],
        toleranceM: 16
      })
    })
    const result = await engine.route([start, via, end], 'cycle-main')
    expect(routes.some((route) => isEndpointRetry(
      route.searchParams.get('lonlats')!.split('|').map((pair) => pair.split(',').map(Number) as Point)
    ))).toBe(true)
    expect(result.coordinates).toEqual(fartherSnap ? original : retried)
    if (!fartherSnap) expect(result.parts?.[0].roadRef).toBe('G228')
  })

  it('avoids national road map requests when private zones are enabled', async () => {
    const find = vi.fn()
    const { engine, routes } = recordOnline(undefined, { find })
    await engine.route([point(0), point(16)], 'cycle-main', undefined, undefined, [circle('private', [point(32)])])
    expect(find).not.toHaveBeenCalled()
    expect(routes).toHaveLength(1)
  })

  it('keeps main-road failures as drafts and surfaces the native downgrade for frontage', async () => {
    const requests: URL[] = []
    vi.spyOn(network, 'fetchWithProxy').mockImplementation(async (url) => {
      const request = new URL(url)
      if (request.pathname.includes('/profile/')) return new Response('invalid profile', { status: 400 })
      requests.push(request)
      return geoJson([point(0), point(4)])
    })
    const engine = new BRouterService(engineUserData, profilesDir)
    const main = await engine.route([point(0), point(4)], 'cycle-main', { climbPreference: 'flat' })
    expect(main.source).toBe('direct')
    expect(main.warning).toContain('主路距离策略暂不可用')
    expect(requests).toHaveLength(0)
    const frontage = await engine.route([point(0), point(4)], 'cycle-frontage', { climbPreference: 'flat' })
    expect(requests[0].searchParams.get('profile')).toBe('trekking')
    expect(frontage.warning).toContain('服务器内置规则')
  })

  it.each([
    ['cycle-main', 79000, 'direct'],
    ['cycle-main', 81000, 'direct'],
    ['cycle-frontage', 101000, 'trekking'],
    ['cycle-frontage', 189000, 'trekking']
  ] as const)('handles a disconnected custom route for %s over %i m', async (mode, spanM, expected) => {
    const { engine, routes } = recordOnline((request, points) =>
      request.searchParams.get('profile')?.startsWith('custom_')
        ? new Response('no route', { status: 422 })
        : geoJson(points)
    )
    const end = destinationPointMeters(origin[0], origin[1], Math.PI / 2, spanM)
    const result = await engine.route([origin, end], mode)
    expect(result.warning).toBeTruthy()
    if (expected === 'direct') {
      expect(routes).toHaveLength(1)
      expect(result.source).toBe('direct')
    } else {
      expect(routes).toHaveLength(2)
      expect(routes[1].searchParams.get('profile')).toBe(expected)
      expect(result.source).toBe('online-brouter')
    }
  })

  it('keeps a partly disconnected corridor out of successful cached route state', async () => {
    const { engine, routes } = recordOnline((_, points) =>
      points.length > 3 || points[0][0] >= Number(point(4)[0].toFixed(6))
        ? new Response('no route', { status: 422 })
        : geoJson(points)
    )
    const viaPoints = [0, 2, 4, 8].map(point)
    const store = bindStore(() => engine.route(viaPoints, 'cycle-main'))
    await store.addWaypoint(...viaPoints[0])
    await store.addWaypoint(...viaPoints[3])
    expect(routes).toHaveLength(3)
    const leg = useAppStore.getState().legs[0]
    expect(leg.warning).toMatch(/局部退回直连/)
    store.clearRoute()
    await store.addWaypoint(...viaPoints[0])
    await store.addWaypoint(...viaPoints[3])
    expect.soft(leg.isDirectFallback, leg.warning).toBe(true)
    expect(routes, 'retry should be evaluated rather than reuse the partly disconnected result').toHaveLength(6)
  })

  it('keeps an untagged ordinary bridge routable across multiple routing chunks', async () => {
    const { engine, routes } = recordOnline((_, points) =>
      points.length > 3 ? new Response('no route', { status: 422 }) : geoJson(points, 'bridge=yes highway=primary'))
    const result = await engine.route([point(0), point(2), point(4), point(8)], 'cycle-main')
    expect(routes.slice(0, 3).map((route) => route.searchParams.get('lonlats')?.split('|').length)).toEqual([4, 3, 2])
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toHaveLength(4)
    expect(result.risks).toEqual([])
  })

  it.each(['cycle-main', 'cycle-frontage'] as const)('reroutes around an explicitly closed carriageway in %s', async (mode) => {
    const [a, b] = [point(0), point(20)]
    const detour: Point[] = [a, [point(11)[0], origin[1] + 0.005], b]
    const { engine, routes } = recordOnline((request, points) =>
      request.searchParams.get('nogos') ? geoJson(detour) : geoJson(points, 'bridge=yes highway=trunk bicycle=no'))
    const result = await engine.route([a, b], mode)
    expect(routes.some((route) => route.searchParams.has('nogos'))).toBe(true)
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toEqual(detour)
    expect(result.warning).toContain('已绕开禁骑路段')
  })

  it('audits the frontage detour independently when no confirmed main-road route can be found', async () => {
    const [a, b] = [point(0), point(20)]
    const detour: Point[] = [a, [point(11)[0], origin[1] + 0.005], b]
    const { engine, uploads } = recordOnline((request, points) => {
      const profile = uploads.find(({ profile }) => profile === request.searchParams.get('profile'))
      const frontage = profile?.body.includes('assign uphillcost = 65')
      return frontage && request.searchParams.has('nogos') ? geoJson(detour) : geoJson(points, 'bridge=yes highway=trunk bicycle=no')
    })
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toEqual(detour)
    expect(result.warning).toContain('辅路方案')
  })

  it('retains both restrictions when the first detour reaches another prohibited bridge', async () => {
    const [a, b] = [point(0), point(20)]
    const second: Point[] = [a, [point(10)[0], origin[1] + 0.005], b]
    const legal: Point[] = [a, [point(10)[0], origin[1] - 0.005], b]
    const { engine, routes } = recordOnline((request, points) => {
      const avoided = request.searchParams.get('nogos')?.split('|').length ?? 0
      const alternative = request.searchParams.get('alternativeidx') === '1'
      if (avoided >= 2) return geoJson(legal)
      return geoJson(avoided || alternative ? second : points, 'highway=trunk bridge=yes bicycle=no')
    })
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toEqual(legal)
    expect(routes.some((route) => (route.searchParams.get('nogos')?.split('|').length ?? 0) >= 2)).toBe(true)
  })

  it.each([
    ['highway=trunk bridge=yes bicycle=designated', 'online-brouter'],
    ['highway=primary tunnel=yes cycleway:right=track', 'online-brouter'],
    ['highway=cycleway bridge=yes bicycle=no', 'direct'],
    ['highway=trunk tunnel=yes motorroad=yes bicycle=yes', 'direct'],
    ['highway=primary tunnel=yes cycleway=lane', 'online-brouter'],
    [null, 'direct']
  ] as const)('authorizes only supported access for %s', async (tags, source) => {
    const { engine } = recordOnline((_, points) => geoJson(points, tags))
    const result = await engine.route([point(0), point(10)], 'cycle-main')
    expect(result.source).toBe(source)
    if (source === 'direct') expect(result.warning).toContain('草稿')
  })

  it('rejects the officially closed Xiang’an bridge even if the provider marks it bicycle=yes', async () => {
    const points: Point[] = [[118.175426, 24.563537], [118.187, 24.5701], [118.203814, 24.575812]]
    const { engine, routes } = recordOnline(() => geoJson(points, 'highway=trunk bridge=yes bicycle=yes'))
    const result = await engine.route([points[0], points[2]], 'cycle-main')
    expect(result.source).toBe('direct')
    expect(result.warning).toContain('翔安大桥机动车主线禁止骑行')
    expect(routes.every((route) => route.searchParams.get('nogos')?.includes('118.196862,24.571431'))).toBe(true)
  })

  it.each(['cycle-main', 'cycle-frontage'] as const)('keeps the ground-level Aoyuan road open under Xiamen Bridge in %s', async (mode) => {
    const points: Point[] = [[118.089154, 24.566902], [118.089009, 24.567026], [118.088782, 24.567188],
      [118.088446, 24.56754], [118.088199, 24.567824], [118.087536, 24.568739]]
    const { engine } = recordOnline(() => geoJson(points, 'highway=tertiary oneway=yes'))
    const result = await engine.route([points[0], points.at(-1)!], mode)
    expect(result.source).toBe('online-brouter')
    expect(result.risks).toEqual([])
  })

  it('keeps an almost exact closure match with conflicting road-class data as a draft', async () => {
    const points: Point[] = [[118.104829, 24.553003], [118.090086, 24.56607]]
    const { engine } = recordOnline(() => geoJson(points, 'highway=secondary bridge=yes bicycle=yes'))
    const result = await engine.route(points, 'cycle-main')
    expect(result.source).toBe('direct')
    expect(result.warning).toContain('厦门大桥附近的行驶车道待核实')
  })

  it('identifies a route that needs a ferry after a bridge or tunnel is excluded', async () => {
    const [a, b] = [point(0), point(20)]
    const detour: Point[] = [a, [point(11)[0], origin[1] + 0.005], b]
    const { engine } = recordOnline((request, points) => request.searchParams.has('nogos')
      ? geoJson(detour, 'route=ferry bicycle=yes')
      : geoJson(points, 'highway=trunk tunnel=yes bicycle=no'))
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.source).toBe('online-brouter')
    expect(result.warning).toContain('路线含轮渡')
    expect(result.warning).toContain('已绕开禁骑路段')
  })

  it('keeps exit replacements outside each overlapping privacy zone', async () => {
    const { engine, routes } = recordOnline()
    const protectedGate = point(4)
    const outer = { ...circle('zone-a', [point(0)]), exitGates: [protectedGate] }
    const overlap = circle('zone-b', [protectedGate], 180)
    const result = await engine.route([point(0), point(10)], 'cycle-main', undefined, undefined, [outer, overlap])
    expect(routes).toHaveLength(1)
    expect(routes[0].searchParams.get('lonlats')).not.toContain(
      protectedGate[0].toFixed(6) + ',' + protectedGate[1].toFixed(6)
    )
    const firstSent = routes[0].searchParams.get('lonlats')!.split('|')[0].split(',').map(Number) as Point
    expect(computeGeodesicLengthMeters([firstSent, point(0)])).toBeGreaterThan(outer.radiusM)
    expect(computeGeodesicLengthMeters([firstSent, protectedGate])).toBeGreaterThan(overlap.radiusM)
    expect(result.parts?.[0].source).toBe('direct')
  })

  it('does not send the exact center of an avoid point inside a privacy zone', async () => {
    const { engine, routes } = recordOnline()
    const [lon, lat] = point(0)
    await engine.route(
      [point(0), point(10)], 'cycle-main', { nogos: [{ id: 'private-avoid', lon, lat, radiusM: 120 }] },
      undefined, [circle('private-start', [point(0)])]
    )
    expect(routes[0].searchParams.get('nogos') ?? '').not.toContain(lon.toFixed(6) + ',' + lat.toFixed(6))
  })

  it('preserves an interior private via locally without sending its exact coordinates', async () => {
    const { engine, routes } = recordOnline()
    const points = [point(0), point(5), point(10)]
    const result = await engine.route(points, 'cycle-main', undefined, undefined, [circle('via', [points[1]], 100)])
    expect(routes).toHaveLength(2)
    const via = points[1].map((value) => value.toFixed(6)).join(',')
    expect(routes.every((route) => !route.searchParams.get('lonlats')?.includes(via))).toBe(true)
    expect(result.coordinates).toContainEqual(points[1])
    expect(result.parts?.filter((part) => part.source === 'direct')).toHaveLength(2)
  })

  it('keeps route coordinates local while privacy settings are unavailable', async () => {
    const { engine, routes } = recordOnline()
    const result = await engine.route([point(0), point(10)], 'cycle-main', undefined, undefined, null)
    expect(routes).toHaveLength(0)
    expect(result.source).toBe('direct')
    expect(result.warning).toContain('无法读取隐私区配置')
  })

  it.each([
    { label: 'ends early', requested: [0, 10], returned: [0, 1] },
    { label: 'bypasses a via', requested: [0, 12, 4], returned: [0, 4] }
  ])('rejects a nominally successful route that $label', async ({ requested, returned }) => {
    const { engine } = recordOnline(() => geoJson(returned.map(point)))
    const result = await engine.route(requested.map(point), 'cycle-main')
    expect(result.source).toBe('direct')
    expect(result.warning).toContain('未覆盖全部途经点')
  })

  it('rejects a route that passes the interior points only in reverse order', async () => {
    const { engine, routes } = recordOnline((_, points) =>
      points.length === 4 ? geoJson([0, 6, 14, 22].map(point)) : new Response('no route', { status: 422 }))
    const result = await engine.route([0, 14, 6, 22].map(point), 'cycle-main')
    expect(routes).toHaveLength(3)
    expect(result.source).toBe('direct')
  })

  it('reports a displaced waypoint and finds the exact visit after an earlier pass nearby', async () => {
    const [a, b, c, d, e] = [0, 5, 15, 22, 30].map(point)
    const offset: Point = [b[0], b[1] - 0.00112]
    const route = [a, b, [c[0], c[1] + 0.0012] as Point, d, c, e]
    const { engine } = recordOnline(() => geoJson(route))
    const result = await engine.route([a, offset, c, e], 'cycle-main')
    expect(result.source).toBe('online-brouter')
    expect(result.warning).toBe('第 2 个路线点吸附到约 124 米外的可骑道路')
  })

  it('respects the online request limit when two formal requests overlap a two-leg preview', async () => {
    let active = 0
    let maxActive = 0
    let signalFormalStarted = () => {}
    const bothFormalStarted = new Promise<void>((resolve) => { signalFormalStarted = resolve })
    let release = () => {}
    const unblock = new Promise<void>((resolve) => { release = resolve })
    const { engine, routes } = recordOnline(async (_, points) => {
      active++
      maxActive = Math.max(maxActive, active)
      if (routes.length === 2) signalFormalStarted()
      await unblock
      active--
      return geoJson(points)
    })
    const requests = [
      engine.route([point(0), point(3)], 'cycle-main', 'formal-a'),
      engine.route([point(3), point(6)], 'cycle-main', 'formal-b')
    ]
    await bothFormalStarted
    const preview = engine.previewLegs([
      { waypoints: [point(0), point(4)], mode: 'cycle-main' },
      { waypoints: [point(4), point(8)], mode: 'cycle-main' }
    ])
    try {
      await new Promise((resolve) => setTimeout(resolve, 15))
    } finally {
      release()
      await Promise.all([...requests, preview])
    }
    expect(maxActive).toBeLessThanOrEqual(2)
  })
})

describe('planner state under rapid edits', () => {
  it.each([17, 41, 83])('keeps ordered legs through 50 rapid adds and 45 overlapping drags, seed %i', async (seed) => {
    let request = 0
    const store = bindStore(async (points) => {
      const delay = (++request * seed) % 29
      await new Promise((resolve) => setTimeout(resolve, delay))
      return roadResult(points)
    })
    const adding = Array.from({ length: 50 }, (_, i) => store.addWaypoint(...point(i), 'W' + i))
    await Promise.all(adding)
    const dragging = Array.from({ length: 45 }, (_, i) =>
      store.moveWaypoint(20, point(20)[0], origin[1] + (i + 1) * 0.00002)
    )
    await Promise.all([...dragging, store.setClimbPreference('climber')])
    const final = useAppStore.getState()
    expect(final.legs).toHaveLength(49)
    expect(final.waypoints).toHaveLength(50)
    expect(final.isRouting).toBe(false)
    expect(final.legs.some((leg) => leg.isPending)).toBe(false)
    expect(final.waypoints[20].lat).toBeCloseTo(origin[1] + 45 * 0.00002, 8)
    final.legs.forEach((leg, index) => {
      const end = final.waypoints[index + 1]
      expect(leg.fromWaypointId).toBe(final.waypoints[index].id)
      expect(leg.toWaypointId).toBe(end.id)
      expect(leg.coordinates.at(-1)?.slice(0, 2)).toEqual([end.lon, end.lat])
    })
  })

  it('resolves a restored pending leg when undo and redo happen before the first response', async () => {
    const pending = deferredRoute()
    const store = bindStore(() => pending.response)
    await store.addWaypoint(...point(0))
    const calculation = store.addWaypoint(...point(5))
    expect(useAppStore.getState().legs[0].isPending).toBe(true)
    store.undoPlanner()
    store.redoPlanner()
    pending.settle(roadResult([point(0), point(5)]))
    await calculation
    const final = useAppStore.getState()
    expect({ isPending: Boolean(final.legs[0].isPending), isRouting: final.isRouting }).toEqual({
      isPending: false, isRouting: false
    })
  })

  it('does not finalize two still-pending legs as a completed merged line', async () => {
    const pending = deferredRoute()
    const store = bindStore(() => pending.response)
    await store.addWaypoint(...point(0))
    const first = store.addWaypoint(...point(4))
    const second = store.addWaypoint(...point(8))
    expect(useAppStore.getState().legs.every((leg) => leg.isPending)).toBe(true)
    store.mergeLegs(0, 1)
    const merged = useAppStore.getState().legs[0]
    pending.settle(roadResult([point(0), point(4)]))
    await Promise.all([first, second])
    expect(
      !merged || merged.isPending || merged.isDirectFallback,
      'merged result showed a finalized line with ' + merged?.coordinates.length + ' vertices before either route resolved'
    ).toBeTruthy()
  })

  it('preserves the modes of adjacent cycling and ferry legs', async () => {
    const store = bindStore(async (points) => roadResult(points))
    store.setDefaultRoutingMode('cycle-main')
    await store.addWaypoint(...point(0))
    await store.addWaypoint(...point(4))
    store.setDefaultRoutingMode('ferry')
    await store.addWaypoint(...point(9))
    expect(useAppStore.getState().legs.map((leg) => leg.mode)).toEqual(['cycle-main', 'ferry'])
    store.mergeLegs(0, 1)
    expect(useAppStore.getState().getRoutePlan().legs.some((leg) => leg.mode === 'ferry')).toBe(true)
  })

  it('retains bridge coverage after inserting a waypoint on the previously audited line', async () => {
    const points = [point(0), point(4), point(8)]
    const store = bindStore(async () => ({
      ...roadResult(points),
      coordinates: points,
      risks: [{ kind: 'bridge', label: 'bridge fixture', distanceM: 770, coordinates: points }],
      needsManualVerify: true
    }))
    await store.addWaypoint(...points[0])
    await store.addWaypoint(...points[2])
    expect(useAppStore.getState().legs[0].risks).toHaveLength(1)
    await store.insertWaypointAtLeg(0, ...points[1])
    const edited = useAppStore.getState()
    expect(edited.legs).toHaveLength(2)
    expect(edited.legs.some((leg) => leg.risks?.some((risk) => risk.kind === 'bridge'))).toBe(true)
  })
})

describe('terrain boundary conditions', () => {
  it('reports the same sustained 225 m grade at both sparse and dense sampling', () => {
    const makeSlope = (meters: number[]): Coord[] => meters.map((dist) => [
      ...destinationPointMeters(origin[0], origin[1], 0, dist), 100 + dist * 0.09
    ])
    const dense = detectSteepGradeRisks(makeSlope([0, 30, 60, 90, 120, 150, 180, 210, 225]))
    const sparse = detectSteepGradeRisks(makeSlope([0, 50, 170, 225]))
    expect(dense[0].distanceM).toBe(225)
    expect(sparse).toHaveLength(dense.length)
  })
})
