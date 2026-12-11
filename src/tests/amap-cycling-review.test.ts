import { setTimeout as requestDelay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { wgs84ToGcj02Coord } from '../shared/coords'
import { computeGeodesicLengthMeters } from '../shared/geo'
import type { Coord, RouteReviewOption } from '../shared/types'
import { sameDirectedCrossing, usesRestrictedCarriageway, verifyAmapCycling } from '../main/routing/amap-cycling-review'
import { amapCyclingReviewUrl, isMainlandPoint, structureReviewWindow, type ReviewWindow } from '../main/routing/local-route-review'
import { auditStructureAccess, carriagewayReviewCrossings, parseTags, taggedAccess, type StructureAuditRow } from '../main/routing/structure-access'
import * as network from '../main/routing/net-fetch'

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => undefined) }))

const crossing: Coord[] = [[116.41, 39.94], [116.416, 39.942], [116.422, 39.94]]
const route: Coord[] = [[116.405, 39.939], ...crossing, [116.428, 39.939]]
const window: ReviewWindow = { reason: 'carriageway', label: '桥梁骑行车道待核对', coordinates: route, crossing }
const bypass: Coord[] = [route[0], [116.405, 39.948], [116.428, 39.948], route.at(-1)!]
const path = (coords: Coord[], instruction = '向前骑行') => ({
  distance: String(Math.round(computeGeodesicLengthMeters(coords))),
  steps: [{ polyline: coords.map((c) => wgs84ToGcj02Coord(c).slice(0, 2).map((v) => v.toFixed(6)).join(',')).join(';'), instruction }]
})
const respond = (payload: unknown) => vi.spyOn(network, 'fetchWithProxy').mockResolvedValue(Response.json(payload))
const run = (options: RouteReviewOption[] = []) =>
  verifyAmapCycling(window, 'cycle-main', options, 'test-only', new AbortController().signal)
afterEach(() => { vi.restoreAllMocks() })

describe('ordinary bicycle route evidence', () => {
  it.each([
    ['highway=primary bridge=yes', undefined],
    ['highway=secondary tunnel=yes', undefined],
    ['highway=footway bridge=yes layer=1', undefined],
    ['highway=footway footway=sidewalk bridge=yes', 'unverified'],
    ['highway=footway footway=sidewalk bicycle=designated', undefined],
    ['highway=footway foot=only bridge=yes', 'prohibited'],
    ['highway=steps tunnel=yes bicycle=yes', 'prohibited'],
    ['highway=primary motorroad=true bridge=yes', 'prohibited'],
    ['highway=secondary tunnel=yes bicycle:forward=no', 'prohibited'],
    ['highway=primary bridge=yes bicycle:conditional=no @ (Mo-Fr)', 'unverified']
  ] as const)('applies bicycle access evidence to %s', (tags, access) => {
    expect(taggedAccess(parseTags(tags))).toBe(access)
  })

  it('uses continuous same-direction overlap when checking a previously selected road', () => {
    const selected: Coord[] = [[116.4, 39.94], [116.47, 39.94]]
    const joinsMidway: Coord[] = [[116.41, 39.941], [116.42, 39.94], [116.45, 39.94]]
    const crossesThreeTimes: Coord[] = [[116.41, 39.94], [116.418, 39.941],
      [116.426, 39.94], [116.434, 39.941], [116.442, 39.94]]
    expect(usesRestrictedCarriageway(joinsMidway, selected)).toBe(true)
    expect(usesRestrictedCarriageway([...joinsMidway].reverse(), selected)).toBe(false)
    expect(usesRestrictedCarriageway(crossesThreeTimes, selected)).toBe(false)
  })

  it('separates advisory lane evidence from access, including a split bridge and a separate path beside a tunnel', () => {
    const tags = ['highway=trunk lanes=4 oneway=yes', 'highway=trunk bridge=yes oneway=yes',
      'highway=trunk bridge=yes oneway=yes', 'highway=primary tunnel=yes cycleway:both=separate']
    const rows: StructureAuditRow[] = tags.map((t, i) => ({ tags: t, distM: 400, slice: route.slice(i, i + 2) }))
    const disputed = carriagewayReviewCrossings(rows)
    expect(disputed.map((s) => s.kind)).toEqual(['bridge', 'tunnel'])
    expect(disputed[0].coordinates).toEqual(crossing)
    expect(auditStructureAccess(rows, route)).toEqual([])
    for (const tag of ['highway=secondary bridge=yes', 'highway=trunk bridge=yes oneway=yes lanes=4 bicycle=yes',
      'highway=primary tunnel=yes oneway=yes lanes=3 cycleway:right=track', 'highway=cycleway bridge=yes',
      'highway=trunk bridge=yes oneway=yes lanes=4 bicycle=no']) {
      expect(carriagewayReviewCrossings([{ ...rows[0], tags: tag }])).toEqual([])
    }
  })
  it('sends only GCJ-02 local endpoints and checks all returned options', async () => {
    const spy = respond({ status: '1', count: '2', route: { paths: [path(bypass), path(route)] } })
    const options: RouteReviewOption[] = [{ id: 'current', mode: 'cycle-main', coordinates: route,
      distanceM: Math.round(computeGeodesicLengthMeters(route)) }]
    expect((await run(options)).status).toBe('corroborated')
    expect(options[0].amapMatched).toBe(true)
    expect(options).toHaveLength(2)
    const url = new URL(spy.mock.calls[0][0])
    expect(url.origin + url.pathname).toBe('https://restapi.amap.com/v5/direction/bicycling')
    expect(url.searchParams.get('origin')).toBe(wgs84ToGcj02Coord(route[0]).slice(0, 2).map((v) => v.toFixed(6)).join(','))
    expect(url.searchParams.has('waypoints')).toBe(false)
  })
  it('recognizes an actual detour without inferring a prohibition', async () => {
    respond({ status: '1', count: '1', route: { paths: [path(bypass)] } })
    expect((await run()).status).toBe('detour')
  })

  it('backs off on account throttling and accepts numeric success fields on the retry', async () => {
    vi.mocked(requestDelay).mockClear()
    const fetch = vi.spyOn(network, 'fetchWithProxy')
      .mockResolvedValueOnce(Response.json({ status: 0, infocode: 10021 }))
      .mockResolvedValueOnce(Response.json({ status: 1, infocode: 10000, count: 1, route: { paths: [path(bypass)] } }))
    expect((await run()).status).toBe('detour')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(vi.mocked(requestDelay).mock.lastCall?.[0]).toBeGreaterThan(1100)
  })

  it('reports continued throttling and never treats a service limit as crossing evidence', async () => {
    const fetch = vi.spyOn(network, 'fetchWithProxy').mockImplementation(async () => new Response(null, { status: 429 }))
    const options: RouteReviewOption[] = []
    expect((await run(options)).status).toBe('rate-limited')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(options).toEqual([])
  })

  it('skips a cancelled request in the shared provider queue', async () => {
    let release!: (response: Response) => void
    const fetch = vi.spyOn(network, 'fetchWithProxy')
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const first = run()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    const cancel = new AbortController()
    const obsolete = verifyAmapCycling(window, 'cycle-main', [], 'test-only', cancel.signal)
    cancel.abort()
    expect((await obsolete).status).toBe('unavailable')
    release(Response.json({ status: '1', route: { paths: [path(route)] } }))
    expect((await first).status).toBe('corroborated')
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('reports daily quota and invalid JSON without retrying them', async () => {
    const fetch = vi.spyOn(network, 'fetchWithProxy')
      .mockResolvedValueOnce(Response.json({ status: '0', infocode: 10003 }))
      .mockResolvedValueOnce(new Response('<html>temporarily unavailable</html>'))
    expect(await run()).toEqual({ status: 'unavailable', detail: '高德接口日调用额度已用完' })
    expect(fetch).toHaveBeenCalledOnce()
    expect(await run()).toEqual({ status: 'unavailable', detail: '高德返回数据格式有误' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })
  it('accepts a complete same-stop comparison close to its frozen graph endpoint after a large pin snap', async () => {
    const pin: [number,number] = [116.402, 39.939]
    const frozen: [[number,number],[number,number]] = [[116.40490,39.939], [116.428,39.939]]
    const request = { ...window, coordinates: [pin, route.at(-1)!] }
    const check = async (graphEnds?: typeof frozen) => {
      respond({ status: '1', route: { paths: [path(route)] } })
      const paths: RouteReviewOption[] = []
      await verifyAmapCycling(request, 'cycle-main', [], 'test-only', new AbortController().signal, paths, undefined, graphEnds)
      return paths.length
    }
    expect(await check()).toBe(0)
    expect(await check(frozen)).toBe(1)
    expect(await check([[116.40465,39.939], frozen[1]])).toBe(0)
  })

  it('releases a cancelled lookup even if the provider never finishes sending its body', async () => {
    const controller = new AbortController()
    const options: RouteReviewOption[] = []
    const response = Response.json({})
    let finishBody!: (body: unknown) => void
    const json = vi.spyOn(response, 'json').mockReturnValue(new Promise((resolve) => { finishBody = resolve }))
    vi.spyOn(network, 'fetchWithProxy').mockResolvedValue(response)
    const result = verifyAmapCycling(window, 'cycle-main', options, 'test-only', controller.signal)
    await vi.waitFor(() => expect(json).toHaveBeenCalledOnce())
    controller.abort()
    expect(await result).toMatchObject({ status: 'unavailable' })
    finishBody({ status: '1', route: { paths: [path(bypass)] } })
    await Promise.resolve()
    expect(options).toEqual([])
  })

  it('reads the v5 navigation codes and keeps the exact boarding and landing geometry', async () => {
    const steps = [
      { ...path(route.slice(0, 2), '沿轮渡路到码头').steps[0], road_name: '轮渡路', navi: { walk_type: '20' } },
      { ...path(crossing, '沿南陆线前行').steps[0], road_name: '南陆线', navi: { walk_type: 30 } },
      path(route.slice(-2), '从码头向前骑行').steps[0]
    ]
    respond({ status: '1', route: { paths: [{ ...path(route), steps }] } })
    const options: RouteReviewOption[] = []
    expect((await run(options)).status).toBe('uncertain')
    expect(options[0]).toMatchObject({ hasFerry: true, requiresWalking: true, parts: [
      { startIndex: 0, endIndex: 1, warning: '请下车推行' },
      { startIndex: 1, endIndex: 3, ferry: { bicycle: 'unknown', name: '南陆线' } },
      { startIndex: 3, endIndex: 4 }
    ] })
    expect(options[0].parts?.filter((p) => p.ferry)).toHaveLength(1)
  })

  it('keeps the declared boarding terms and discards a suspended or bicycle-prohibited sailing', async () => {
    for (const [instruction, expected] of [
      ['请推车登船', 'dismount'], ['可携带自行车上船', 'allowed'], ['乘船过江', 'unknown'],
      ['不可以携带自行车上船', undefined], ['禁止自行车登船', undefined], ['本航线停航', undefined]
    ] as const) {
      const steps = [{ ...path(route, instruction).steps[0], navi: { walk_type: '30' } }]
      respond({ status: '1', route: { paths: [{ ...path(route), steps }] } })
      const options: RouteReviewOption[] = []
      await run(options)
      if (expected) expect(options[0].parts?.[0].ferry?.bicycle).toBe(expected)
      else expect(options).toHaveLength(0)
    }
  })

  it('rejects a missing gangway instead of drawing a line from the last road to the boat', async () => {
    const detached: Coord = [crossing[0][0], crossing[0][1] + 0.0001]
    const steps = [path(route.slice(0, 2)).steps[0],
      { ...path([detached, ...route.slice(2)]).steps[0], navi: { walk_type: '30' } }]
    respond({ status: '1', route: { paths: [{ ...path(route), steps }] } })
    const options: RouteReviewOption[] = []
    expect((await run(options)).status).toBe('uncertain')
    expect(options).toHaveLength(0)
  })

  it('separates a dismount on an approach from dismounting on the reviewed crossing', async () => {
    const steps = [path(route.slice(0, 2), '下车推行').steps[0], path(route.slice(1)).steps[0]]
    respond({ status: '1', count: '1', route: { paths: [{ ...path(route), steps }] } })
    expect((await run()).status).toBe('corroborated')
    steps[0].instruction = '向前骑行'
    steps[1].instruction = '下车推行'
    respond({ status: '1', count: '1', route: { paths: [{ ...path(route), steps }] } })
    expect((await run()).status).toBe('uncertain')
  })

  it('does not confirm the motor carriageway from bicycle geometry on a nearby parallel alignment', async () => {
    const parallel: Coord[] = [route[0], ...crossing.map(([lon, lat]): Coord => [lon, lat + 0.00017]), route.at(-1)!]
    respond({ status: '1', count: '1', route: { paths: [path(parallel)] } })
    expect((await run()).status).toBe('uncertain')
  })

  it('catches a via partway onto a disputed deck while leaving a transverse intersection and the other direction distinct', () => {
    expect(usesRestrictedCarriageway(crossing, [route[0], crossing[0], crossing[1], [116.416, 39.949]])).toBe(true)
    expect(usesRestrictedCarriageway(crossing, [[116.416, 39.93], [116.416, 39.95]])).toBe(false)
    expect(usesRestrictedCarriageway(crossing, [...crossing].reverse())).toBe(false)
  })

  it('reuses a full directed crossing across coordinate resampling while separating the opposite deck, nearby roads and short overlaps', () => {
    const reviewed: ReviewWindow = { ...window, kind: 'bridge' }
    const midpoint: Coord = [(crossing[0][0] + crossing[1][0]) / 2, (crossing[0][1] + crossing[1][1]) / 2]
    const repeated = { ...reviewed, crossing: [crossing[0], midpoint, ...crossing.slice(1)] }
    expect(sameDirectedCrossing(reviewed, repeated)).toBe(true)
    expect(sameDirectedCrossing(reviewed, { ...reviewed, crossing: crossing.slice().reverse() })).toBe(false)
    expect(sameDirectedCrossing(reviewed, { ...reviewed, crossing: crossing.map(([x, y]) => [x, y + 0.00010]) })).toBe(false)
    expect(sameDirectedCrossing(reviewed, { ...reviewed, crossing: crossing.slice(1) })).toBe(false)
    expect(sameDirectedCrossing(reviewed, { ...reviewed, kind: 'tunnel' })).toBe(false)
  })

  it('reviews actual coastal streets and allows real endpoints on a bridgehead in both directions', () => {
    const docks: [number, number][] = [[116.6802356, 23.3539396], [116.6725139, 23.3417767]]
    expect(docks.every(isMainlandPoint)).toBe(true)
    expect(amapCyclingReviewUrl([docks[0], docks[1]])).toContain('type=ride')
    const outside: Coord[] = [[114.17, 22.28], [113.55, 22.19], [121.5, 25.05], [117.5, 22.5], [126.978, 37.566]]
    expect(outside.map(isMainlandPoint)).toEqual([false, false, false, false, false])
    for (const line of [route, [...route].reverse()]) {
      const tagged = line.slice(0, 4)
      expect(structureReviewWindow(line, { coordinates: tagged, label: '桥' }, 'carriageway')?.crossing).toEqual(tagged)
      expect(structureReviewWindow(line, { coordinates: tagged.slice(1), label: '桥' }, 'carriageway')).toBeDefined()
    }
  })
  it('keeps an incomplete contrasting path and a dismount segment inconclusive', async () => {
    for (const paths of [[path(bypass), { steps: [] }], [path(route, '下车推行')], []]) {
      respond({ status: '1', count: String(paths.length), route: { paths } })
      expect((await run()).status).toBe('uncertain')
    }
  })
  it('rejects a chord across missing step geometry and distinguishes a provider failure', async () => {
    const incomplete = { distance: '2100', steps: [path(route.slice(0, 2)).steps[0], path(route.slice(-2)).steps[0]] }
    respond({ status: '1', route: { paths: [incomplete] } })
    const options: RouteReviewOption[] = []
    expect((await run(options)).status).toBe('uncertain')
    expect(options).toHaveLength(0)
    respond({ status: '0', infocode: '10001' })
    expect((await run()).status).toBe('unavailable')
  })
})
