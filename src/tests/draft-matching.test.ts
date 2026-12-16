import { describe, expect, it, vi } from 'vitest'
import { generateDraftCandidates, sampleAnchors } from '../main/routing/draft-generator'
import { computeGeodesicLengthMeters } from '../shared/geo'
import type { Coord, FootprintSegment, ParsedTrack, PrivacyZone, RouteResult } from '../shared/types'

type Point = [number, number]
const track = (subTracks: Point[][]) => ({
  fileName: 'ride.gpx', fileSha256: 'test',
  subTracks: subTracks.map(fixes => fixes.map(([lon, lat]) => ({ lon, lat })))
} as ParsedTrack)
const solved = (coordinates: Coord[]): RouteResult => ({
  coordinates, distanceM: computeGeodesicLengthMeters(coordinates), source: 'local-brouter', ascentM: 0, descentM: 0
})
function fixture() {
  const segments: FootprintSegment[] = []
  const store = {
    listSegments: () => segments, listRecords: () => [], isGeometryWithdrawn: vi.fn(() => false),
    upsertSegment: (item: FootprintSegment) => segments.push(item)
  }
  const route = vi.fn(async (points: Point[]) => solved(points))
  const generate = (parts: Point[][], zones: PrivacyZone[] | null = []) =>
    generateDraftCandidates(store as unknown as Parameters<typeof generateDraftCandidates>[0], { route }, track(parts), zones)
  return { generate, store, route }
}

describe('adaptive footprint matching', () => {
  it('keeps significant bends, in order, within the observation budget', () => {
    const fixes: Point[] = [[0, 0], [.01, 0], [.01, .002], [.013, .002], [.013, 0], [.02, 0]]
    expect(sampleAnchors(fixes)).toEqual(fixes)
    const dense = Array.from({ length: 2000 }, (_, i): Point => [i * .0002, Math.sin(i * .1) / 1000])
    const anchors = sampleAnchors(dense)
    expect(anchors.length).toBeLessThanOrEqual(48)
    expect(anchors.every((a, i) => !i || a[0] > anchors[i - 1][0])).toBe(true)
  })
  it('matches over 250 km in bounded requests without bridging a timer stop or producing duplicate drafts', async () => {
    const { generate, route } = fixture()
    const long = Array.from({ length: 280 }, (_, i): Point => [100 + .01 * i, 10])
    const parts: Point[][] = [long, [[104, 10], [104.01, 10]]]
    const { createdDrafts } = await generate(parts)
    expect(createdDrafts).toHaveLength(2)
    expect(route.mock.calls.length).toBeGreaterThan(3)
    for (const [points] of route.mock.calls) {
      expect(computeGeodesicLengthMeters(points)).toBeLessThanOrEqual(80001)
      expect(points.length).toBeLessThanOrEqual(48)
    }
    expect(createdDrafts[0].lengthM).toBeGreaterThan(250000)
    expect(createdDrafts[0].coordinates.length).toBeLessThan(long.length)
    expect(createdDrafts[0].coordinates.at(-1)).toEqual(long.at(-1))
    expect(createdDrafts[1].coordinates[0]).toEqual(parts[1][0])
    expect((await generate(parts)).createdDrafts).toEqual([])
  })
  it('preserves the raw track when the solved road cuts off a long bend or makes an extra detour', async () => {
    const { generate, route } = fixture()
    const points: Point[] = [[110, 20], [110.01, 20.003], [110.02, 20]]
    route.mockResolvedValueOnce(solved([points[0], points[2]]))
    const { createdDrafts } = await generate([points])
    expect(createdDrafts[0]).toMatchObject({ status: 'draft', passes: 0, coordinates: points })
    expect(createdDrafts[0].notes).toContain('保留原轨迹')
  })
  it.each([.0092, .0115])('rejects a displaced endpoint at %f beyond the last 250 m sample', async terminal => {
    const { generate, route } = fixture()
    const points: Point[] = [[0, 0], [.01035, 0]]
    route.mockResolvedValueOnce(solved([[0, 0], [terminal, 0]]))
    const { createdDrafts } = await generate([points])
    expect(createdDrafts[0]).toMatchObject({ coordinates: points, roadRole: 'unknown' })
    expect(createdDrafts[0].notes).toContain('道路与记录不符')
  })
  it('forces every chunk local even if only the last stretch intersects a zone between sampled pins', async () => {
    const { generate, route } = fixture()
    const long = Array.from({ length: 112 }, (_, i): Point => [110 + i / 100, 24])
    const zone = { enabled: true, shapeType: 'circle', radiusM: 50, coordinates: [[111.075, 24]] } as PrivacyZone
    const { createdDrafts } = await generate([long], [zone])
    expect(route).toHaveBeenCalledTimes(2)
    for (const call of route.mock.calls) expect(call.slice(1)).toEqual([
      'cycle-shortest', { privateTrack: true, onlineFallback: 'never' }, undefined, [zone]
    ])
    expect(createdDrafts[0].coordinates.length).toBeLessThan(long.length)
    expect(createdDrafts[0].roadRole).toBe('unknown')
  })
  it('keeps the recorded line when a private draft has no local coverage', async () => {
    const { generate, route } = fixture()
    const points: Point[] = [[110, 24], [110.01, 24], [110.02, 24]]
    const zone = { enabled: true, shapeType: 'circle', radiusM: 70, coordinates: [points[0]] } as PrivacyZone
    route.mockResolvedValueOnce({ ...solved([]), source: 'direct', routingIssue: { code: 'outside-coverage' } })
    const { createdDrafts } = await generate([points], [zone])
    expect(route).toHaveBeenCalledOnce()
    expect(createdDrafts[0]).toMatchObject({ coordinates: points, status: 'draft', roadRole: 'unknown' })
    expect(createdDrafts[0].notes).toContain('保留原轨迹')
  })
  it('keeps unreadable settings and withdrawn inputs out of the router', async () => {
    const { generate, route, store } = fixture()
    const parts: Point[][] = [[[110, 24], [110.01, 24], [110.02, 24]]]
    expect((await generate(parts, null)).createdDrafts[0].coordinates).toEqual(parts[0])
    store.isGeometryWithdrawn.mockReturnValue(true)
    expect((await generate(parts)).skippedWithdrawnCount).toBe(1)
    expect(route).not.toHaveBeenCalled()
  })
})
