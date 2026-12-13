import { describe, expect, it } from 'vitest'
import { DEG_TO_RAD, EARTH_RADIUS_M } from '../shared/geodesic'
import { measurePreviewRetrace, measureRetraces, retracedBends } from '../shared/route-bends'
import type { Coord, RoutePart } from '../shared/types'

const degree = EARTH_RADIUS_M * DEG_TO_RAD
const p = (x: number, y = 0): [number, number] => [x / degree, y / degree]
const h = (x: number, y: number, z: number): Coord => [...p(x, y), z]
const tip = p(22018.895)
const left = [p(0, -115411), p(0), p(10_000), p(22_000), tip]
const right = [tip, p(21_100), p(21_100), p(19_000), p(500), p(0), p(0, 117467)]
const line = left.concat(right.slice(1))

describe('measuring retraced road by chainage', () => {
  it('measures the full 44 km detour once across different vertex densities, including duplicate vertices', () => {
    const spans = measureRetraces(line, [p(0, -6300), p(10_000), tip, tip, p(0, 85)])
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({ indices: [1, 2, 3], startIndex: 1, tipIndex: 4, endIndex: line.length - 2 })
    expect(spans[0].oneWayM).toBeCloseTo(22018.895, 2)
    expect(spans[0].extraM).toBeCloseTo(44037.79, 2)
    expect(retracedBends(line, [tip, tip])).toEqual([0, 1])
  })

  it('measures only the distance that can be avoided without discarding a mandatory stop', () => {
    const [trace] = measureRetraces(line, [p(6000), p(10_000), tip], undefined, [0, 2])
    expect(trace.indices).toEqual([2])
    expect(trace.extraM).toBeCloseTo(24037.79, 2)
    expect(measureRetraces(line, [tip], undefined, [])).toEqual([])
    expect(measureRetraces(line, [p(22018), tip], undefined, [1])).toEqual([])
    expect(measureRetraces(line, [tip, tip], undefined, [0])).toEqual([])
  })

  it('does not conflate a second out-and-back excursion with the first one', () => {
    const road = [p(0, -50), p(0), p(120), p(0), p(0, 50), p(-90, 50), p(0, 50), p(0, 70)]
    const spans = measureRetraces(road, [road[2], road[5]])
    expect(spans.map(s => s.indices)).toEqual([[0], [1]])
    expect(spans.map(s => Math.round(s.extraM))).toEqual([240, 180])
  })

  it('highlights only coincident road in a joined preview, with no connector across an unsolved gap', () => {
    const result = measurePreviewRetrace(left, right)!
    expect(result.coordinates).toEqual(line.slice(1, -1))
    expect(result.extraM).toBeCloseTo(44037.79, 2)
    expect(measurePreviewRetrace([], right)).toBeUndefined()
    expect(measurePreviewRetrace(left, [p(22018, 2), ...right.slice(1)])).toBeUndefined()
    expect(measurePreviewRetrace(left, [tip, p(22_019, 80)])).toBeUndefined()
  })

  it('preserves successive climbing hairpins, separated carriageways and vertically stacked tracks', () => {
    const climb = [h(0, 0, 10), h(120, 0, 22), h(0, 0, 34), h(120, 0, 46), h(0, 0, 58)]
    expect(measureRetraces(climb, [p(120), p(0), p(120)])).toEqual([])
    expect(measureRetraces([p(0), p(100), p(101, 2), p(100, 4), p(0, 4)], [p(101, 2)])).toEqual([])
    expect(measureRetraces([h(0, 0, 10), h(120, 0, 10), h(100, 0, 17), h(0, 0, 17)], [p(120)])).toEqual([])
  })

  it.each<Partial<RoutePart>>([
    { ferry: { bicycle: 'allowed' } }, { source: 'direct' }, { gradeCorrected: true }, { roadRef: 'lower' }
  ])('rejects apparent reversals when road metadata differs %j', extra => {
    const parts: RoutePart[] = [
      { startIndex: 0, endIndex: 4, source: 'local-brouter', roadRef: 'upper' },
      { startIndex: 4, endIndex: line.length - 1, source: 'local-brouter', roadRef: 'upper', ...extra }
    ]
    expect(measureRetraces(line, [tip], parts)).toEqual([])
    expect(measurePreviewRetrace(left, right, [parts[0]], [
      { ...parts[1], startIndex: 0, endIndex: right.length - 1 }
    ])).toBeUndefined()
  })
})
