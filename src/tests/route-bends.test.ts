import { describe, expect, it } from 'vitest'
import { editBends, projectBends, retracedBends } from '../shared/route-bends'
import { prepareLegBend } from '../shared/route-measurements'
import type { Coord, RouteLeg } from '../shared/types'

const p = (x: number, y = 0): [number, number] => [x / 111320, y / 111320]
const h = (x: number, y: number, z: number): Coord => [...p(x, y), z]

describe('road-relative bend editing', () => {
  it('matches the second junction visit after a preceding pin and respects explicit handle order', () => {
    const line = [p(0), p(100), p(150, 50), p(100, 100), p(100), p(200)]
    const via = [line[2], line[4]]
    const projected = projectBends(line, via)!
    expect(projected.map(m => m.index)).toEqual([2, 4])
    const leg = { coordinates: line, mode: 'cycle-main', viaCoords: via } as RouteLeg
    expect(prepareLegBend(leg, p(100, 60))).toMatchObject({ viaIndex: 1, replace: false })
    expect(prepareLegBend(leg, line[4], 5, 1)).toMatchObject({ viaIndex: 1, replace: true, from: line[2] })
  })

  it('uses the closest along-road control inside the pixel radius without jumping between parallel roads', () => {
    const leg = { coordinates: [p(0), p(500), p(500, 5), p(0, 5)], mode: 'cycle-main',
      viaCoords: [p(300), p(360)] } as RouteLeg
    expect(prepareLegBend(leg, p(342), 60)).toMatchObject({ viaIndex: 1, replace: true })
    expect(prepareLegBend(leg, p(342), 8)).toMatchObject({ viaIndex: 1, replace: false })
    expect(prepareLegBend(leg, p(342, 5), 60)).toMatchObject({ viaIndex: 2, replace: false })
  })

  it('coalesces adjacent controls and avoids inserting an endpoint', () => {
    const via = [p(20), p(80)]
    expect(editBends(via, 1, true, p(21), p(0), p(100), 3)).toEqual([p(20)])
    expect(editBends(via, 0, false, p(1), p(0), p(100), 3)).toEqual(via)
    expect(via).toHaveLength(2)
  })

  it('reorders a drag dropped beyond a neighbour on the same road without reordering off-road drags', () => {
    const via = [p(25), p(75)]
    const road = [p(0), p(25), p(75), p(110)]
    expect(editBends(via, 0, true, p(91), p(0), p(110), 3, road)).toEqual([p(75), p(91)])
    expect(editBends(via, 0, true, p(91, 20), p(0), p(110), 3, road)).toEqual([p(91, 20), p(75)])
  })

  it('recognizes a dead end with different vertex density on the way back, including stale pins on the spur', () => {
    const line = [p(0), p(100), p(100, 30), p(100, 70), p(100.2, 51), p(100), p(180)]
    expect(retracedBends(line, [p(50), p(100, 30), p(100, 70), p(140)])).toEqual([1, 2])
    expect(retracedBends(line, [p(100, 30)])).toEqual([])
    expect(retracedBends(line, [p(100, 70)], [{ startIndex: 2, endIndex: 4, source: 'direct' }])).toEqual([])
  })

  it('preserves climbing hairpins even when close or horizontally coincident, and never treats a short snap as a spur', () => {
    expect(retracedBends([p(0), p(90), p(91, 2), p(90, 4), p(0, 4)], [p(91, 2)])).toEqual([])
    expect(retracedBends([h(0, 0, 5), h(90, 0, 11), h(0, 0, 17)], [p(90)])).toEqual([])
    expect(retracedBends([p(0), p(100), p(100, 10), p(100), p(150)], [p(100, 10)])).toEqual([])
  })
})
