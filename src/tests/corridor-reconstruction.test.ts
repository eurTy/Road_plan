import { describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { divergentRuns, graphGuide } from '../main/routing/corridor-reconstruction'
import { canReconstructCorridor } from '../shared/route-choices'
import { computeGeodesicLengthMeters } from '../shared/geo'
import type { Coord, CorridorRequest, RouteGeometry, RouteRiskSegment } from '../shared/types'

const start: [number, number] = [10, 48], end: [number, number] = [10.04, 48]
const target: Coord[] = [start, [10.01, 48.006], [10.03, 48.006], end]
const road: Coord[] = [[10.01, 48.00603, 50], [10.03, 48.00603, 55]]
const row = { tags: 'highway=primary lanes=2', slice: road, distM: 1488 }
const original: Coord[] = [[...start, 50], [10.02, 48, 56], [...end, 55]]
const geometry = (coordinates: Coord[]): RouteGeometry => ({
  coordinates, distanceM: Math.round(computeGeodesicLengthMeters(coordinates)), ascentM: 5, descentM: 0
})
const request = (): CorridorRequest => ({
  requestKey: 'corridor:test', waypoints: [start, end], nogos: [], prohibitions: [], reference: geometry(original),
  choice: { id: 'provider', section: 0, source: 'amap', reviewOnly: true, anchor: start,
    path: { ...geometry(target), auditIncomplete: true } }
})
const graph = (coordinates: Coord[]) => ({
  ...geometry(coordinates), parts: [{ source: 'local-brouter' as const, startIndex: 0, endIndex: coordinates.length - 1 }],
  source: 'local-brouter' as const, auditRows: [row]
})
const solved = [original[0], ...road, original.at(-1)!]

function fixture() {
  const service = new BRouterService('', 'resources/profiles')
  Object.assign(service, { localRunning: true })
  const solve = vi.spyOn(service as any, 'routeWithChunking').mockResolvedValueOnce(graph(road)).mockResolvedValue(graph(solved))
  return { service, solve }
}

describe('manual corridor proof', () => {
  it('uses the graph, not the reference samples, and requires agreement in the direction of travel', () => {
    const window = divergentRuns(target, original).windows[0]
    const pick = (tags: string, slice = road) => graphGuide(target, window, [{ ...row, tags, slice }], () => false)
    expect(pick(row.tags)?.point[1]).toBe(48.00603)
    expect(pick(row.tags, [...road].reverse())).toBeUndefined()
    expect(pick(row.tags, [[10.01, 48.0063], [10.03, 48.0063]])).toBeUndefined()
    for (const tag of ['bridge=yes', 'tunnel=yes', 'layer=1', 'junction=roundabout', 'motorroad=yes', 'bicycle=no',
      'lanes=3', 'maxspeed=80']) expect(pick('highway=primary ' + tag)).toBeUndefined()
    expect(graphGuide(target, window, [row], () => true)).toBeUndefined()
  })

  it('uses continuous short edges but never treats a ramp, a blocked lane or the opposite direction as a guide', () => {
    const window = divergentRuns(target, original).windows[0]
    const dense = Array.from({ length: 17 }, (_, i): Coord => [10.019 + i * .000125, 48.00603, 51])
    const pick = (tags: string, slice = dense) => graphGuide(target, window, [{ ...row, tags, slice }], () => false)
    expect(pick('highway=residential')).toBeDefined()
    expect(pick('highway=unclassified')).toBeDefined()
    expect(pick('highway=unclassified', dense.slice(0, 4))).toBeUndefined()
    expect(pick('highway=unclassified', [...dense].reverse())).toBeUndefined()
    const offset = dense.map(([x]): Coord => [x, 48.00611, 51])
    expect(pick('highway=primary lanes=4 cycleway=track', offset)).toBeDefined()
    for (const tags of ['highway=primary lanes=4', 'highway=primary_link cycleway=track',
      'highway=residential bicycle=no cycleway=lane', 'highway=primary lanes=4 cycleway=separate']) {
      expect(pick(tags, offset)).toBeUndefined()
    }
  })

  it('joins adjacent short audit rows only with continuous, same-road and same-direction evidence', () => {
    const window = divergentRuns(target, original).windows[0]
    const a: Coord = [10.0195, 48.00603, 51], b: Coord = [10.02, 48.00603, 51], c: Coord = [10.0205, 48.00603, 51]
    const first = { ...row, slice: [a, b] }, second = { ...row, slice: [b, c] }
    const pick = (rows: Parameters<typeof graphGuide>[2]) => graphGuide(target, window, rows, () => false)
    expect(pick([first])).toBeUndefined()
    expect(pick([first, second])?.point[1]).toBeCloseTo(48.00603)
    expect(first.slice).toEqual([a, b])
    expect(pick([first, null, second])).toBeUndefined()
    for (const unsafe of [{ tags: 'highway=secondary' }, { tags: row.tags + ' tunnel=yes' },
      { tags: row.tags + ' bicycle=no' }, { nodeTags: 'barrier=gate' }, { gradeUnknown: true as const },
      { slice: [b, a] }, { slice: [[10.0201, 48.00603, 51] as Coord, c] },
      { slice: [[b[0], b[1], 63] as Coord, c] }]) {
      expect(pick([first, { ...second, ...unsafe }])).toBeUndefined()
    }
  })

  it('does not offer blocked, oversized or already audited lines', () => {
    const { choice } = request()
    expect(canReconstructCorridor(choice)).toBe(true)
    choice.reviewOnly = false
    expect(canReconstructCorridor(choice)).toBe(true)
    expect(canReconstructCorridor({ ...choice, source: 'brouter' })).toBe(false)
    expect(canReconstructCorridor({ ...choice, providerTrip: { amapUrl: '', reportedDistanceM: 250001 } })).toBe(false)
    for (const code of ['blocked-ferry', 'blocked-crossing'] as const) {
      expect(canReconstructCorridor({ ...choice, path: { ...choice.path, routingIssue: { code } } })).toBe(false)
    }
    expect(canReconstructCorridor({ ...choice, path: geometry(target) })).toBe(false)
  })

  it('keeps the two original stops, graph Z and review requirements, even for a review-only input', async () => {
    const { service, solve } = fixture()
    const input = request()
    const risk: RouteRiskSegment = { kind: 'bridge', label: '待核', access: 'unverified', requiresExportReview: true,
      distanceM: 1450, coordinates: road }
    solve.mockResolvedValue({ ...graph(solved), risks: [risk] })
    vi.spyOn(service as any, 'resolveStructureAccess').mockResolvedValue({ ...graph(solved), risks: [risk] })
    vi.spyOn(service as any, 'applyLocalReviews').mockResolvedValue({ ...graph(solved), risks: [risk] })
    const result = await service.reconstructCorridor(input, [])
    expect(solve).toHaveBeenCalledTimes(2)
    const pins = solve.mock.calls[1][0]
    expect(pins).toEqual([start, [expect.closeTo(10.02), 48.00603], end])
    expect(solve.mock.calls[1][4]).toMatchObject({ strictBikeAccess: true, phase: 'first', nogos: [], onlineAllowed: false })
    if ('error' in result) throw new Error(result.error)
    expect(result.alternative).toMatchObject({ source: 'brouter', reconstructedFrom: 'provider', path: { coordinates: solved } })
    expect(result.alternative.path.risks?.filter(r => r.access === 'unverified' && r.requiresExportReview)).toHaveLength(1)
    expect(input.choice.reviewOnly).toBe(true)
  })

  it('does not issue a probe when privacy cannot be read, an edge crosses a zone, or the paths coincide', async () => {
    const { service, solve } = fixture()
    const input = request()
    expect(await service.reconstructCorridor(input, null)).toMatchObject({ error: expect.stringContaining('隐私') })
    expect(await service.reconstructCorridor(input, [{ zoneId: 'z', enabled: true, name: 'z', shapeType: 'circle',
      radiusM: 65, coordinates: [[10.02, 48.006]], exitGates: [], createdAt: '' }])).toHaveProperty('error')
    expect(await service.reconstructCorridor({ ...input, reference: geometry(target) }, [])).toHaveProperty('error')
    expect(solve).not.toHaveBeenCalled()
  })

  it('retains hidden stops on both sides of the guide and never imports missing height from 2D endpoints', async () => {
    const { service, solve } = fixture()
    const input = request()
    const before: [number, number] = [10.002, 48], after: [number, number] = [10.038, 48]
    input.waypoints = [start, before, after, end]
    input.reference = geometry([start, before, after, end])
    input.choice.path.coordinates = [start, before, ...target.slice(1, -1), after, end]
    input.nogos = [{ id: 'outside', lon: 10.02, lat: 48.05, radiusM: 100 }]
    const line = [original[0], [...before, 51], ...road, [...after, 54], original.at(-1)!] as Coord[]
    solve.mockResolvedValue(graph(line))
    const result = await service.reconstructCorridor(input, [])
    expect(solve.mock.calls[1][0]).toEqual([start, before, [expect.closeTo(10.02), 48.00603], after, end])
    expect(solve.mock.calls[1][4]).toMatchObject({ nogos: input.nogos })
    if ('error' in result) throw new Error(result.error)
    expect(result.alternative.path.coordinates).toEqual(line)
  })

  it.each(['no Z', 'grade', 'gap', 'limit', 'ferry', 'access', 'mismatch', 'avoid', 'missing audit'])('rejects %s', async fail => {
    const { service, solve } = fixture()
    const input = request()
    const line = graph(solved)
    if (fail === 'avoid') input.nogos = [{ id: 'a', lon: road[0][0], lat: road[0][1], radiusM: 22 }]
    const bad = {
      'no Z': { coordinates: [solved[0], [road[0][0], road[0][1]], ...solved.slice(2)] },
      grade: { parts: [{ ...line.parts[0], gradeUnknown: true }] },
      gap: { parts: [{ ...line.parts[0], source: 'direct' }] },
      limit: { distanceM: 250001 },
      ferry: { routingIssue: { code: 'blocked-ferry' } },
      access: { risks: [{ access: 'prohibited', kind: 'bridge', coordinates: road }] },
      mismatch: { coordinates: original }, avoid: {}, 'missing audit': { accessDataMissing: true }
    }[fail]
    solve.mockResolvedValue({ ...line, ...bad })
    expect(await service.reconstructCorridor(input, [])).toHaveProperty('error')
  })

  it('stops a running graph probe and releases its independent reservation', async () => {
    const { service, solve } = fixture()
    const release = vi.fn(async () => {})
    Object.assign(service, { tiles: { reserve: () => ({ release }), has: async () => true } })
    solve.mockReset().mockImplementation((_p, _mode, signal) => new Promise((_, reject) =>
      (signal as AbortSignal).addEventListener('abort', () => reject(Error('stop')))))
    const input = request()
    const pending = service.reconstructCorridor(input, [])
    await vi.waitFor(() => expect(solve).toHaveBeenCalledTimes(1))
    service.cancelRoute(input.requestKey)
    expect(await pending).toEqual({ error: '试算已取消' })
    expect(release).toHaveBeenCalledTimes(1)
  })
})
