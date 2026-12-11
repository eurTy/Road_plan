import { describe, expect, it, vi } from 'vitest'
import { computeGeodesicLengthMeters } from '../shared/geo'
import type { Coord, RouteResult, RouteReviewOption } from '../shared/types'
import { attachProviderRoadPreview, connectProviderRoad, providerRoadGeometry, unresolvedCarriageway, verifyProviderRoadCrossings } from '../main/routing/provider-road-route'
import { auditStructureAccess } from '../main/routing/structure-access'

const call = new AbortController().signal
const pt = (x: number, y = 0): [number, number] => [117 + x / 100000, 24 + y / 100000]
const graph = (coordinates: Coord[], tags = 'highway=residential') => ({
  source: 'online-brouter' as const, coordinates, ascentM: 0, descentM: 0, distanceM: computeGeodesicLengthMeters(coordinates),
  parts: [{ source: 'online-brouter' as const, startIndex: 0, endIndex: coordinates.length - 1 }],
  auditRows: [{ distM: computeGeodesicLengthMeters(coordinates), slice: coordinates, tags }]
})
const provider = (coordinates: Coord[]): RouteResult => providerRoadGeometry({
  mode: 'cycle-main', id: 'amap-1', coordinates, distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
  parts: [{ source: 'amap-cycling', startIndex: 0, endIndex: coordinates.length - 1 }]
} satisfies RouteReviewOption)!

describe('signed provider roads', () => {
  it('uses the complete signed trace for matching graph endpoints, never a five-point reconstruction', async () => {
    const line = [pt(0), pt(150, 10), pt(210, 210), pt(300, 320), pt(450, 0)]
    const solve = vi.fn(async () => graph(line))
    const result = await connectProviderRoad(provider(line), [line[0], line.at(-1)!], 0, solve, call)
    expect(result?.parts?.map((p) => p.source)).toEqual(['amap-cycling'])
    expect(result?.coordinates).toEqual(line)
    expect(result?.distanceM).toBe(Math.round(computeGeodesicLengthMeters(line)))
    expect(solve).not.toHaveBeenCalled()
  })

  it('requires a co-directed road join and bicycle access on a displaced last stop', async () => {
    const start = pt(0), end = pt(1460, 80), line = [start, pt(100), pt(500), pt(700), pt(800), pt(1000), pt(1300), pt(1500)]
    const road = provider(line)
    const solved = await connectProviderRoad(road, [start, end], 0, async () => graph([pt(900), pt(1000), pt(1300), pt(1350, 34), end]), call)
    expect(solved?.coordinates.at(-1)).toEqual(end)
    expect(solved?.parts?.map((p) => p.source)).toEqual(['amap-cycling', 'online-brouter'])
    expect(await connectProviderRoad(road, [start, end], 0,
      async () => graph([pt(1000, -100), pt(1000), pt(1000, 80), end]), call)).toBeUndefined()
    expect(await connectProviderRoad(road, [start, end], 0,
      async () => graph([pt(900), pt(1000), pt(1300), end], 'highway=footway footway=sidewalk'), call)).toBeUndefined()
  })

  it('retains both original approaches in a local preview and rejects disconnected or fabricated joins', () => {
    const start = pt(0), end = pt(1300), main = graph([start, pt(120), pt(440), pt(660), pt(920), end])
    const choice = provider([pt(440),pt(500, 75),pt(800, 150),pt(920)])
    const complete = attachProviderRoadPreview(choice, main)!
    expect(complete.coordinates).toEqual([start, pt(120), ...choice.coordinates, end])
    expect(complete.parts?.map((p) => p.source)).toEqual(['online-brouter', 'amap-cycling', 'online-brouter'])
    expect(complete.distanceM).toBeGreaterThan(choice.distanceM)
    expect(attachProviderRoadPreview(provider([pt(440,15),pt(550,30),pt(920)]), main)).toBeUndefined()
  })

  it('keeps an unconfirmed parallel deck for review and reuses a separately mapped permitted cycleway', () => {
    const crossing = [pt(20),pt(350),pt(650)], side = [pt(0,17),pt(350,17),pt(680,17)]
    expect(unresolvedCarriageway(crossing, side, [], false)).toBe(true)
    expect(unresolvedCarriageway(crossing, side, [graph(side, 'highway=cycleway bridge=yes')], false)).toBe(false)
    expect(unresolvedCarriageway(crossing, [pt(0,250),pt(680,250)], [], true)).toBe(false)
    expect(unresolvedCarriageway(crossing, crossing, [], false)).toBe(false)
  })

  it('accepts a separately signed ordinary cycle route along both approaches of an unlabeled parallel bridge', () => {
    const crossing = [pt(150),pt(650),pt(900)]
    const full = [pt(0,18),pt(150,18),pt(650,18),pt(900,18),pt(1200,18)]
    const local = (coordinates: Coord[]): RouteReviewOption => ({
      id: 'amap-2', mode: 'cycle-main', distanceM: computeGeodesicLengthMeters(coordinates),
      coordinates, parts: [{ source: 'amap-cycling', startIndex: 0, endIndex: coordinates.length - 1 }]
    })
    const evidence = local([pt(20,18),pt(150,18),pt(650,18),pt(905,18),pt(1100,18)])
    expect(unresolvedCarriageway(crossing, full, [], false, [evidence])).toBe(false)
    expect(unresolvedCarriageway(crossing, full, [], false, [{ ...evidence, requiresWalking: true }])).toBe(true)
    expect(unresolvedCarriageway(crossing, full, [], false, [local([...evidence.coordinates].reverse())])).toBe(true)
    expect(unresolvedCarriageway(crossing, full, [], false, [local([pt(680,18),pt(850,18)])])).toBe(true)
  })

  it('checks the surface street through a turn above a restricted tunnel across adjacent graph rows', async () => {
    const line: Coord[] = [[118.110227,24.523273], [118.110513,24.523069], [118.110469,24.522963],
      [118.110439,24.522851], [118.110487,24.522845], [118.110664,24.522802], [118.110813,24.522729],
      [118.110984,24.522618], [118.111131,24.522480], [118.111413,24.522230]]
    const raw = provider(line)
    const ground = graph(line)
    ground.auditRows = [graph(line.slice(0, 4), 'highway=service').auditRows[0],
      graph(line.slice(3), 'highway=secondary oneway=yes').auditRows[0]]
    expect(auditStructureAccess([],line).some((r) => r.access)).toBe(true)
    expect(auditStructureAccess(ground.auditRows, line)).toEqual([])
    expect(await verifyProviderRoadCrossings(raw, async () => ground, call)).toBe(true)
    expect(await verifyProviderRoadCrossings(raw, async () => graph(line, 'highway=primary bicycle=no'), call)).toBe(false)
  })
})
