import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService, auditRouteRisks } from '../main/routing/brouter-service'
import { cyclingRouteMetrics } from '../main/routing/cycling-strategy'
import * as net from '../main/routing/net-fetch'
import { unknownGradeEdges } from '../shared/geo'
import type { Coord } from '../shared/types'

type Point = [number, number]
const xy = ([lon, lat]: Coord): Point => [lon, lat]

function graph(coords: Coord[], tags = (_: number) => 'highway=tertiary'): GeoJSON.FeatureCollection {
  const messages = [[], ...coords.slice(1).map(([lon, lat], i) =>
    [Math.round(lon * 1e6), Math.round(lat * 1e6), 0, 50, 0, 0, 0, 0, 0, tags(i)])]
  return { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { messages },
    geometry: { type: 'LineString', coordinates: coords } }] }
}

function localGraph(reply: (query: URLSearchParams) => GeoJSON.FeatureCollection) {
  const service = new BRouterService('elevation-quality-fixture', 'resources/profiles')
  Object.assign(service, { localRunning: true })
  vi.spyOn(net, 'fetchWithProxy').mockImplementation(async url => Response.json(reply(new URL(url).searchParams)))
  return service
}

afterEach(() => vi.restoreAllMocks())

describe('BRouter elevation quality before candidate ranking', () => {
  it('returns actual 2D gaps for finite no-data values and retains sea level and real depressions', async () => {
    const heights = [-40, 0, -8192, -32768, -451, 9001, 8]
    const line = heights.map((h, i): Coord => [9 + i * 0.01, 49, h])
    const result = await localGraph(() => graph(line)).route([xy(line[0]), xy(line.at(-1)!)], 'cycle-frontage',
      { onlineFallback: 'never' })
    expect(result.coordinates.map(p => p[2])).toEqual([-40, 0, undefined, undefined, undefined, undefined, 8])
    expect(result.coordinates.slice(2, 6).every(p => p.length === 2)).toBe(true)
    expect(result).toMatchObject({ ascentM: 40, descentM: 0, auditIncomplete: true })
    expect(cyclingRouteMetrics(result).ascentM).toBeUndefined()
  })

  it.each(['cycle-main', 'cycle-low-climb'] as const)('does not credit a gap as zero climb in %s', async mode => {
    const pins: Point[] = [[9, 49], [9.08, 49]]
    const profiles = new Set<string>()
    const result = await localGraph(query => {
      const baseline = query.get('profile:roadplan_strategy') === '0'
      profiles.add(baseline ? 'distance' : 'strategy')
      return graph([[...pins[0], 20], baseline ? [9.04, 49, 200] : [9.04, 49.003, -8192], [...pins[1], 20]])
    }).route(pins, mode, { onlineFallback: 'never' })
    expect(profiles.size).toBe(2)
    expect(result.coordinates[1]).toEqual([9.04, 49, 200])
    expect(result.strategyEvaluation?.elevationComparable).toBe(false)
  })

  it('cleans the returned track at the junction of two chunks after joining them', async () => {
    const line: Coord[] = [[9, 49, 8], [9.001, 49, 8], [9.0012, 49, 150], [9.0016, 49, 11], [9.002, 49, 11]]
    const result = await localGraph(query => graph(query.get('lonlats')!.startsWith('9.000000,')
      ? line.slice(0, 3) : line.slice(2))).route([line[0], line[1], line[2], line[4]].map(xy),
      'cycle-frontage', { onlineFallback: 'never' })
    expect(result.coordinates.map(xy)).toEqual(line.map(xy))
    expect(result.coordinates[2][2]).toBeCloseTo(9, 6)
    expect(result.ascentM).toBe(3)
  })

  it('aligns audit rows to corrected geometry and separates trusted deck edges from unknown approaches', async () => {
    const line: Coord[] = [[9, 49, 100], [9.001, 49, 100], [9.002, 49, 700], [9.003, 49, 108], [9.004, 49, 108]]
    const reply = graph(line, i => i === 0 ? 'highway=tertiary roadplan:portal_grade_unknown=1'
      : i === 3 ? 'highway=tertiary' : 'highway=tertiary bridge=yes bicycle:conditional=no')
    const risk = auditRouteRisks(reply, line).risks.find(r => r.kind === 'bridge')
    expect(risk?.coordinates[1][2]).toBeCloseTo(104, 5)
    expect(line[2][2]).toBe(700)
    const result = await localGraph(() => reply).route([xy(line[0]), xy(line.at(-1)!)], 'cycle-frontage',
      { onlineFallback: 'never' })
    expect(result.parts?.map(p => [p.startIndex, p.endIndex, !!p.gradeUnknown, !!p.gradeCorrected])).toEqual([
      [0, 1, true, false], [1, 3, false, true], [3, 4, false, false]
    ])
    const mask = unknownGradeEdges(result.parts)
    expect([...(mask ?? [])]).toEqual([1])
    expect([...(mask?.protectedEdges ?? [])]).toEqual([2, 3])
    expect(result.coordinates[2][2]).toBeCloseTo(104, 5)
  })

  it('keeps two adjacent corrected structure grades through scoring without counting a missing edge', async () => {
    const line = [100, 100, 250, 124, 0, 100, 100].map((z, i): Coord => [9 + i * .0005, 49, z])
    const result = await localGraph(() => graph(line, i => i === 0 || i === 5 ? 'highway=cycleway'
      : 'highway=cycleway bridge=yes roadplan:structure_grade=' + (i <= 2 ? '0.33' : '-0.33')))
      .route([xy(line[0]), xy(line.at(-1)!)], 'cycle-frontage', { onlineFallback: 'never' })
    expect(result.coordinates.map(p => Math.round(p[2]!))).toEqual([100, 100, 112, 124, 112, 100, 100])
    expect(result.parts).toHaveLength(3)
    expect(unknownGradeEdges(result.parts)?.size).toBe(0)
    expect(result.auditIncomplete).toBeUndefined()
    expect(cyclingRouteMetrics(result).ascentM).toBe(24)
  })

  it('marks a multi-sample peak on an ordinary road as missing throughout the resulting geometry', async () => {
    const line = [100, 100, 118, 130, 118, 100, 100].map((z, i): Coord => [9 + i * .0005, 49, z])
    const result = await localGraph(() => graph(line)).route([xy(line[0]), xy(line.at(-1)!)], 'cycle-frontage',
      { onlineFallback: 'never' })
    expect(result.coordinates.map(p => p[2])).toEqual([100, 100, undefined, undefined, undefined, 100, 100])
    expect(result.parts).toHaveLength(1)
    expect(result.auditIncomplete).toBe(true)
    expect(cyclingRouteMetrics(result).ascentM).toBeUndefined()
  })

  it('does not split a sustained climb by grade metadata or count a ferry crossing as ascent', () => {
    const coordinates = [10, 11, 12, 40, 50].map((z, i): Coord => [9 + i * .01, 49, z])
    const result = cyclingRouteMetrics({ source: 'local-brouter', coordinates, ascentM: 40, parts: [
      { source: 'local-brouter', startIndex: 0, endIndex: 1 },
      { source: 'local-brouter', startIndex: 1, endIndex: 2, gradeCorrected: true },
      { source: 'local-brouter', startIndex: 2, endIndex: 3, ferry: { bicycle: 'allowed' } },
      { source: 'local-brouter', startIndex: 3, endIndex: 4 }
    ] })
    expect(result.ascentM).toBe(12)
  })
})
