import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import * as net from '../main/routing/net-fetch'
import { computeGeodesicLengthMeters } from '../shared/geo'
import { DEG_TO_RAD, EARTH_RADIUS_M } from '../shared/geodesic'

type Point = [number, number]
const degree = EARTH_RADIUS_M * DEG_TO_RAD
const p = (x: number, y = 0): Point => [10 + x / degree, y / degree]
const start = p(0), fork = p(115412), tip = p(115412, 22018.895), end = p(232879)
const detour = [start, fork, tip, fork, end]
const restored = [start, fork, p(180000), end]
const format = (pins: Point[]) => pins.map(([x, y]) => x.toFixed(6) + ',' + y.toFixed(6)).join('|')
const drag = { onlineFallback: 'never', dragEdit: true } as const

function localGraph(geometry: (pins: string) => Point[]) {
  const service = new BRouterService('drag-cleanup-fixture', 'resources/profiles')
  Object.assign(service, { localRunning: true })
  const requests: URL[] = []
  vi.spyOn(net, 'fetchWithProxy').mockImplementation(async url => {
    const query = new URL(url)
    requests.push(query)
    const road = geometry(query.searchParams.get('lonlats')!)
    const messages = [[], ...road.slice(1).map(([x, y], i) => [
      Math.round(x * 1e6), Math.round(y * 1e6), 30, computeGeodesicLengthMeters([road[i], [x, y]]),
      0, 0, 0, 0, 0, 'highway=secondary bicycle=yes'
    ])]
    return Response.json({ type: 'FeatureCollection', features: [{
      type: 'Feature', properties: { messages },
      geometry: { type: 'LineString', coordinates: road.map(([x, y]) => [x, y, 30]) }
    }] })
  })
  return { service, requests, chains: () => requests.map(url => url.searchParams.get('lonlats')) }
}

afterEach(() => vi.restoreAllMocks())

describe('formal drag cleanup before the 250 km cap', () => {
  it('never accepts a distant dynamic snap to the old road in place of a hidden drag point', async () => {
    const service = new BRouterService('drag-cleanup-fixture', 'resources/profiles')
    Object.assign(service, { localRunning: true })
    const pins = [start, p(115412, 1500), end]
    const road = [start, fork, end]
    vi.spyOn(net, 'fetchWithProxy').mockImplementation(async () => Response.json({ features: [
      { type: 'Feature', geometry: { type: 'LineString', coordinates: road.map(([x, y]) => [x, y, 30]) },
        properties: { 'track-length': computeGeodesicLengthMeters(road),
          messages: [[], [Math.round(end[0] * 1e6), 0, 30, 232879, 0, 0, 0, 0, 0, 'highway=secondary bicycle=yes']] } },
      ...pins.map(coordinates => ({ type: 'Feature', geometry: { type: 'Point', coordinates }, properties: { type: 'via' } }))
    ] }))
    const manual = await service.route(pins, 'cycle-shortest', drag)
    expect(manual.source).toBe('local-brouter')
    expect(Number(manual.warning?.match(/约 (\d+) 米/)?.[1])).toBeCloseTo(1500, -1)
    const shape = await service.route(pins, 'cycle-shortest', { ...drag, shapeIndices: [0] })
    expect(shape).toMatchObject({ source: 'direct', coordinates: [], routingIssue: { code: 'no-nearby-road', stop: 2 } })
  })

  it.each(['cycle-shortest', 'cycle-main', 'cycle-low-climb'] as const)(
    're-solves 276.92 km as 232.88 km in %s even when the drag chain itself exceeds 250 km', async mode => {
      const pins = [start, fork, tip, end]
      expect(computeGeodesicLengthMeters(pins)).toBeGreaterThan(250000)
      expect(computeGeodesicLengthMeters(detour)).toBeCloseTo(276916.79, 2)
      const { service, chains, requests } = localGraph(chain => chain === format(pins) ? detour : restored)
      const result = await service.route(pins, mode, { ...drag, shapeIndices: [0, 1] })
      expect(result, result.warning).toMatchObject({ source: 'local-brouter', distanceM: 232879, removedShapeIndices: [1] })
      expect(result.coordinates).toEqual(restored.map(point => [...point, 30]))
      expect(result.limitExceededM).toBeUndefined()
      expect(result.retraceExtraM).toBeCloseTo(44037.79, 2)
      expect([...new Set(chains())]).toEqual([format(pins), format([start, fork, end])])
      expect(requests.every(url => url.hostname === '127.0.0.1')).toBe(true)
    })

  it('retains explicit intermediate stops around a removable shape point', async () => {
    const stop = p(117412)
    const pins = [start, fork, tip, stop, end]
    const { service, chains } = localGraph(chain => chain === format(pins)
      ? [start, fork, tip, fork, stop, end] : [start, fork, stop, end])
    const result = await service.route(pins, 'cycle-shortest', { ...drag, shapeIndices: [1] })
    expect(result.removedShapeIndices).toEqual([1])
    expect(chains()).toEqual([format(pins), format([start, fork, stop, end])])
  })

  it('checks the road limit again on the fresh solve without retrying a second time', async () => {
    const pins = [start, fork, tip, end]
    const road = [start, fork, p(115412, 21560), p(232879, 21560), end]
    const { service, chains } = localGraph(chain => chain === format(pins) ? detour : road)
    const result = await service.route(pins, 'cycle-shortest', { ...drag, shapeIndices: [0, 1] })
    expect(result).toMatchObject({ removedShapeIndices: [1], limitKind: 'routed', coordinates: [],
      limitExceededM: Math.round(computeGeodesicLengthMeters(road)) })
    const cleaned = format([start, fork, end])
    expect(chains()).toEqual([format(pins), cleaned, cleaned, cleaned])
  })

  it('leaves a deliberate return at a mandatory stop intact, with the routed limit still enforced', async () => {
    const pins = [start, fork, tip, end]
    const { service, chains } = localGraph(() => detour)
    const result = await service.route(pins, 'cycle-shortest', { ...drag, shapeIndices: [0] })
    expect(result).toMatchObject({ limitKind: 'routed', limitExceededM: 276917, coordinates: [] })
    expect(result.removedShapeIndices).toBeUndefined()
    expect(chains()).toEqual([format(pins)])
  })

  it('rejects a genuine 276 km detour with no backtracking and uses the actual road distance', async () => {
    const turn = p(0, 21560)
    const road = [start, turn, p(232879, 21560), end]
    const { service, chains } = localGraph(() => road)
    const result = await service.route([start, turn, end], 'cycle-shortest', { ...drag, shapeIndices: [0] })
    expect(result).toMatchObject({ limitKind: 'routed', coordinates: [], limitExceededM: Math.round(computeGeodesicLengthMeters(road)) })
    expect(result.retraceExtraM).toBeUndefined()
    expect(chains()).toHaveLength(1)
  })

  it('rejects the mandatory lower bound before contacting either solver', async () => {
    const pins = [start, p(50_000), fork, tip, end]
    const { service, requests } = localGraph(() => detour)
    const result = await service.route(pins, 'cycle-main', { dragEdit: true, shapeIndices: [0] })
    expect(result).toMatchObject({ limitKind: 'mandatory', coordinates: [] })
    expect(result.limitExceededM).toBeCloseTo(computeGeodesicLengthMeters([start, fork, tip, end]), 2)
    expect(requests).toHaveLength(0)
  })
})
