import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computeGeodesicLengthMeters } from '../shared/geo'
import type { Coord, PrivacyZone, RouteResult } from '../shared/types'
import { verifyAmapCycling } from '../main/routing/amap-cycling-review'
import { reviewLocalCrossings } from '../main/routing/local-crossing-review'
import type { NativeRouting } from '../main/routing/native-routing'

vi.mock('../main/routing/amap-cycling-review', async (loadActual) => ({
  ...await loadActual<typeof import('../main/routing/amap-cycling-review')>(),
  verifyAmapCycling: vi.fn()
}))

const original: Coord[] = [[119.295, 26.061], [119.303, 26.061], [119.310, 26.061], [119.320, 26.061]]
const alternate: Coord[] = [[119.295, 26.061], [119.300, 26.064], [119.315, 26.064], [119.320, 26.061]]
const make = (line: Coord[]): RouteResult & { auditRows: { tags: string; slice: Coord[]; distM: number }[] } => ({
  coordinates: line, source: 'local-go', distanceM: computeGeodesicLengthMeters(line), ascentM: 0, descentM: 0,
  auditRows: [{
    tags: line === original ? 'highway=secondary bridge=yes' : 'highway=cycleway bridge=yes bicycle=yes',
    slice: line === original ? line.slice(1, -1) : line, distM: 700
  }]
})
const native = {} as NativeRouting

describe('本地路网国内桥隧复核', () => {
  beforeEach(() => {
    vi.mocked(verifyAmapCycling).mockReset()
    vi.mocked(verifyAmapCycling).mockImplementation(async (_window, mode, _choices, _key, _signal, paths) => {
      paths?.push({ id: 'amap-1', mode, coordinates: alternate, distanceM: 2700 })
      return { status: 'detour', detail: '骑行方案绕开此处' }
    })
  })

  it('uses Amap evidence to select a connected Go detour', async () => {
    const reroute = vi.fn(async () => make(alternate))
    const result = await reviewLocalCrossings(make(original), 'cycle-shortest', 'test-key', [], native, new AbortController().signal, reroute)
    expect(reroute).toHaveBeenCalledOnce()
    expect(result.coordinates).toEqual(alternate)
    expect(result.source).toBe('local-go')
    expect(result.review?.amapCheck?.status).toBe('detour')
  })

  it('adopts a Go detour connected to newly snapped endpoints', async () => {
    const resnapped: Coord[] = [[119.295, 26.0614], ...alternate.slice(1, -1), [119.320, 26.0615]]
    const result = await reviewLocalCrossings(make(original), 'cycle-shortest', 'test-key', [], native,
      new AbortController().signal, async () => make(resnapped))
    expect(result.coordinates).toEqual(resnapped)
    expect(result.accessRerouted).toBe('amap')
    expect(result.review?.amapCheck?.detail).toContain('已改用本地 Go 绕行')
  })

  it('preserves the local route when Amap suggestions cannot connect on the graph', async () => {
    const result = await reviewLocalCrossings(make(original), 'cycle-shortest', 'test-key', [], native, new AbortController().signal,
      async () => undefined)
    expect(result.coordinates).toEqual(original)
    expect(result.review?.amapCheck?.detail).toContain('未找到可连通')
  })

  it('does not send private endpoints or roads outside mainland China', async () => {
    const zone = { shapeType: 'circle', coordinates: [original[0]], radiusM: 200, enabled: true } as PrivacyZone
    await reviewLocalCrossings(make(original), 'cycle-shortest', 'test-key', [zone], native, new AbortController().signal, async () => undefined)
    const hiroshima = original.map(([x, y]): Coord => [x + 13.16, y + 8.32])
    const overseas = make(hiroshima)
    overseas.auditRows[0].tags = 'highway=secondary bridge=yes'
    await reviewLocalCrossings(overseas, 'cycle-shortest', 'test-key', [], native, new AbortController().signal, async () => undefined)
    expect(verifyAmapCycling).not.toHaveBeenCalled()
  })
})
