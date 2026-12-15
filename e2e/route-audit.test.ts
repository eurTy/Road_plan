import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRouterService, normalizeBRouterBackupUrl, type SingleRouteResult } from '../src/main/routing/brouter-service'
import { onlineDeadlines } from '../src/main/routing/online-brouter'
import { longNationalRoadGuides, type NationalRoadSource } from '../src/main/routing/national-roads'
import { structureClosures } from '../src/main/routing/structure-restrictions'
import * as network from '../src/main/routing/net-fetch'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { computeGeodesicLengthMeters, destinationPointMeters, detectSteepGradeRisks, ROUTE_LEG_LIMIT_MESSAGE } from '../src/shared/geo'
import { gcj02ToWgs84Coord, wgs84ToGcj02Coord } from '../src/shared/coords'
import { AMAP_BICYCLING_PROFILE } from '../src/shared/route-choices'
import type { Coord, PrivacyZone } from '../src/shared/types'

vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }))

type Point = [number, number]

const profilesDir = resolve('resources/profiles')
const tempRoot = realpathSync(tmpdir())
const fixturePrefix = 'roadplan-audit-'
function profileId(name: string): string {
  const script = readFileSync(join(profilesDir, `${name}.brf`), 'utf8')
  return `custom_${createHash('sha256').update(script).digest('hex')}`
}

const distanceProfile = profileId('cycling-distance')
const mainProfile = profileId('cycling-main-road')
const frontageProfile = profileId('cycling-frontage-first')

let fixtureNumber = 0
let origin: Point
let engineUserData: string

function point(i: number): Point {
  return [Number((origin[0] + i * 0.001).toFixed(6)), origin[1]]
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

function bicyclePath(points: Point[], instructions: Record<string, unknown> = {}) {
  const polyline = points.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';')
  return { distance: Math.round(computeGeodesicLengthMeters(points)), steps: [{ polyline, ...instructions }] }
}

function bicycles(...paths: ReturnType<typeof bicyclePath>[]) {
  return Response.json({ status: '1', infocode: '10000', count: paths.length, route: { paths } })
}

// Equatorial graph with the same mandatory stop halfway along both roads. Change
// the two branch offsets until the independently measured road has the requested length.
function measuredBranches(lengthM: number, climbM?: number): Coord[] {
  const anchors = [0, 25_000, 50_000, 75_000, 100_000].map((d) => destinationPointMeters(36, 0, Math.PI / 2, d))
  const line = (offsetM: number) => anchors.map((p, i) => i % 2 ? destinationPointMeters(...p, 0, offsetM) : p)
  let lower = 0, upper = 25_000
  for (let i = 0; i < 32; i++) {
    const middle = (lower + upper) / 2
    if (computeGeodesicLengthMeters(line(middle)) < lengthM) lower = middle
    else upper = middle
  }
  return line(lengthM === 100_000 ? 0 : upper).map(([x, y], i) =>
    climbM === undefined ? [x, y] : [x, y, 20 + (i === 1 ? climbM : 0)])
}

async function auditedGraph(line: Coord[], tags: string | string[]) {
  const flat: Point[] = line.map(([x, y]) => [x, y])
  const classes = typeof tags === 'string' ? flat.slice(1).map(() => tags) : tags
  const graph = await geoJson(flat, classes).json()
  graph.features[0].geometry.coordinates = line
  graph.features[0].properties.messages.slice(1).forEach((row: unknown[], i: number) => {
    row[3] = Math.round(computeGeodesicLengthMeters(line.slice(i, i + 2)))
  })
  return Response.json(graph)
}

function recordOnline(
  respond: (request: URL, points: Point[], init?: RequestInit) => Promise<Response> | Response = (_, points) => geoJson(points),
  nationalRoads?: NationalRoadSource
) {
  const routes: URL[] = []
  const uploads: { profile: string; body: string }[] = []
  vi.spyOn(network, 'fetchWithProxy').mockImplementation(async (url, init) => {
    const request = new URL(url)
    if (request.pathname.includes('/profile/')) {
      const profile = request.pathname.split('/').at(-1)!
      const body = String(init?.body ?? '')
      expect(init?.method).toBe('POST')
      expect(profile).toBe(`custom_${createHash('sha256').update(body).digest('hex')}`)
      uploads.push({ profile, body })
      return Response.json({ profileid: profile })
    }
    const profile = request.searchParams.get('profile')
    if (profile?.startsWith('custom_')) expect(uploads.some((entry) => entry.profile === profile)).toBe(true)
    routes.push(request)
    const points = (request.searchParams.get('lonlats') ?? '').split('|').map((pair) =>
      pair.split(',').map(Number) as Point
    )
    return respond(request, points, init)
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
  it.each(['online-brouter', 'local-brouter'] as const)('%s retains an ordinary bridge and offers the audited AMap alternative', async (source) => {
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
    if (source === 'local-brouter') Object.assign(engine, { localRunning: true })
    const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture',
      onlineFallback: source === 'local-brouter' ? 'never' : undefined })
    expect(result.review?.amapCheck?.status).toBe('detour')
    expect(result.coordinates).toEqual([a, entry, exit, b])
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters([a, entry, exit, b])))
    expect(result.review?.alternatives?.some((c) => !c.reviewOnly && c.path.distanceM > result.distanceM)).toBe(true)
    expect(result.review?.alternatives?.some((c) => c.path.coordinates.some((p) => p[0] === entry[0] && p[1] === entry[1]))).toBe(false)
    expect(result.source).toBe(source)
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
        return geoJson(base, ['highway=primary', 'highway=trunk oneway=yes lanes=4', 'highway=trunk oneway=yes bridge=yes cycleway:right=separate', 'highway=trunk oneway=yes'])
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
      expect(choices.filter((choice) => !choice.reviewOnly)).toHaveLength(0)
      expect(choices.every((choice) => choice.source === 'amap' && choice.path.needsManualVerify)).toBe(true)
    }
  })

  it.each(['cycle-main', 'cycle-frontage', 'cycle-low-climb', 'cycle-shortest'] as const)('keeps a doubtful bridge draft without speculative local solves in %s', async (mode) => {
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
    expect(result.review?.options.map(({ id }) => id)).toEqual(['unverified'])
    expect(result.review?.alternatives).toHaveLength(0)
    const url = new URL(result.review!.amapUrl)
    expect(url.origin + url.pathname).toBe('https://www.amap.com/ssr/embed/dir')
    expect(url.searchParams.get('type')).toBe('ride')
    expect(url.searchParams.get('ride_type')).toBe('bike')
    const originalReview = result.review!.options[0].coordinates
    expect(originalReview[0][0]).toBeGreaterThan(a[0])
    expect(originalReview.at(-1)![0]).toBeLessThan(b[0])
    expect(routes.every((route) => route.hostname === 'brouter.de')).toBe(true)
    expect(routes.every((route) => route.searchParams.get('lonlats')?.startsWith(a[0].toFixed(6)))).toBe(true)
  })

  it.each(['allowed ferry', 'unknown ferry', 'dry road', 'frontage detour only', 'separate cycleway on same deck', 'no crossing',
    'whole span can connect', 'provider outage on replacement'] as const)(
    'enforces both reviews on the cached primary and every returned path: %s', async (scenario) => {
      const [a, west, east, b] = [0, 26, 47, 76].map(point)
      const shifted = (p: Point, n: number): Point => [p[0], p[1] + n]
      const first = [a, west, east, b]
      const second = [a, shifted(west, 0.018), shifted(east, 0.018), b]
      const final = [a, shifted(west, 0.037), shifted(east, 0.037), b]
      const traffic = ['highway=trunk oneway=yes lanes=3', 'highway=trunk bridge=yes lanes=3 oneway=yes cycleway:right=separate', 'highway=trunk lanes=3 oneway=yes']
      const { engine, routes } = recordOnline((url, stops) => {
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
        if (scenario === 'whole span can connect' && avoids >= 2 && stops.length > 2 &&
            url.searchParams.get('profile') === 'cycling-distance') return geoJson(stops)
        if (avoids === 1 || scenario === 'no crossing' || scenario === 'whole span can connect' || scenario === 'provider outage on replacement' ||
            (scenario === 'frontage detour only' && url.searchParams.get('profile') !== 'cycling-frontage-first')) {
          return geoJson(second, traffic.map((t) => t.replace(' lanes=3', '')))
        }
        const ferry = scenario === 'allowed ferry' ? 'route=ferry bicycle=yes' : scenario === 'unknown ferry' ? 'route=ferry' : undefined
        return geoJson(scenario === 'separate cycleway on same deck' ? first : final,
          ['highway=tertiary', ferry ?? 'highway=cycleway bridge=yes', 'highway=tertiary'])
      })
      Object.assign(engine, { localRunning: true })
      const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture', onlineFallback: 'never' })
      const providerCalls = routes.filter((r) => r.hostname === 'restapi.amap.com')
      const wholeSpan = scenario === 'no crossing' || scenario === 'whole span can connect'
      expect(providerCalls).toHaveLength(wholeSpan ? 3 : 2)
      if (wholeSpan) {
        const full = providerCalls.at(-1)!.searchParams
        expect(full.get('origin')).toBe(wgs84ToGcj02Coord(a).slice(0, 2).map((n) => n.toFixed(6)).join(','))
        expect(full.get('destination')).toBe(wgs84ToGcj02Coord(b).slice(0, 2).map((n) => n.toFixed(6)).join(','))
      }
      expect(result.review?.otherSections).toHaveLength(1)
      if (scenario === 'whole span can connect') {
        expect(result.source).toBe('local-brouter')
        expect(result.coordinates[0]).toEqual(a)
        expect(result.coordinates.at(-1)).toEqual(b)
        expect(result.coordinates).not.toEqual(first)
        expect(result.coordinates).not.toEqual(second)
        expect(result.risks?.some((risk) => risk.access)).toBeFalsy()
        return
      }
      if (scenario === 'no crossing' || scenario === 'provider outage on replacement') {
        expect(result.source).toBe('direct')
        expect(result.risks?.some((r) => r.access === 'unverified')).toBe(true)
        const shown = result.review?.alternatives ?? []
        expect(shown.filter((choice) => !choice.reviewOnly)).toHaveLength(0)
        expect(shown).toHaveLength(1)
        expect(shown[0]).toMatchObject({ source: 'amap', reviewOnly: true, path: { needsManualVerify: true } })
      } else {
        expect(result.coordinates).toEqual(scenario === 'separate cycleway on same deck' ? first : final)
        expect(result.source).toBe('local-brouter')
        const ferries = result.parts?.filter((p) => p.ferry)
        expect(ferries).toHaveLength(scenario.includes('ferry') ? 1 : 0)
        if (scenario === 'unknown ferry') expect(ferries?.[0].ferry?.bicycle).toBe('unknown')
        const paths = result.review?.alternatives?.map((c) => c.path.coordinates)
        expect(paths).not.toContainEqual(first)
        expect(paths).not.toContainEqual(second)
        if (scenario === 'frontage detour only') {
          expect(routes.some((url) => url.searchParams.get('profile') === 'cycling-frontage-first' &&
            url.searchParams.get('nogos')?.split('|').length === 2 &&
            url.searchParams.get('lonlats') === [a, b].map((p) => p.map((v) => v.toFixed(6)).join(',')).join('|'))).toBe(true)
        }
      }
    })

  it.each([false, true])('recovers only the affected waypoint pair and checks all original anchors (displaced via %s)', async (missVia) => {
    const [outer, via, west, east, end] = [-25, 0, 26, 47, 76].map(point)
    const start: Point = [outer[0], outer[1] - 0.012]
    const shifted = ([x, y]: Point, delta: number): Point => [x, y + delta]
    const first = [start, via, west, east, end]
    const second = [start, via, shifted(west, 0.018), shifted(east, 0.018), end]
    const trunk = 'highway=trunk lanes=3 oneway=yes'
    const traffic = ['highway=tertiary', trunk, trunk + ' bridge=yes cycleway:right=separate', trunk]
    const encoded = (p: Point) => wgs84ToGcj02Coord(p).slice(0, 2).map((n) => n.toFixed(6)).join(',')
    const { engine, routes } = recordOnline((url, stops) => {
      if (url.hostname === 'restapi.amap.com') {
        const [left, right] = ['origin', 'destination'].map((k) =>
          gcj02ToWgs84Coord(url.searchParams.get(k)!.split(',').map(Number) as Point)) as Point[]
        const exactPair = url.searchParams.get('origin') === encoded(via) && url.searchParams.get('destination') === encoded(end)
        const height = exactPair ? 0.06 : 0.035
        const path = [left, shifted(left, height), shifted(right, height), right]
        return Response.json({ status: '1', count: '1', route: { paths: [{ distance: Math.round(computeGeodesicLengthMeters(path)),
          steps: [{ polyline: path.map(encoded).join(';') }] }] } })
      }
      const avoids = url.searchParams.get('nogos')?.split('|').length ?? 0
      if (avoids >= 2 && url.searchParams.get('profile') === 'cycling-distance' && stops.some((p) => p[1] > via[1] + 0.05)) {
        return geoJson(stops.map((p) => missVia && p[0] === via[0] && p[1] === via[1] ? shifted(p, 0.00016) : p))
      }
      return geoJson(avoids ? second : first, traffic)
    })
    Object.assign(engine, { localRunning: true })
    const result = await engine.route([start, via, end], 'cycle-main', { amapReviewKey: 'fixture', onlineFallback: 'never' })
    const provider = routes.filter((r) => r.hostname === 'restapi.amap.com')
    expect(provider.filter((r) => r.searchParams.get('origin') === encoded(via) && r.searchParams.get('destination') === encoded(end))).toHaveLength(1)
    expect(provider.some((r) => r.searchParams.get('origin') === encoded(start) || r.searchParams.get('destination') === encoded(start))).toBe(false)
    const guided = routes.find((r) => r.searchParams.get('profile') === 'cycling-distance' && r.searchParams.get('lonlats')?.split('|').length! > 3)
    expect(guided?.searchParams.get('lonlats')?.split('|').slice(0, 2)).toEqual([start, via].map((p) => p.map((n) => n.toFixed(6)).join(',')))
    expect(result.source).toBe(missVia ? 'direct' : 'local-brouter')
    if (!missVia) expect(result.coordinates.slice(0, 2)).toEqual([start, via])
  })

  it('bounds a two-stop public crossing review including repeated exclusions and provider road proofs', async () => {
    const [a, entry, exit, b] = [0, 12, 32, 49].map(point)
    const north = ([x,y]: Point, delta: number): Point => [x, y + delta]
    const { engine, routes } = recordOnline((url) => {
      if (url.hostname === 'restapi.amap.com') {
        const [from, to] = ['origin', 'destination'].map((key) =>
          gcj02ToWgs84Coord(url.searchParams.get(key)!.split(',').map(Number) as Point)) as Point[]
        return bicycles(bicyclePath([from, north(from, 0.04), north(to, 0.04), to]))
      }
      const offset = (url.searchParams.get('nogos')?.split('|').length ?? 0) * 0.008
      return geoJson([a, north(entry, offset), north(exit, offset), b],
        ['highway=primary', 'highway=trunk oneway=yes lanes=4 bridge=yes cycleway:right=separate', 'highway=primary'])
    })
    const result = await engine.route([a,b], 'cycle-main', { amapReviewKey: 'fixture' })
    const graphs = routes.filter((r) => r.searchParams.has('lonlats'))
    expect(graphs.length).toBeLessThanOrEqual(6)
    expect(graphs.some((r) => r.searchParams.has('nogos'))).toBe(true)
    expect(routes.some((r) => r.hostname === 'restapi.amap.com')).toBe(true)
    expect(result.source).toBe('direct')
    expect(result.needsManualVerify).toBe(true)
  })

  it.each([false,true])('returns the signed road while preserving the ordinary default unless a separate lane is required (%s)', async (separate) => {
    const [a, west, east, b] = [0, 3, 11, 14].map(point)
    const bend = (p: Point, y: number): Point => [p[0], p[1] + y]
    const original = [a, west, east, b]
    const signed = [a, bend(west, 0.002), bend(point(6), 0.0025), bend(east, 0.002), b]
    const native = [a, bend(west, 0.013), bend(east, 0.013), b]
    const encoded = (p: Point) => wgs84ToGcj02Coord(p).slice(0, 2).map((n) => n.toFixed(6)).join(',')
    const { engine, routes } = recordOnline((url, stops) => {
      if (url.hostname === 'restapi.amap.com') return Response.json({ status: '1', count: '1', route: { paths: [{
        distance: Math.round(computeGeodesicLengthMeters(signed)), steps: [{ navi: { walk_type: '0' }, polyline: signed.map(encoded).join(';') }]
      }] } })
      if (url.searchParams.has('nogos')) return geoJson(native)
      if (stops.length === 2 && stops[0][0] === a[0] && stops[1][0] === b[0]) {
        return geoJson(original, ['highway=trunk oneway=yes lanes=4','highway=trunk oneway=yes lanes=4 bridge=yes' +
          (separate ? ' cycleway:right=separate' : ''),'highway=trunk oneway=yes lanes=4'])
      }
      return geoJson(stops)
    })
    const result = await engine.route([a,b], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(routes.filter((r) => r.hostname === 'restapi.amap.com')).toHaveLength(1)
    expect(result.source).toBe(separate ? 'amap-cycling' : 'online-brouter')
    const authenticated = separate ? result : result.review?.alternatives?.find((a) => a.source === 'amap' && !a.reviewOnly)?.path
    expect(authenticated?.coordinates).toHaveLength(signed.length)
    for (const [i, p] of signed.entries()) expect(computeGeodesicLengthMeters([p, authenticated!.coordinates[i]])).toBeLessThan(1)
    if (separate) expect(result.review?.alternatives?.some((alt) => alt.source === 'brouter' && !alt.reviewOnly &&
      alt.path.distanceM > result.distanceM)).toBe(true)
    else expect(result.coordinates).toEqual(original)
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
      const { engine, routes } = recordOnline((url, stops) => {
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
        const isOther = url.searchParams.get('profile') === frontageProfile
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
      expect(result.review?.options.some((c) => c.id === 'other-mode' && c.amapMatched)).toBe(scenario !== 'incomplete provider response')
      expect(result.coordinates).toEqual(scenario === 'connected alternative' ? bypass(a, b, 0.012) : original)
      expect(result.risks?.some((r) => r.access === 'prohibited')).toBe(false)
    })

  it('checks a corroborated crossing once across both graph strategies without requesting an extra turn', async () => {
    const [a, enter, exit, b] = [0, 20, 40, 65].map(point)
    const original = [a, enter, exit, b]
    const { engine, routes } = recordOnline((url) => {
      if (url.hostname === 'restapi.amap.com') {
        const [from, to] = ['origin', 'destination'].map((name) =>
          gcj02ToWgs84Coord(url.searchParams.get(name)!.split(',').map(Number) as Point)) as Point[]
        const x = from[0] + 0.003
        const back = [x + 0.003, from[1]] as Point
        const paths: Point[][] = [[from, to], [from, [x, from[1]], [x + 0.0015, from[1] + 0.0006], back, to]]
        return Response.json({ status: '1', count: '2', route: { paths: paths.map((line) => ({
          distance: Math.round(computeGeodesicLengthMeters(line)),
          steps: [{ polyline: line.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';') }]
        })) } })
      }
      const trunk = 'highway=trunk lanes=3 oneway=yes'
      return geoJson(original, [trunk, trunk + ' bridge=yes', trunk])
    })
    const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result.coordinates).toEqual(original)
    expect(result.review?.amapCheck?.status).toBe('corroborated')
    expect(result.review?.alternatives).toHaveLength(0)
    expect(routes.filter((r) => r.hostname === 'restapi.amap.com')).toHaveLength(1)
    expect(routes.filter((r) => r.hostname === 'brouter.de').map((r) => r.searchParams.get('profile'))).toEqual([distanceProfile, mainProfile])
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
    const traffic = ['highway=trunk lanes=3 oneway=yes', 'highway=trunk bridge=yes lanes=3 oneway=yes cycleway:right=separate', 'highway=primary']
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
    Object.assign(engine, { localRunning: true })
    const result = await engine.route([a, b], 'cycle-main', { amapReviewKey: 'fixture', onlineFallback: 'never' })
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

  it('uploads frontage with the fixed road weights', async () => {
    const { engine, routes, uploads } = recordOnline()
    const result = await engine.route([point(0), point(3)], 'cycle-frontage')
    expect(result.source).toBe('online-brouter')
    expect(uploads).toEqual([{ profile: frontageProfile, body: expect.stringContaining('assign uphillcost = 65') }])
    expect(uploads[0].body).toContain('assign uphillcutoff = 1.5')
    expect(routes[0].searchParams.get('profile')).toBe(frontageProfile)
  })

  it('reuses the distance and main-road uploads across requests', async () => {
    const { engine, routes, uploads } = recordOnline()
    for (let i = 0; i < 3; i++) {
      const start = routes.length
      const result = await engine.route([point(0), point(3)], 'cycle-main')
      expect(result.source).toBe('online-brouter')
      expect(routes.slice(start).map((u) => [u.searchParams.get('profile'), u.searchParams.get('profile:roadplan_strategy')]))
        .toEqual([[distanceProfile, '0'], [mainProfile, null]])
    }
    expect(uploads.filter(({ profile }) => profile === distanceProfile)).toHaveLength(1)
    expect(uploads).toHaveLength(2)
  })

  it('uses the distinct BRouter objectives for low-climb and shortest on both engines', async () => {
    const find = vi.fn(async () => ({ roads: [], toleranceM: 15 }))
    const { engine, routes, uploads } = recordOnline((_, points) =>
      auditedGraph([points[0], [point(5)[0], origin[1], 65], points[1]].map((c) => [c[0], c[1], c[2] ?? 5]), 'highway=tertiary'), { find })
    const stops = [point(0), point(10)]
    await engine.route(stops, 'cycle-low-climb')
    expect(routes.map((u) => u.searchParams.get('profile'))).toEqual([distanceProfile, distanceProfile, mainProfile])
    expect(routes.map((u) => u.searchParams.get('profile:roadplan_strategy')).sort()).toEqual(['0', '2', null])
    Object.assign(engine, { localRunning: true })
    for (const mode of ['cycle-low-climb', 'cycle-shortest'] as const) {
      expect((await engine.route(stops, mode, { onlineFallback: 'never' })).source).toBe('local-brouter')
    }
    const local = routes.filter((r) => r.hostname === '127.0.0.1')
    expect(local.map(r => r.searchParams.get('profile'))).toEqual(['cycling-distance', 'cycling-distance', 'cycling-main-road', 'cycling-distance'])
    expect(local.map((r) => r.searchParams.get('profile:roadplan_strategy')).sort()).toEqual(['0', '0', '2', null])
    expect(uploads.map(({ profile }) => profile)).toEqual([distanceProfile, mainProfile])
    expect(find).not.toHaveBeenCalled()
  })

  it('rejects a waypoint gap above 250 km before any graph request', async () => {
    const { engine, routes } = recordOnline()
    const end = destinationPointMeters(origin[0], origin[1], Math.PI / 2, 251_000)
    const result = await engine.route([origin, end], 'cycle-main', { strategyChange: true })
    expect(result).toMatchObject({ source: 'direct', coordinates: [], distanceM: 0, warning: ROUTE_LEG_LIMIT_MESSAGE })
    expect(result.limitExceededM).toBeGreaterThan(250_000)
    expect(routes).toHaveLength(0)
  })

  it.each([
    ['cycle-shortest', 103_000, 'highway=primary', 400, false],
    ['cycle-main', 107_000, 'highway=primary', 700, true],
    ['cycle-main', 109_000, 'highway=primary', 700, false],
    ['cycle-main', 105_000, 'highway=secondary', 700, false],
    ['cycle-main', 103_000, 'highway=primary bridge=yes bicycle=no', 700, false],
    ['cycle-main', 103_000, 'highway=primary bicycle=no', 700, false],
    ['cycle-main', 103_000, 'highway=primary oneway=yes reversedirection=yes', 700, false],
    ['cycle-low-climb', 103_000, 'highway=secondary', 650, true],
    ['cycle-low-climb', 103_000, 'highway=secondary', 500, true],
    ['cycle-low-climb', 103_000, 'highway=secondary bicycle=no', 500, false],
    ['cycle-low-climb', 103_000, 'highway=secondary', undefined, false]
  ] as const)('scores audited local roads on a shared 100 km baseline in %s (%im, %s, %s)', async (mode, length, tags, ascent, useBranch) => {
    const baseline = measuredBranches(100_000, 700), branch = measuredBranches(length, ascent)
    const stops: Point[] = [baseline[0], baseline[2], baseline[4]].map(([x, y]) => [x, y])
    const { engine, routes } = recordOnline((u) => {
      const candidate = u.searchParams.get('profile') === 'cycling-main-road' ||
        u.searchParams.get('profile:roadplan_strategy') === '2'
      return candidate ? auditedGraph(branch, tags) : auditedGraph(baseline, 'highway=residential')
    })
    Object.assign(engine, { localRunning: true })
    const result = await engine.route(stops, mode, { onlineFallback: 'never',
      nogos: [{ id: 'avoid', lon: stops[1][0], lat: 0.0009, radiusM: 30, label: 'avoid' }] })
    const expected = useBranch ? branch : baseline
    expect(result.source).toBe('local-brouter')
    expect(result.strategyEvaluation).toMatchObject({ mode, baseline: 'distance-profile' })
    expect(result.strategyEvaluation?.baselineDistanceM).toBeCloseTo(100_000, 0)
    expect(result.coordinates).toEqual(expected)
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(expected)))
    expect(result.coordinates.findIndex((p) => p[0] === stops[1][0] && p[1] === stops[1][1])).toBe(2)
    expect(result.risks?.some((r) => r.access === 'prohibited')).not.toBe(true)
    if (mode === 'cycle-main') {
      expect(result.strategyEvaluation?.mainRoadRatio).toBe(useBranch ? 1 : 0)
      expect(result.strategyEvaluation?.weightedDistanceM).toBeCloseTo(useBranch ? 96_300 : 100_000, 0)
    } else if (mode === 'cycle-low-climb' && useBranch) {
      expect(result.strategyEvaluation?.climbBenefitM).toBeCloseTo(700 - ascent!, 0)
    }
    const local = routes.filter((u) => u.hostname === '127.0.0.1')
    const baselineCalls = local.filter((u) => u.searchParams.get('profile') === 'cycling-distance' &&
      u.searchParams.get('profile:roadplan_strategy') === '0')
    expect(baselineCalls.length).toBeGreaterThan(0)
    const candidates = local.filter((u) => mode === 'cycle-main' ?
      u.searchParams.get('profile') === 'cycling-main-road' && !u.searchParams.has('profile:roadplan_strategy') :
      u.searchParams.get('profile') === 'cycling-distance' && u.searchParams.get('profile:roadplan_strategy') === '2')
    if (mode !== 'cycle-shortest') expect(candidates.length).toBeGreaterThan(0)
    for (const u of [...baselineCalls, ...candidates]) {
      expect(u.searchParams.get('lonlats')).toBe(stops.map((p) => p.map((v) => v.toFixed(6)).join(',')).join('|'))
      expect(u.searchParams.get('nogos')).toContain(',30')
    }
  })

  it('keeps the native profile parameter distinct as all three strategies alternate on one running engine', async () => {
    const lines = [measuredBranches(100_000, 700), measuredBranches(107_000, 700), measuredBranches(103_000, 500)]
    const tags = ['highway=residential', 'highway=primary', 'highway=secondary']
    const stops: Point[] = [lines[0][0], lines[0][2], lines[0][4]].map(([x, y]) => [x, y])
    const { engine, routes } = recordOnline((u) => {
      const strategy = u.searchParams.get('profile') === 'cycling-main-road' ? 1 : Number(u.searchParams.get('profile:roadplan_strategy'))
      return auditedGraph(lines[strategy], tags[strategy])
    })
    Object.assign(engine, { localRunning: true })
    for (const [mode, selected] of [
      ['cycle-shortest', 0], ['cycle-main', 1], ['cycle-low-climb', 2], ['cycle-main', 1], ['cycle-shortest', 0]
    ] as const) {
      const first = routes.length
      const result = await engine.route(stops, mode, { onlineFallback: 'never' })
      expect(result.coordinates).toEqual(lines[selected])
      const requests = routes.slice(first).map((u) => [u.searchParams.get('profile'), u.searchParams.get('profile:roadplan_strategy')])
      if (mode === 'cycle-main') expect(requests).toEqual([['cycling-distance', '0'], ['cycling-main-road', null]])
      else expect(requests).toEqual(mode === 'cycle-shortest' ? [['cycling-distance', '0']] :
        expect.arrayContaining([['cycling-distance', '0'], ['cycling-distance', '2']]))
    }
  })

  it.each(['cycle-main', 'cycle-low-climb', 'cycle-shortest'] as const)(
    'uses audited road distance to enforce 250 km in %s even when the stops are close', async (mode) => {
    const b = point(60), detour: Point[] = [origin, [origin[0], origin[1] + 1.3], b]
    const { engine, routes } = recordOnline(() => geoJson(detour))
    const result = await engine.route([origin, b], mode)
    expect(result).toMatchObject({ source: 'direct', coordinates: [], distanceM: 0,
      limitExceededM: Math.round(computeGeodesicLengthMeters(detour)), warning: ROUTE_LEG_LIMIT_MESSAGE })
    expect(routes.length).toBeGreaterThan(0)
  })

  it('keeps a public graph overload retryable and skips speculative requests', async () => {
    const { engine, routes } = recordOnline(() => new Response('Please, retry later!', { status: 403 }))
    const result = await engine.route([origin, point(20)], 'cycle-main', { strategyChange: true })
    expect(result).toMatchObject({ source: 'direct', transientFailure: true })
    expect(routes).toHaveLength(1)
    expect((await engine.getStatus()).online?.publicCheck).toMatchObject({ httpStatus: 403, retryAt: expect.any(Number) })
  })

  it('runs the configured standby while public BRouter is cooling down and retains the real HTTP status', async () => {
    const backupUrl = 'https://standby.example.test/brouter'
    const { engine, routes } = recordOnline((url, points) => url.hostname === 'brouter.de'
      ? new Response('Please, retry later!', { status: 403, headers: { 'Retry-After': '120' } }) : geoJson(points))
    vi.spyOn(engine, 'checkJava').mockResolvedValue({ available: false, version: null })
    await engine.setOnlineBackup(backupUrl)
    const result = await engine.route([origin, point(30)], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result).toMatchObject({ source: 'online-brouter', warning: expect.stringContaining('备用 BRouter') })
    expect(result.parts?.every((part) => part.source === 'online-brouter')).toBe(true)
    expect(result.strategyEvaluation?.baseline).toBe('distance-profile')
    expect((await engine.route([origin, point(40)], 'cycle-main')).source).toBe('online-brouter')
    expect(routes[0].hostname).toBe('brouter.de')
    expect(routes.slice(1).map((u) => [u.hostname, u.searchParams.get('profile:roadplan_strategy')])).toEqual([
      ['standby.example.test', '0'], ['standby.example.test', null], ['standby.example.test', '0'], ['standby.example.test', null]
    ])
    const online = (await engine.getStatus()).online
    expect(online).toMatchObject({ backupUrl, publicCheck: { outcome: 'http-error', httpStatus: 403 }, backupCheck: { outcome: 'route' } })
    expect(online?.publicCheck?.retryAt).toBeGreaterThan(Date.now() + 110_000)
    const reopened = new BRouterService(engineUserData, profilesDir)
    vi.spyOn(reopened, 'checkJava').mockResolvedValue({ available: false, version: null })
    expect((await reopened.getStatus()).online?.backupUrl).toBe(backupUrl)
    expect((await engine.setOnlineBackup('')).online?.backupUrl).toBeUndefined()
  })

  it('identifies the exact distance baseline returned by the custom online profile', async () => {
    const { engine, routes } = recordOnline()
    const result = await engine.route([origin, point(30)], 'cycle-shortest')
    expect(result.source).toBe('online-brouter')
    expect(result.strategyEvaluation?.baseline).toBe('distance-profile')
    expect(routes.map((u) => [u.hostname, u.searchParams.get('profile')])).toEqual([['brouter.de', distanceProfile]])
  })

  it.each([true, false])('requires the uploaded profile even on the configured standby (%s)', async (supported) => {
    const { engine, routes } = recordOnline((url, points) => {
      if (url.hostname === 'brouter.de') return new Response('unavailable', { status: 503 })
      if (url.hostname === 'standby.example.test' && !supported) {
        return new Response('profile not found', { status: 400 })
      }
      return geoJson(points)
    })
    vi.spyOn(engine, 'checkJava').mockResolvedValue({ available: false, version: null })
    await engine.setOnlineBackup('https://standby.example.test')
    const result = await engine.route([origin, point(30)], 'cycle-shortest')
    expect(result.source).toBe(supported ? 'online-brouter' : 'direct')
    expect(result.strategyEvaluation?.baseline).toBe(supported ? 'distance-profile' : undefined)
    expect(routes.some((u) => u.hostname === 'standby.example.test' && u.searchParams.get('profile') === distanceProfile &&
      u.searchParams.get('profile:roadplan_strategy') === '0')).toBe(true)
    expect(routes.some((u) => u.hostname === 'brouter.de')).toBe(true)
  })

  it('does not reclassify a refused bicycle ferry as a network outage', async () => {
    const path = [0, 8, 23, 30].map(point)
    const { engine } = recordOnline((url) => url.hostname === 'restapi.amap.com'
      ? bicycles(bicyclePath(path))
      : geoJson(path, ['highway=cycleway', 'route=ferry bicycle=no', 'highway=cycleway']))
    const route = await engine.route([path[0], path[3]], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(route.source).toBe('direct')
    expect(route).toMatchObject({ blockedByProhibition: true, routingIssue: { code: 'blocked-ferry' }, coordinates: [] })
    expect(route.warning).toContain('轮渡未允许普通自行车登船')
  })

  it('keeps Amap fallback and independent retry policy when both BRouter addresses fail', async () => {
    const end = point(30), path: Point[] = [origin, [point(13)[0], origin[1] + 0.005], end]
    const { engine, routes } = recordOnline((url) => {
      if (url.hostname === 'restapi.amap.com') return bicycles(bicyclePath(path))
      return url.hostname === 'brouter.de' ? new Response('Unavailable', { status: 403 }) : new Response('Unavailable', { status: 503 })
    })
    vi.spyOn(engine, 'checkJava').mockResolvedValue({ available: false, version: null })
    await engine.setOnlineBackup('https://standby.example.test')
    const result = await engine.route([origin, end], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result.source).toBe('amap-cycling')
    expect(result.parts?.every((part) => part.source === 'amap-cycling' && part.profile === AMAP_BICYCLING_PROFILE)).toBe(true)
    expect(result.strategyEvaluation?.baseline).toBe('available-routes')
    const online = (await engine.getStatus()).online
    expect(online?.publicCheck?.httpStatus).toBe(403)
    expect(online?.backupCheck?.httpStatus).toBe(503)
    expect(online!.publicCheck!.retryAt! - online!.publicCheck!.checkedAt).toBeGreaterThan(85_000)
    expect(online!.backupCheck!.retryAt! - online!.backupCheck!.checkedAt).toBeGreaterThan(4500)
    expect(online!.backupCheck!.retryAt! - online!.backupCheck!.checkedAt).toBeLessThanOrEqual(5000)
    expect(routes.map((url) => url.hostname)).toEqual(['brouter.de', 'standby.example.test', 'restapi.amap.com'])
  })

  it('reserves time for a complete standby BRouter calculation after the public request stalls', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === onlineDeadlines(false, 0).route ? 20 : ms))
    const { engine, routes } = recordOnline((url, points) => url.hostname === 'brouter.de'
      ? new Promise<Response>(() => {}) : geoJson(points))
    vi.spyOn(engine, 'checkJava').mockResolvedValue({ available: false, version: null })
    await engine.setOnlineBackup('https://standby.example.test')
    expect((await engine.route([origin, point(30)], 'cycle-main')).source).toBe('online-brouter')
    expect(routes.map((url) => url.hostname)).toEqual(['brouter.de', 'standby.example.test', 'standby.example.test'])
    expect(routes.slice(1).map((r) => r.searchParams.get('profile'))).toEqual([distanceProfile, mainProfile])
    const publicCheck = (await engine.getStatus()).online?.publicCheck
    expect(publicCheck?.outcome).toBe('timeout')
    expect(publicCheck?.retryAt).toBeGreaterThan(Date.now())
  })

  it('only accepts an authorized HTTPS endpoint shape or a loopback HTTP address', () => {
    expect(normalizeBRouterBackupUrl('https://routing.example.test/')).toBe('https://routing.example.test/brouter')
    expect(normalizeBRouterBackupUrl('http://127.0.0.1:17778')).toBe('http://127.0.0.1:17778/brouter')
    for (const input of ['file:///brouter', 'http://routing.example.test/brouter', 'https://routing.example.test/admin',
      'https://example:routing@routing.example.test/brouter', 'https://routing.example.test/brouter?profile=car', 'https://brouter.de/brouter']) {
      expect(normalizeBRouterBackupUrl(input)).toBeUndefined()
    }
  })

  it.each([403, 408, 'deadline'] as const)('routes the complete leg through Amap after BRouter %s', async (status) => {
    if (status === 'deadline') {
      const timeout = AbortSignal.timeout.bind(AbortSignal)
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === onlineDeadlines(false, 0).route ? 20 : ms))
    }
    const end = point(30)
    const line: Point[] = [[origin[0], origin[1] + 0.0012], [point(13)[0], origin[1] + 0.008], [end[0], end[1] + 0.0014]]
    const { engine, routes } = recordOnline((url) => {
      if (url.hostname === 'restapi.amap.com') return bicycles(bicyclePath(line))
      if (status === 'deadline') return new Promise<Response>(() => {})
      return new Response('Unavailable', { status })
    })
    const result = await engine.route([origin, end], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result).toMatchObject({ source: 'amap-cycling', auditIncomplete: true, parts: [{ source: 'amap-cycling', profile: AMAP_BICYCLING_PROFILE }] })
    expect(result.coordinates).toHaveLength(3)
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(result.coordinates)))
    expect(result.warning).toContain('吸附')
    expect(routes.map((url) => url.hostname)).toEqual(['brouter.de', 'restapi.amap.com'])
    expect(routes[1].pathname).toBe('/v5/direction/bicycling')
  })

  it('retains a healthy BRouter route without requesting a full Amap route', async () => {
    const { engine, routes } = recordOnline()
    const result = await engine.route([origin, point(22)], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result.source).toBe('online-brouter')
    expect(routes.map((url) => [url.hostname, url.searchParams.get('profile')])).toEqual([
      ['brouter.de', distanceProfile], ['brouter.de', mainProfile]
    ])
  })

  it('keeps private endpoints out of the Amap fallback', async () => {
    const { engine, routes } = recordOnline(() => new Response('Unavailable', { status: 403 }))
    const result = await engine.route([origin, point(22)], 'cycle-main', { amapReviewKey: 'fixture' }, undefined, [circle('private', [origin])])
    expect(result.source).toBe('direct')
    expect(routes.every((url) => url.hostname !== 'restapi.amap.com')).toBe(true)
  })

  it('does not fall back after the user cancels a graph request', async () => {
    const { engine, routes } = recordOnline(() => new Promise<Response>(() => {}))
    const job = engine.route([origin, point(22)], 'cycle-main', { amapReviewKey: 'fixture', requestKey: 'cancelled' })
    await vi.waitFor(() => expect(routes).toHaveLength(1))
    engine.cancelRoute('cancelled')
    expect((await job).aborted).toBe(true)
    expect(routes.map((url) => url.hostname)).toEqual(['brouter.de'])
  })

  it('skips a motorway and a user avoid point when selecting the Amap route', async () => {
    const end = point(22), low = [point(11)[0], origin[1] + 0.004] as Point
    const safe = [point(11)[0], origin[1] + 0.009] as Point
    const { engine } = recordOnline((url) => url.hostname === 'restapi.amap.com'
      ? bicycles(bicyclePath([origin, end], { road_name: '沪渝高速' }), bicyclePath([origin, low, end]), bicyclePath([origin, safe, end]))
      : new Response('Unavailable', { status: 403 }))
    const result = await engine.route([origin, end], 'cycle-main', { amapReviewKey: 'fixture', nogos: [{ id: 'closed', lon: low[0], lat: low[1], radiusM: 40 }] })
    expect(result.source).toBe('amap-cycling')
    expect(result.coordinates[1]?.[1]).toBeCloseTo(safe[1], 5)
  })

  it('joins real Amap spans in waypoint order and rejects mismatched intermediate roads', async () => {
    const via = point(12), end = point(30), disconnected: Point = [via[0], via[1] + 0.0005]
    const joined = bicyclePath([origin, [point(7)[0], origin[1] + 0.004], via])
    const { engine, routes } = recordOnline((url) => {
      if (url.hostname !== 'restapi.amap.com') return new Response('Unavailable', { status: 403 })
      const from = gcj02ToWgs84Coord(url.searchParams.get('origin')!.split(',').map(Number) as Point)
      return from[0] < via[0] - 0.001 ? bicycles(bicyclePath([origin, disconnected]), joined) : bicycles(bicyclePath([via, end]))
    })
    const result = await engine.route([origin, via, end], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result.source).toBe('amap-cycling')
    expect(result.parts?.map((part) => [part.startIndex, part.endIndex])).toEqual([[0, 2], [2, 3]])
    expect(result.coordinates[2]?.[1]).toBeCloseTo(via[1], 5)
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(result.coordinates)))
    expect(routes.filter((url) => url.hostname === 'restapi.amap.com')).toHaveLength(2)
  })

  it('rejects an otherwise complete Amap route exceeding 250 km', async () => {
    const end = point(60), detour: Point[] = [origin, [origin[0], origin[1] + 1.3], end]
    const { engine } = recordOnline((url) => url.hostname === 'restapi.amap.com' ? bicycles(bicyclePath(detour)) : new Response('Unavailable', { status: 403 }))
    const result = await engine.route([origin, end], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(result).toMatchObject({ coordinates: [], source: 'direct', distanceM: 0, warning: ROUTE_LEG_LIMIT_MESSAGE })
    expect(result.limitExceededM).toBeGreaterThan(250_000)
  })

  it('bounds optional crossing checks without dropping a separately mapped bicycle entrance', async () => {
    const line = Array.from({ length: 18 }, (_, i) => point(i * 13))
    const trunk = 'highway=primary oneway=yes lanes=3'
    const tags = line.slice(1).map((_, i) => i === 15 ? `${trunk} tunnel=yes cycleway:right=separate` :
      i % 2 === 1 ? `${trunk} bridge=yes` : trunk)
    const { engine, routes } = recordOnline((url) => {
      if (url.hostname !== 'restapi.amap.com') return geoJson(line, tags)
      const polyline = [url.searchParams.get('origin'), url.searchParams.get('destination')].join(';')
      return Response.json({ status: '1', count: '1', route: { paths: [{ distance: '2500', steps: [{ polyline }] }] } })
    })
    const result = await engine.route([line[0], line.at(-1)!], 'cycle-main', { amapReviewKey: 'fixture' })
    const sections = [result.review, ...(result.review?.otherSections ?? [])]
    expect(result.source).toBe('online-brouter')
    expect(sections.some((section) => section?.label.includes('独立车道'))).toBe(true)
    expect(routes.filter((url) => url.hostname === 'restapi.amap.com').length).toBeLessThanOrEqual(6)
  })

  it.each(['ridable', 'prohibited', 'missed via'] as const)('validates the custom distance route when the shortcut is %s', async (scenario) => {
    const a = point(0), via = point(12), b = point(27)
    const base: Point[] = [a, [point(4)[0], a[1] + 0.006], via, [point(17)[0], b[1] + 0.009], b]
    const short: Point[] = [a, scenario === 'missed via' ? [via[0], via[1] + 0.01] : via, b]
    const find = vi.fn(async () => ({ roads: [], toleranceM: 15 }))
    const { engine, routes, uploads } = recordOnline((u) => u.hostname === '127.0.0.1' || u.searchParams.has('nogos') ? geoJson(base) :
      geoJson(short, scenario === 'prohibited' ? 'highway=primary bridge=yes bicycle=no' : 'highway=cycleway'), { find })
    Object.assign(engine, { localRunning: true })
    const route = await engine.route([a, via, b], 'cycle-shortest')
    expect(route.coordinates).toEqual(scenario === 'ridable' ? short : base)
    expect(route.distanceM).toBe(Math.round(computeGeodesicLengthMeters(route.coordinates)))
    const publicRoutes = routes.filter(q => q.hostname === 'brouter.de')
    expect(publicRoutes.length).toBeLessThanOrEqual(6)
    expect(publicRoutes[0].searchParams.get('profile:roadplan_strategy')).toBe('0')
    for (const { searchParams: q } of publicRoutes) {
      if (q.get('profile') === distanceProfile) expect(['0', '2']).toContain(q.get('profile:roadplan_strategy'))
      else {
        expect(scenario).toBe('prohibited')
        expect(q.get('profile')).toBe(mainProfile)
      }
    }
    expect(uploads.map(({ profile }) => profile)).toEqual(scenario === 'prohibited' ? [distanceProfile, mainProfile] : [distanceProfile])
    expect(find).not.toHaveBeenCalled()
  })

  it.each([true, false])('ranks actual climbing ahead of distance only when the alternative has elevation (%s)', async (hasElevation) => {
    const a = point(0), b = point(27)
    const direct = [a, point(12), b]
    const detour: Point[] = [a, [point(12)[0], a[1] + 0.0014], b]
    const { engine, routes } = recordOnline(async (url) => {
      const alternative = url.searchParams.get('profile:roadplan_strategy') === '2' || url.searchParams.get('profile') === mainProfile
      const points = alternative ? detour : direct
      const data = await geoJson(points).json()
      if (!alternative || hasElevation) {
        data.features[0].geometry.coordinates = points.map(([lon, lat], i) => [lon, lat, !alternative && i === 1 ? 120 : 20])
      }
      return Response.json(data)
    })
    const result = await engine.route([a, b], 'cycle-low-climb')
    expect(result.coordinates.map(([x, y]) => [x, y])).toEqual(hasElevation ? detour : direct)
    expect(result.strategyEvaluation).toMatchObject({ baseline: 'distance-profile', elevationComparable: hasElevation })
    expect(result.ascentM).toBe(hasElevation ? 0 : 100)
    expect(routes).toHaveLength(3)
    expect(routes.some(url => url.searchParams.get('profile') === mainProfile)).toBe(true)
  })

  it('keeps one national road through the leg and ranks qualifying choices by geometry length', async () => {
    const a = point(0)
    const b = point(18)
    const via: Point = [point(9)[0], origin[1] + 0.0018]
    const corridor = [a, via, b]
    const { engine, routes } = recordOnline((request, points) => {
      if (request.searchParams.get('alternativeidx') === '1') return geoJson([a, via, a, via, b], 'highway=primary ref=G228')
      return points.length === 3 ? geoJson(corridor, 'highway=primary ref=G228') : geoJson([a, b], 'highway=residential')
    }, {
      find: async () => ({ roads: [{ ref: 'G228', coordinates: corridor }], toleranceM: 16 })
    })
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.parts?.[0].roadRef).toBe('G228')
    expect(result.coordinates).toEqual(corridor)
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(corridor)))
    expect(routes.filter((r) => r.searchParams.get('lonlats')?.split('|').length === 3)).toHaveLength(1)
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
    expect(routes.map((r) => r.searchParams.get('profile'))).toEqual([distanceProfile, mainProfile])
  })

  it.each([true, false])('compares a long urban-access corridor across a real ref change (rideable %s)', async (rideable) => {
    const a = point(0), b = point(1250), join = point(620)
    const inland: Point[] = [a, [a[0], a[1] + 0.48], [b[0], b[1] + 0.48], b]
    const roads = [{ ref: 'G107', coordinates: [point(11), join] }, { ref: 'G209', coordinates: [join, point(1238)] }]
    const { engine, routes } = recordOnline((request, stops) => {
      if (request.searchParams.get('profile') === mainProfile && stops.length > 2) {
        return geoJson(stops, rideable ? 'highway=primary' : 'highway=motorway')
      }
      return geoJson(inland)
    }, { find: async () => ({ roads, toleranceM: 32 }) })
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.source).toBe('online-brouter')
    const regional = routes.filter((r) => r.searchParams.get('profile') === mainProfile)
    expect(regional.length).toBeGreaterThanOrEqual(2)
    expect(regional.some((r) => r.searchParams.get('lonlats')!.split('|').length > 2)).toBe(true)
    if (rideable) {
      expect(result.distanceM).toBeLessThan(130000)
      expect(result.coordinates[0]).toEqual(a)
      expect(result.coordinates.at(-1)).toEqual(b)
    } else expect(result.coordinates).toEqual(inland)
    expect(result.parts?.every((part) => !part.roadRef)).toBe(true)
  })

  it('requires numbered road evidence toward both ends and through the interior before guiding a long leg', () => {
    const a = point(0), b = point(1300)
    const start = { ref: 'G107', coordinates: [a, point(40)] }
    const end = { ref: 'G107', coordinates: [point(1260), b] }
    expect(longNationalRoadGuides(a, b, [start])).toEqual([])
    expect(longNationalRoadGuides(a, b, [start, end])).toEqual([])
  })

  it.each([
    ['an ordinary trunk bridge', 'highway=trunk bridge=yes oneway=yes', true],
    ['a motorway', 'highway=motorway', false],
    ['a motorway ramp', 'highway=motorway_link', false],
    ['an explicitly restricted road', 'highway=trunk bicycle=no', false],
    ['wrong-way access', 'highway=trunk oneway=yes reversedirection=yes', false],
    ['missing way tags', null, false]
  ] as const)('checks %s on the online national-road rescan', async (_, tags, allowed) => {
    const a = point(0)
    const b = point(18)
    const detour: Point[] = [a, [point(9)[0], a[1] + 0.008], b]
    const { engine, routes } = recordOnline((request) => request.searchParams.get('profile') === mainProfile
      ? geoJson([a, b], tags)
      : geoJson(detour), {
      find: async () => ({ roads: [{ ref: 'G107', coordinates: [a, b] }], toleranceM: 16 })
    })
    const result = await engine.route([a, b], 'cycle-main')
    const scans = routes.filter((route) => route.searchParams.get('profile') === mainProfile)
    expect(scans.length).toBeGreaterThanOrEqual(1)
    expect(new Set(scans.map(String)).size).toBe(scans.length)
    if (!allowed && tags !== null) expect(scans.some((scan) => scan.searchParams.has('nogos'))).toBe(true)
    expect(result.coordinates).toEqual(allowed ? [a, b] : detour)
  })

  it('recovers a shorter legal national-road corridor after excluding a restricted first pass', async () => {
    const [a, b] = [0, 18].map(point)
    const inland: Point[] = [a, [point(9)[0], a[1] + 0.008], b]
    const legal: Point[] = [a, [point(9)[0], a[1] - 0.0005], b]
    const { engine, routes } = recordOnline((u) => {
      if (u.searchParams.get('profile') !== mainProfile) return geoJson(inland, 'highway=tertiary')
      return u.searchParams.has('nogos') ? geoJson(legal, 'highway=primary ref=G107') : geoJson([a, b], 'highway=trunk bicycle=no')
    }, { find: async () => ({ roads: [{ ref: 'G107', coordinates: [a, b] }], toleranceM: 16 }) })
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toEqual(legal)
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(legal)))
    expect(result.risks?.some((r) => r.access === 'prohibited')).toBe(false)
    const regional = routes.filter((u) => u.searchParams.get('profile') === mainProfile)
    expect(new Set(regional.map((u) => u.searchParams.has('nogos')))).toEqual(new Set([false, true]))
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
    expect(routes.map((r) => r.searchParams.get('profile'))).toEqual([distanceProfile, mainProfile])
    const orderedStops = points.map((pair) => pair.map((v) => v.toFixed(6)).join(',')).join('|')
    expect(routes.every((r) => r.searchParams.get('lonlats') === orderedStops)).toBe(true)
    expect(result.parts?.map(({ startIndex, endIndex, roadRef }) => [startIndex, endIndex, roadRef])).toEqual([
      [0, 2, 'G324'], [2, 3, undefined], [3, 5, 'G356']
    ])
    expect(result.distanceM).toBe(Math.round(computeGeodesicLengthMeters(points)))
  })

  it('gains a confirmed national road span without dropping any original waypoint', async () => {
    const [a, b, c, d] = [0, 12, 20, 28].map(point)
    const guide: Point = [point(6)[0], origin[1] + 0.0015]
    const points = [a, b, c, d]
    const { engine, routes } = recordOnline((request, requested) =>
      requested.length > points.length || request.searchParams.get('alternativeidx') === '1'
        ? geoJson([a, guide, b, c, d], 'highway=primary ref=G107') : geoJson(points, 'highway=residential'), {
      find: async () => ({
        roads: [{ ref: 'G107', coordinates: [a, guide, b, c, d] }],
        toleranceM: 16
      })
    })
    const result = await engine.route(points, 'cycle-main')
    expect(routes.some((r) => r.searchParams.get('lonlats')?.split('|').length === points.length + 1)).toBe(true)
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
    expect(routes.map((r) => r.searchParams.get('profile'))).toEqual([distanceProfile, mainProfile])
    expect(result.parts?.[0].roadRef).toBe('G324')
    expect(result.coordinates).toEqual(points)
    expect(result).not.toHaveProperty('auditRows')
  })

  it('places the national-road guide on the carriageway facing the route direction', async () => {
    const a = point(0)
    const b = point(30)
    const eastbound: Point[] = [a, [point(5)[0], a[1] + 0.0016], [point(25)[0], a[1] + 0.0016], b]
    const westbound: Point[] = [b, [point(25)[0], a[1] + 0.0014], [point(5)[0], a[1] + 0.0014], a]
    const { engine, routes } = recordOnline((_, points) => points.length > 2 ?
      geoJson(eastbound, 'highway=primary ref=G107 oneway=yes') : geoJson([a, b], 'highway=residential'), {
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
    expect(guided?.searchParams.get('lonlats')?.split('|')[1].split(',')[1]).toBe(eastbound[1][1].toFixed(6))
    expect(result.coordinates).toEqual(eastbound)
  })

  it.each(['cycle-shortest', 'cycle-main', 'cycle-low-climb'] as const)('retains the same snapped termini and ordered via when a shorter loop exit would change anchors in %s', async (mode) => {
    const [start, via, end] = [0, 15, 30].map(point)
    const offset = ([lon, lat]: Point, delta: number): Point => [lon, lat + delta]
    const rejoinStart = offset(start, 0.0001)
    const rejoinEnd = offset(end, 0.0001)
    const original = [
      offset(start, 0.00033), offset(point(-12), 0.002),
      rejoinStart, via, rejoinEnd, offset(point(42), 0.002), offset(end, 0.00033)
    ]
    const retried = [rejoinStart, via, rejoinEnd]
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
    const result = await engine.route([start, via, end], mode)
    expect(routes.some((route) => isEndpointRetry(
      route.searchParams.get('lonlats')!.split('|').map((pair) => pair.split(',').map(Number) as Point)
    ))).toBe(false)
    expect(result.coordinates).toEqual(original)
    expect(result.coordinates[0]).toEqual(original[0])
    expect(result.coordinates.at(-1)).toEqual(original.at(-1))
  })

  it('avoids national road map requests when private zones are enabled', async () => {
    const find = vi.fn()
    const { engine, routes } = recordOnline(undefined, { find })
    await engine.route([point(0), point(16)], 'cycle-main', undefined, undefined, [circle('private', [point(32)])])
    expect(find).not.toHaveBeenCalled()
    expect(routes.map((r) => r.searchParams.get('profile'))).toEqual([distanceProfile, mainProfile])
  })

  it('switches both modes to local custom profiles when uploads are rejected', async () => {
    const requests: URL[] = []
    vi.spyOn(network, 'fetchWithProxy').mockImplementation(async (url) => {
      const request = new URL(url)
      requests.push(request)
      if (request.pathname.includes('/profile/')) return new Response('invalid profile', { status: 400 })
      return geoJson([point(0), point(4)])
    })
    const engine = new BRouterService(engineUserData, profilesDir)
    Object.assign(engine, { localRunning: true })
    const main = await engine.route([point(0), point(4)], 'cycle-main')
    expect(main.source).toBe('local-brouter')
    expect(new Set(requests.filter((r) => r.hostname === 'brouter.de').map((r) => r.pathname))).toEqual(new Set([
      `/brouter/profile/${distanceProfile}`, `/brouter/profile/${mainProfile}`
    ]))
    expect(requests.filter((r) => r.hostname === '127.0.0.1').map((r) => r.searchParams.get('profile')))
      .toEqual(['cycling-distance', 'cycling-main-road'])
    const beforeFrontage = requests.length
    const frontage = await engine.route([point(0), point(4)], 'cycle-frontage')
    expect(requests.slice(beforeFrontage).map((r) => [r.hostname, r.searchParams.get('profile')])).toEqual([
      ['brouter.de', null], ['127.0.0.1', 'cycling-frontage-first']
    ])
    expect(frontage.source).toBe('local-brouter')
  })

  it.each([
    ['cycle-main', 79000, distanceProfile],
    ['cycle-main', 81000, distanceProfile],
    ['cycle-frontage', 101000, 'direct'],
    ['cycle-frontage', 189000, 'direct']
  ] as const)('handles a disconnected online route for %s over %i m', async (mode, spanM, expected) => {
    const { engine, routes } = recordOnline((request, points) =>
      request.searchParams.get('profile') === (mode === 'cycle-main' ? mainProfile : frontageProfile)
        ? new Response('no route', { status: 422 })
        : geoJson(points)
    )
    const end = destinationPointMeters(origin[0], origin[1], Math.PI / 2, spanM)
    const result = await engine.route([origin, end], mode)
    if (expected === 'direct') {
      expect(routes).toHaveLength(1)
      expect(result.source).toBe('direct')
      expect(result.routingIssue?.code).toBe('no-route')
    } else {
      expect(routes.map((r) => r.searchParams.get('profile'))).toEqual([expected, mainProfile])
      expect(result.parts?.[0].profile).toBe('cycling-distance')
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

  it('keeps the complete unmarked overpass geometry across routing chunks without requiring review for length alone', async () => {
    const { engine, routes } = recordOnline((_, points) =>
      points.length > 3 ? new Response('no route', { status: 422 }) : geoJson(points, 'bridge=yes highway=primary'))
    const result = await engine.route([point(0), point(2), point(4), point(8)], 'cycle-main')
    expect(routes.slice(0, 3).map((route) => route.searchParams.get('lonlats')?.split('|').length)).toEqual([4, 3, 2])
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toHaveLength(4)
    expect(result.risks).toEqual([])
  })

  it.each(['cycle-main', 'cycle-frontage', 'cycle-low-climb', 'cycle-shortest'] as const)('reroutes around an explicitly closed carriageway in %s', async (mode) => {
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
    const { engine } = recordOnline((request, points) => {
      const frontage = request.searchParams.get('profile') === frontageProfile
      return frontage && request.searchParams.has('nogos') ? geoJson(detour) : geoJson(points, 'bridge=yes highway=trunk bicycle=no')
    })
    const result = await engine.route([a, b], 'cycle-main')
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toEqual(detour)
    expect(result.warning).toContain('已绕开禁骑路段')
    expect(result.parts?.every((part) => part.profile === 'cycling-frontage-first')).toBe(true)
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
    if (tags && source === 'direct') {
      expect(result.coordinates).toEqual([])
      expect(result.routingIssue?.code).toBe('blocked-crossing')
    }
  })

  it('rejects the officially closed Xiang’an bridge even if the provider marks it bicycle=yes', async () => {
    const points = structureClosures.find((closure) => closure.id === 'XM01')!.axes[1].slice(2, 17)
      .map(([lon, lat]): Point => [lon, lat])
    const { engine, routes } = recordOnline(() => geoJson(points, 'highway=trunk bridge=yes bicycle=yes'))
    const result = await engine.route([points[0], points.at(-1)!], 'cycle-main')
    expect(result.source).toBe('direct')
    expect(result.warning).toContain('翔安大桥机动车主线禁止骑行')
    expect(result.risks?.some((risk) => risk.access === 'prohibited')).toBe(true)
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

  it('keeps all stops on the local engine when privacy zones overlap', async () => {
    const { engine, routes, uploads } = recordOnline()
    Object.assign(engine, { localRunning: true })
    const protectedGate = point(4)
    const outer = { ...circle('zone-a', [point(0)]), exitGates: [protectedGate] }
    const overlap = circle('zone-b', [protectedGate], 180)
    const result = await engine.route([point(0), point(10)], 'cycle-main', undefined, undefined, [outer, overlap])
    expect(routes.length).toBeGreaterThan(0)
    expect(routes.every(({ hostname }) => hostname === '127.0.0.1')).toBe(true)
    expect(uploads).toHaveLength(0)
    expect(result.source).toBe('local-brouter')
    expect(result.coordinates[0]).toEqual(point(0))
  })

  it('does not send the exact center of an avoid point inside a privacy zone', async () => {
    const { engine, routes } = recordOnline()
    const [lon, lat] = [point(5)[0], point(5)[1] + 0.005]
    await engine.route(
      [point(0), point(10)], 'cycle-main', { nogos: [{ id: 'private-avoid', lon, lat, radiusM: 120 }] },
      undefined, [circle('private-avoid', [[lon, lat]])]
    )
    expect(routes[0].searchParams.get('nogos') ?? '').not.toContain(lon.toFixed(6) + ',' + lat.toFixed(6))
  })

  it('preserves an interior private via locally without sending its exact coordinates', async () => {
    const { engine, routes, uploads } = recordOnline()
    Object.assign(engine, { localRunning: true })
    const points = [point(0), point(5), point(10)]
    const result = await engine.route(points, 'cycle-main', undefined, undefined, [circle('via', [points[1]], 100)])
    expect(routes.length).toBeGreaterThan(0)
    expect(routes.every(({ hostname }) => hostname === '127.0.0.1')).toBe(true)
    expect(uploads).toHaveLength(0)
    expect(result.coordinates).toContainEqual(points[1])
    expect(result.source).toBe('local-brouter')
  })

  it('keeps route coordinates local while privacy settings are unavailable', async () => {
    const { engine, routes } = recordOnline()
    const result = await engine.route([point(0), point(10)], 'cycle-main', undefined, undefined, null)
    expect(routes).toHaveLength(0)
    expect(result.source).toBe('direct')
    expect(result.routingIssue?.code).toBe('unavailable')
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
    expect(routes).toHaveLength(1)
    expect(result.source).toBe('direct')
  })

  it('reports a displaced waypoint and finds the exact visit after an earlier pass nearby', async () => {
    const [a, b, c, d, e] = [0, 5, 15, 22, 30].map(point)
    const offset: Point = [b[0], b[1] - 0.00112]
    const route = [a, b, [c[0], c[1] + 0.0012] as Point, d, c, e]
    const { engine } = recordOnline(() => geoJson(route))
    const result = await engine.route([a, offset, c, e], 'cycle-main')
    expect(result.source).toBe('online-brouter')
    expect(result.warning).toContain('第 2 个路线点吸附到约 124 米外的可骑道路')
  })

  it.each([false, true])('snaps an off-road point once and freezes the road point for a second strategy (interior: %s)', async (interior) => {
    const [a, b, c] = [0, 10, 20].map(point)
    const offRoad: Point = [b[0], b[1] + 0.009]
    const original = interior ? [a, offRoad, c] : [a, offRoad]
    const road = interior ? [a, b, c] : [a, point(5), b]
    const { engine, routes } = recordOnline(async (url) => {
      const json = await geoJson(road).json()
      json.features[0].properties['track-length'] = Math.round(computeGeodesicLengthMeters(road))
      json.features.push(...original.map((coordinates) => ({ type: 'Feature', properties: { type: 'via' },
        geometry: { type: 'Point', coordinates } })))
      return Response.json(json)
    })
    const result = await engine.route(original, 'cycle-main')
    const offset = Math.round(computeGeodesicLengthMeters([b, offRoad]))
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toEqual(road)
    const reported = result.warning?.match(/第 2 个路线点吸附到约 (\d+) 米外的可骑道路/)
    expect(Math.abs(Number(reported?.[1]) - offset)).toBeLessThanOrEqual(1)
    expect(routes).toHaveLength(2)
    expect(routes[0].searchParams.get('exportWaypoints')).toBe('1')
    expect(routes[0].searchParams.get('profile:add_beeline')).toBe('0')
    const sent = routes.map((u) => u.searchParams.get('lonlats')!.split('|'))
    expect(sent[0][1]).toBe(offRoad.map((v) => v.toFixed(6)).join(','))
    expect(sent[1][1]).toBe(b.map((v) => v.toFixed(6)).join(','))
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

  it('starts a queued short leg after the long legs release their slots', async () => {
    let release = () => {}
    const unblock = new Promise<void>((resolve) => { release = resolve })
    const { engine, routes } = recordOnline(async (_, points) => {
      if (points[1][0] - points[0][0] > 1) await unblock
      return geoJson(points)
    })
    const long = [
      engine.route([point(0), point(1800)], 'cycle-shortest', 'queued-long-a'),
      engine.route([point(10), point(1810)], 'cycle-shortest', 'queued-long-b')
    ]
    let short: Promise<SingleRouteResult> | undefined
    try {
      await vi.waitFor(() => expect(routes).toHaveLength(2))
      short = engine.route([point(8), point(15)], 'cycle-shortest', 'queued-short')
      await new Promise((resolve) => setTimeout(resolve, 85))
      expect(routes).toHaveLength(2)
    } finally {
      release()
      await Promise.all(long)
    }
    expect((await short)?.source).toBe('online-brouter')
    expect(routes).toHaveLength(3)
  })

  it.each(['response body', 'fetch ignores cancellation'] as const)(
    'releases a stalled leg and returns a retryable draft at the deadline when %s stalls', async (stage) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === onlineDeadlines(false, 0).route ? 30 : ms))
    const { engine } = recordOnline((_, points, init) => {
      if (points[0][0] !== point(0)[0]) return geoJson(points)
      if (stage === 'fetch ignores cancellation') return new Promise<Response>(() => {})
      return new Response(new ReadableStream({ start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true })
      } }))
    })
    const stalled = [point(0), point(5), point(10)]
    const [first, second] = await Promise.all([
      engine.route(stalled, 'cycle-main', 'stalled'),
      engine.route([point(10), point(16)], 'cycle-main', 'other')
    ])
    expect(first).toMatchObject({ source: 'direct', transientFailure: true, coordinates: stalled })
    expect(first.aborted).toBeUndefined()
    expect(second.source).toBe('online-brouter')
    Object.assign(engine, { localRunning: true })
    const next = await engine.route([point(16), point(22)], 'cycle-main')
    expect(next.source).toBe('local-brouter')
  })

  it('preserves an ordinary overpass when the advisory lookup reaches the deadline', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === 26_000 ? 100 : ms))
    const original = [point(0), point(12), point(33), point(52)]
    const { engine, routes } = recordOnline((url) => url.hostname === 'restapi.amap.com'
      ? new Promise<Response>(() => {})
      : geoJson(original, ['highway=primary oneway=yes lanes=3', 'highway=primary bridge=yes oneway=yes lanes=3', 'highway=primary']))
    const result = await engine.route([original[0], original.at(-1)!], 'cycle-main', { amapReviewKey: 'fixture' })
    expect(routes.some((url) => url.hostname === 'restapi.amap.com')).toBe(true)
    expect(result.source).toBe('online-brouter')
    expect(result.coordinates).toEqual(original)
    expect(result.risks?.some((risk) => risk.access)).toBeFalsy()
  })

  it('keeps the ordinary road when one advisory detour is recorded and the next crossing times out', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === 26_000 ? 180 : ms))
    const line = [0,15,30,60,75,90].map(point), trunk = 'highway=primary oneway=yes lanes=3'
    const { engine } = recordOnline((url) => {
      if (url.hostname !== 'restapi.amap.com') return geoJson(line, [trunk,trunk + ' bridge=yes',trunk,trunk + ' bridge=yes',trunk])
      const [a, b] = ['origin','destination'].map((key) =>
        gcj02ToWgs84Coord(url.searchParams.get(key)!.split(',').map(Number) as Point) as Point)
      if (a[0] > line[2][0]) return new Promise<Response>(() => {})
      const away = [a, [a[0],a[1]+0.02], [b[0],b[1]+0.02], b] as Point[]
      return Response.json({ status: '1', count:'1', route:{ paths:[{ distance:Math.round(computeGeodesicLengthMeters(away)),
        steps:[{polyline:away.map((p) => wgs84ToGcj02Coord(p).slice(0,2).join(',')).join(';')}] }] } })
    })
    const result = await engine.route([line[0],line.at(-1)!],'cycle-main',{ amapReviewKey:'fixture' })
    expect(result).toMatchObject({ source:'online-brouter', coordinates:line })
    expect([result.review,...(result.review?.otherSections ?? [])].some((r) => r?.amapCheck?.status === 'detour')).toBe(true)
    expect(result.risks?.some((risk) => risk.access)).toBeFalsy()
  })

  it('retains a cancelled Java request’s slot until the worker actually finishes', async () => {
    const gates: Array<() => void> = []
    const { engine, routes } = recordOnline((_, points) => new Promise((resolve) => {
      gates.push(() => resolve(geoJson(points)))
    }))
    ;(engine as unknown as { localRunning: boolean }).localRunning = true
    const first = engine.route([point(0), point(5)], 'cycle-shortest', { requestKey: 'old', onlineFallback: 'never' })
    const second = engine.route([point(5), point(12)], 'cycle-shortest', { requestKey: 'other', onlineFallback: 'never' })
    await vi.waitFor(() => expect(routes).toHaveLength(2))
    engine.cancelRoute('old')
    expect((await first).aborted).toBe(true)
    const replacement = engine.route([point(0), point(6)], 'cycle-shortest', { requestKey: 'replacement', onlineFallback: 'never' })
    expect(routes).toHaveLength(2)
    gates[0]()
    await vi.waitFor(() => expect(routes).toHaveLength(3))
    gates.slice(1).forEach((finish) => finish())
    expect((await second).source).toBe('local-brouter')
    expect((await replacement).source).toBe('local-brouter')
  })
})

describe('planner state under rapid edits', () => {
  it('can retry a failed segment after three rapid additions without disturbing its neighbours', async () => {
    const responses = [deferredRoute(), deferredRoute()]
    let request = 0
    const store = bindStore((points) => {
      if (request === 1) {
        request++
        return Promise.reject(new Error('routing service disconnected'))
      }
      return responses[request++ === 0 ? 0 : 1].response
    })
    await store.addWaypoint(...point(0))
    const additions = [4, 8, 12].map((i) => store.addWaypoint(...point(i)))
    responses[1].settle(roadResult([point(8), point(12)]))
    responses[0].settle(roadResult([point(0), point(4)]))
    await Promise.all(additions)
    const before = useAppStore.getState()
    expect(before.waypoints).toHaveLength(4)
    expect(before.legs.map((leg) => !!leg.isDirectFallback)).toEqual([false, true, false])
    expect(before.legs.some((leg) => leg.isPending)).toBe(false)
    expect(before.isRouting).toBe(false)
    const retry = vi.fn(async (points: Point[]) => roadResult(points))
    bindStore(retry)
    await before.retryLeg(before.legs[1].id)
    const after = useAppStore.getState()
    expect(retry).toHaveBeenCalledTimes(1)
    expect(after.legs[1].coordinates).toEqual(roadResult([point(4), point(8)]).coordinates)
    expect(after.legs[0]).toBe(before.legs[0])
    expect(after.legs[2]).toBe(before.legs[2])
  })

  it('cancels only superseded segments when the middle point is moved during its initial calculation', async () => {
    const release: Array<() => void> = []
    const pending = new Map<string, () => void>()
    const cancelRoute = vi.fn(async (key?: string) => { if (key) pending.get(key)?.() })
    vi.stubGlobal('window', { roadplan: { cancelRoute, computeRoute: (points: Point[], _mode: string, key: string | { requestKey: string }) =>
      new Promise<SingleRouteResult>((resolve) => {
        pending.set(typeof key === 'string' ? key : key.requestKey, () => resolve({ ...roadResult(points), aborted: true }))
        release.push(() => resolve(roadResult(points)))
      }) } })
    const store = useAppStore.getState()
    await store.addWaypoint(...point(0))
    const previous = [4, 8, 12].map((i) => store.addWaypoint(...point(i)))
    const originalKeys = [...pending.keys()]
    const moved: Point = [point(4)[0], origin[1] + 0.0008]
    const current = store.moveWaypoint(1, ...moved)
    expect(cancelRoute.mock.calls.flat()).toEqual(originalKeys.slice(0, 2))
    release.slice(2).forEach((done) => done())
    await Promise.all([...previous, current])
    const final = useAppStore.getState()
    expect(final.isRouting).toBe(false)
    expect(final.legs.map((leg) => leg.coordinates.at(-1))).toEqual([moved, point(8), point(12)])
    expect(final.legs.every((leg) => !leg.isPending && !leg.isDirectFallback)).toBe(true)
  })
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
    await Promise.all([...dragging, store.setCyclingStrategy('cycle-low-climb')])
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
    await calculation
    expect(useAppStore.getState().legs[0].isPending).toBe(true)
    pending.settle(roadResult([point(0), point(5)]))
    await vi.waitFor(() => expect(useAppStore.getState().isRouting).toBe(false))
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
