import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalRoutingService } from '../main/routing/local-routing-service'
import type { LocalRouteReply, NativeRouting } from '../main/routing/native-routing'
import { RegionalRouting } from '../main/routing/regional-routing'
import * as net from '../main/routing/net-fetch'

const points: [number, number][] = [[139.1, 35.1], [139.105, 35.105], [139.11, 35.11]]
const map = { sources: ['fixture.osm.pbf'], nodes: 3, segments: 2 }
const solved: LocalRouteReply = {
  snapPoints: points,
  baseline: { coordinates: points, complete: true, distanceM: 1400,
    rows: [{ start: 0, end: 2, distM: 1400, tags: 'highway=cycleway bicycle=yes' }] }
}
const pbfUrl = 'https://download.geofabrik.de/asia/fixture-latest.osm.pbf'
const directory = { type: 'FeatureCollection', features: [{
  type: 'Feature', properties: { id: 'fixture', urls: { pbf: pbfUrl } },
  geometry: { type: 'Polygon', coordinates: [[[138, 34], [140, 34], [140, 36], [138, 36], [138, 34]]] }
}] }
const pbf = () => {
  const bytes = Buffer.alloc(32)
  bytes.writeUInt32BE(12)
  bytes.write('OSMHeader', 4)
  return new Response(Uint8Array.from(bytes))
}

let root: string
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'roadplan-local-test-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('route coverage acquisition', () => {
  it('coalesces shared regional downloads and leaves them running for remaining route requests', async () => {
    let release: (value: Response) => void = () => {}
    const pending = new Promise<Response>(resolve => { release = resolve })
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url) =>
      url === pbfUrl ? pending : new Response(JSON.stringify(directory)))
    const importRoadMap = vi.fn(async (file: string) => { await writeFile(file, 'graph') })
    const region = new RegionalRouting(root, {
      available: true, importRoadMap, localMap: async () => map
    } as unknown as NativeRouting)
    const obsolete = new AbortController()
    const first = region.prepare([points], obsolete.signal)
    const firstResult = expect(first).rejects.toHaveProperty('name', 'AbortError')
    const second = region.prepare([points])
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    obsolete.abort()
    await firstResult
    expect((fetch.mock.calls[1][1]?.signal as AbortSignal).aborted).toBe(false)
    release(pbf())
    const graph = await second
    expect(importRoadMap).toHaveBeenCalledTimes(1)
    expect(await region.forPoints(points)).toEqual([graph])
    expect(await region.prepare([points])).toBe(graph)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://download.geofabrik.de/index-v1.json', pbfUrl])
  })

  it('cancels the archive download when the final route request goes away', async () => {
    let archiveSignal: AbortSignal | undefined
    vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (url !== pbfUrl) return new Response(JSON.stringify(directory))
      const signal = init!.signal!
      archiveSignal = signal
      return new Promise<Response>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const importRoadMap = vi.fn()
    const region = new RegionalRouting(root, { available: true, importRoadMap } as unknown as NativeRouting)
    const controller = new AbortController()
    const prep = region.prepare([points], controller.signal)
    const wait = expect(prep).rejects.toHaveProperty('name', 'AbortError')
    await vi.waitFor(() => expect(archiveSignal).toBeDefined())
    controller.abort()
    await wait
    expect(archiveSignal?.aborted).toBe(true)
    await vi.waitFor(() => expect(region.busy).toBe(false))
    expect(importRoadMap).not.toHaveBeenCalled()
  })

  it('automatically finds a shared extract and reroutes the original pins with a fresh signal', async () => {
    const bundled = path.join(root, 'road-network.rpg')
    const split = path.join(root, 'road-network-extra.rpg')
    const prepared = path.join(root, 'joined.rpg')
    await Promise.all([writeFile(bundled, ''), writeFile(split, ''), writeFile(prepared, '')])
    const regional = vi.spyOn(RegionalRouting.prototype, 'forPoints').mockResolvedValue([])
    const prepare = vi.spyOn(RegionalRouting.prototype, 'prepare').mockImplementation(async () => {
      regional.mockResolvedValue([prepared])
      return prepared
    })
    const localRoute = vi.fn<NativeRouting['localRoute']>(async (file) => file === prepared ? solved :
      { issue: 'outside', missingStops: file === bundled ? [1] : [3] })
    const routes = new LocalRoutingService(root, bundled, { available: true, localRoute } as unknown as NativeRouting)
    const progress = vi.fn()
    expect((await routes.route(points, 'cycle-shortest', 'leg', null, progress)).coordinates).toEqual(points)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare.mock.calls[0][0]).toEqual([points])
    expect(progress.mock.calls.map(([stage]) => stage)).toEqual(['preparing-coverage', 'routing'])
    expect(localRoute.mock.calls.every(call => JSON.stringify(call[1]) === JSON.stringify(points))).toBe(true)
    expect(localRoute.mock.calls[2][6]).not.toBe(localRoute.mock.calls[0][6])
  })

  it('keeps previews and mapped access failures offline', async () => {
    const file = path.join(root, 'road-network.rpg')
    await writeFile(file, '')
    const prepare = vi.spyOn(RegionalRouting.prototype, 'prepare')
    const localRoute = vi.fn<NativeRouting['localRoute']>().mockResolvedValue({ issue: 'outside', stop: 1 })
    const routes = new LocalRoutingService(root, file, { available: true, localRoute } as unknown as NativeRouting)
    const progress = vi.fn()
    await routes.previewLegs([{ waypoints: points, mode: 'cycle-shortest' }])
    localRoute.mockResolvedValue({ issue: 'no-snap', stop: 2 })
    expect((await routes.route(points, 'cycle-shortest', 'leg', null, progress)).routingIssue)
      .toEqual({ code: 'no-nearby-road', stop: 2 })
    expect(prepare).not.toHaveBeenCalled()
    expect(progress).not.toHaveBeenCalled()
  })

  it('uses bundled region metadata to report status without opening the graph', async () => {
    const bundled = path.join(root, 'road-network.rpg')
    const file = path.join(root, 'road-network-compact.rpg')
    await writeFile(file, '')
    await writeFile(file.replace(/\.rpg$/, '.json'), JSON.stringify({ bounds: [[138, 34, 140, 36]], map }))
    const localMap = vi.fn()
    const localRoute = vi.fn<NativeRouting['localRoute']>().mockResolvedValue(solved)
    const routes = new LocalRoutingService(root, bundled, {
      available: true, localMap, localRoute
    } as unknown as NativeRouting)
    expect((await routes.status()).map).toEqual(map)
    expect(localMap).not.toHaveBeenCalled()
    await routes.previewLegs([{ waypoints: [[1, 1], [1.001, 1]], mode: 'cycle-shortest' }])
    expect(localRoute).not.toHaveBeenCalled()
    expect((await routes.route(points, 'cycle-shortest')).coordinates).toEqual(points)
  })
})
