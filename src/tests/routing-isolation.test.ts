import { afterEach, describe, expect, it, vi } from 'vitest'
import { CyclingQueryCache } from '../main/routing/amap-cycling-review'
import { fetchParallelRoadCandidates } from '../main/routing/overpass-service'
import { projectLine } from '../shared/route-projection'
import type { Coord, PrivacyZone } from '../shared/types'

const ends: [[number, number], [number, number]] = [[110, 24], [110, 25]]
const ok = { status: 200, data: { status: '1' }, code: '10000', limited: false }

describe('request ownership and cancellation', () => {
  it('keeps an active reader and reuses a successful reply', async () => {
    const cache = new CyclingQueryCache()
    const first = new AbortController(), second = new AbortController()
    const load = vi.fn(async (_signal: AbortSignal) => ok)
    const a = cache.query('a', ends, undefined, first.signal, load)
    const b = cache.query('a', ends, undefined, second.signal, load)
    first.abort()
    await expect(a).rejects.toMatchObject({ name: 'AbortError' })
    expect(await b).toBe(ok)
    expect(await cache.query('a', ends, undefined, second.signal, load)).toBe(ok)
    expect(load).toHaveBeenCalledTimes(1)
    expect(load.mock.calls[0][0].aborted).toBe(false)
  })
  it('drops the last aborted reader synchronously, even before the first reply settles', async () => {
    const cache = new CyclingQueryCache(), aborted = new AbortController(), next = new AbortController()
    const load = vi.fn(async (_signal: AbortSignal) => ok)
    const stale = cache.query('a', ends, undefined, aborted.signal, load)
    aborted.abort()
    const fresh = cache.query('a', ends, undefined, next.signal, load)
    expect(load.mock.calls[0][0].aborted).toBe(true)
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' })
    expect(await fresh).toBe(ok)
    expect(await cache.query('a', ends, undefined, next.signal, load)).toBe(ok)
    expect(load).toHaveBeenCalledTimes(2)
  })
  it('evicts rejections but deduplicates rate limits within one solve, allowing a fresh solve to retry', async () => {
    const cache = new CyclingQueryCache(), signal = new AbortController().signal
    const load = vi.fn(async () => ok).mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ ...ok, limited: true })
    const query = () => cache.query('a', ends, undefined, signal, load)
    await expect(query()).rejects.toThrow('timeout')
    expect((await query()).limited).toBe(true)
    expect((await query()).limited).toBe(true)
    expect(await new CyclingQueryCache().query('a', ends, undefined, signal, load)).toBe(ok)
    expect(load).toHaveBeenCalledTimes(3)
  })
})

describe('nearby road query privacy', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  it('never sends the view when a zone intersects it, settings cannot be read or offline mode is active', async () => {
    const fetch = vi.fn(async () => { throw Error('unexpected request') })
    vi.stubGlobal('fetch', fetch)
    const area: [number, number, number, number] = [110, 24, 110.1, 24.1]
    const zone = { enabled: true, shapeType: 'circle', coordinates: [[110.10001, 24.01]], radiusM: 50 } as PrivacyZone
    await expect(fetchParallelRoadCandidates(area, [zone])).rejects.toThrow('隐私')
    await expect(fetchParallelRoadCandidates(area, null)).rejects.toThrow('隐私')
    process.argv.push('--offline-routing')
    try {
      await expect(fetchParallelRoadCandidates(area, [])).rejects.toThrow('离线')
    } finally {
      process.argv.pop()
    }
    expect(fetch).not.toHaveBeenCalled()
  })
})

it('keeps the indexed projection relative to the requested range at block boundaries', () => {
  const line = Array.from({ length: 660 }, (_, i): Coord => [100 + i / 10000, 30 + Math.sin(i / 7) / 1000])
  for (const start of [19, 63, 64, 65, 130]) for (const i of [12, 65, 128, 279, 303, 598]) {
    const [lon, lat] = line[i]
    const expected = projectLine(line.slice(start, 480), lon + .000021, lat)
    const actual = projectLine(line, lon + .000021, lat, start, 479)
    expect(actual.distanceM).toBeCloseTo(expected.distanceM, 6)
    expect(actual.segmentEndIndex).toBe(expected.segmentEndIndex + start)
  }
})
