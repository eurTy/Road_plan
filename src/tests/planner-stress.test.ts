import { routeLog } from '../renderer/src/store/routing-log'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BRouterService } from '../main/routing/brouter-service'
import { buildRouteGeoJson, buildRouteGpxXml } from '../main/io/route-exporter'
import { canPrepareRoutingCoverage, routeGeometry } from '../shared/route-choices'
import { computeGeodesicLengthMeters, navigationExportIssue, ROUTE_LEG_LIMIT_M, ROUTE_LEG_LIMIT_MESSAGE } from '../shared/geo'
import { prepareLegBend } from '../shared/route-measurements'
import type { RoadPlanAPI } from '../shared/ipc'
import { clearLegCacheForTests, useAppStore } from '../renderer/src/store/useAppStore'
import type { Coord, ProjectStatePayload, RouteComputeOptions, RouteLeg, RouteProgressStage, RouteResult, RouteReview, RoutingMode, RoutingTileProgress } from '../shared/types'

async function renderSourceBadge(leg: RouteLeg): Promise<string> {
  const componentModule = '../renderer/src/components/PlannerSidebar.tsx'
  const { LegRouteSource } = await import(componentModule)
  return renderToStaticMarkup(createElement(LegRouteSource, { leg, index: 0 }))
}

function buildCurvedLegCoords(
  a: [number, number],
  b: [number, number],
  pointsCount = 500
): Coord[] {
  const coords: Coord[] = []
  for (let i = 0; i < pointsCount; i++) {
    const t = i / (pointsCount - 1)
    const wave = Math.sin(t * Math.PI * 3) * 0.004
    coords.push([a[0] + (b[0] - a[0]) * t + wave, a[1] + (b[1] - a[1]) * t - wave, 100 + Math.sin(t * Math.PI) * 50])
  }
  return coords
}

describe('High-Intensity Planner Stress Tests & BRouter Preview Cancellation', () => {
  let computeRouteCalls = 0
  let lastComputeRouteWaypoints: [number, number][] = []
  let api: Pick<RoadPlanAPI, 'computeRoute' | 'cancelRoute' | 'onRouteProgress'>

  beforeEach(() => {
    computeRouteCalls = 0
    lastComputeRouteWaypoints = []
    clearLegCacheForTests()
    useAppStore.getState().clearRoute()

    const mockApi = {
      computeRoute: async (waypoints: [number, number][], _mode: RoutingMode) => {
        computeRouteCalls++
        lastComputeRouteWaypoints = waypoints
        const allCoords: Coord[] = []
        for (let i = 0; i < waypoints.length - 1; i++) {
          const seg = buildCurvedLegCoords(waypoints[i], waypoints[i + 1], 500)
          for (const c of seg) {
            if (allCoords.length > 0) {
              const last = allCoords[allCoords.length - 1]
              if (last[0] === c[0] && last[1] === c[1]) continue
            }
            allCoords.push(c)
          }
        }
        return {
          coordinates: allCoords,
          distanceM: 42000,
          ascentM: 320,
          descentM: 310,
          source: 'local-brouter' as const
        }
      },
      previewRoute: async (legs: { waypoints: [number, number][]; mode: RoutingMode }[]) => ({
        aborted: false,
        segments: legs.map((l) => ({ status: 'ready', coordinates: buildCurvedLegCoords(l.waypoints[0], l.waypoints[l.waypoints.length - 1], 80) }))
      }),
      cancelPreviewRoute: async () => {},
      onRouteProgress: (_key: string, _listener: (stage: RouteProgressStage) => void) => () => {},
      cancelRoute: async () => {}
    }
    api = mockApi
    ;(globalThis as unknown as { window: { roadplan: typeof mockApi } }).window = {
      roadplan: mockApi
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('clears a prohibited old route when a strategy change finds no connected detour', async () => {
    const store = useAppStore.getState()
    const start: [number, number] = [118.101, 24.551]
    const end: [number, number] = [118.105, 24.540]
    await store.addWaypoint(...start)
    await store.addWaypoint(...end)
    vi.spyOn(api, 'computeRoute').mockResolvedValue({
      coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct',
      blockedByProhibition: true, warning: '隧道禁止骑行，未找到可连通的骑行绕行',
      risks: [{ kind: 'tunnel', label: '隧道禁止骑行', access: 'prohibited', coordinates: [start, end], distanceM: 1200 }]
    })
    await store.setLegMode(0, 'cycle-low-climb')
    const { legs, waypoints } = useAppStore.getState()
    expect(legs[0]).toMatchObject({ coordinates: [], isDirectFallback: true })
    expect(navigationExportIssue(legs)).toBeTruthy()
    expect(waypoints.map(({ lon, lat }) => [lon, lat])).toEqual([start, end])
  })

  it('offers coverage preparation for an uncovered leg and retries the unchanged pins after the map is updated', async () => {
    const store = useAppStore.getState()
    const start: [number, number] = [121.44103, 28.65417]
    const end: [number, number] = [121.03284, 28.21950]
    const compute = vi.spyOn(api, 'computeRoute').mockResolvedValueOnce({
      coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct',
      routingIssue: { code: 'outside-coverage', stop: 1 },
      warning: '第 1 个路线点缺少地区路网'
    })
    await store.addWaypoint(...start)
    await store.addWaypoint(...end)
    const failed = useAppStore.getState().legs[0]
    expect(failed).toMatchObject({ coordinates: [], routingIssue: { code: 'outside-coverage', stop: 1 } })
    expect(canPrepareRoutingCoverage(failed)).toBe(true)
    expect(navigationExportIssue([failed])).toContain('补齐')
    store.setLocalRoutingStatus({ state: 'ready', revision: 'new-coverage' })
    await store.retryLeg(failed.id)
    const { legs, waypoints } = useAppStore.getState()
    expect(compute.mock.calls.map(([points]) => points)).toEqual([[start, end], [start, end]])
    expect(legs[0].routingIssue).toBeUndefined()
    expect(canPrepareRoutingCoverage(legs[0])).toBe(false)
    expect(waypoints.map(({ lon, lat }) => [lon, lat])).toEqual([start, end])
  })

  it('reports only solved roads and projects cues onto them while other sections remain drafts', () => {
    const coordinates: Coord[] = [[118, 24, 20], [118.005, 24, 30], [119, 24, 500]]
    const leg = { id: 'partial', fromIndex: 0, toIndex: 1, mode: 'cycle-main' as const, coordinates,
      distanceM: 100000, ascentM: 480, descentM: 0, parts: [
        { startIndex: 0, endIndex: 1, source: 'local-brouter' as const },
        { startIndex: 1, endIndex: 2, source: 'direct' as const }
      ] }
    useAppStore.setState({ legs: [leg, { ...leg, id: 'pending', fromIndex: 1, toIndex: 2, isPending: true }], cuePoints: [] })
    const store = useAppStore.getState()
    store.addCuePoint({ name: '补水', type: 'water', lon: 118.8, lat: 24 })
    const distanceM = Math.round(computeGeodesicLengthMeters(coordinates.slice(0, 2)))
    expect(store.getRoutePlan()).toMatchObject({ totalDistanceM: distanceM, totalAscentM: 10, totalDescentM: 0, cuePoints: [{ distanceM }] })
    useAppStore.setState({ legs: [{ ...leg, isPending: true }] })
    expect(store.getRoutePlan()).toMatchObject({ totalDistanceM: 0, totalAscentM: 0, cuePoints: [{ distanceM: 0 }] })
  })

  it('restores reviewed routes from history and removes old review geometry from both stacks after a privacy change', async () => {
    const project: ProjectStatePayload = { filePath: 'history.gpkg', fileSha256: '', journeys: [], records: [],
      segments: [], visits: [], decisions: [], releases: [], privacyZones: [] }
    const store = useAppStore.getState()
    store.setProject(project)
    await store.addWaypoint(118.1, 24.2)
    await store.addWaypoint(118.2, 24.2)
    const leg = useAppStore.getState().legs[0]
    const review: RouteReview = { reason: 'structure', label: '桥梁', amapUrl: 'https://www.amap.com',
      options: [{ id: 'current', mode: 'cycle-main', coordinates: leg.coordinates, distanceM: leg.distanceM }] }
    useAppStore.setState({ legs: [{ ...leg, review }] })
    await store.addWaypoint(118.3, 24.2)
    await store.addWaypoint(118.4, 24.2)
    store.undoPlanner()
    expect(useAppStore.getState().legs[0].review).toEqual(review)
    store.setProject({ ...project, privacyZones: [{ zoneId: 'p1', name: 'Private', shapeType: 'circle',
      coordinates: [[118.1, 24.2]], radiusM: 100, exitGates: [], enabled: true, createdAt: '' }] })
    expect(useAppStore.getState().legs[0].review).toBeUndefined()
    store.redoPlanner()
    expect(useAppStore.getState().legs[0].review).toBeUndefined()
    store.undoPlanner()
    store.undoPlanner()
    expect(useAppStore.getState().legs[0].review).toBeUndefined()
    useAppStore.setState({ project: null, undoStack: [], redoStack: [] })
  })

  it('refreshes only the requested leg, even on a cache hit or a double click', async () => {
    const store = useAppStore.getState()
    for (const x of [116.3, 116.4, 116.5, 116.6]) await store.addWaypoint(x, 39.9)
    const [first, middle, last] = useAppStore.getState().legs
    const selected = { ...first, selectedAlternativeId: 'rider-choice', originalPath: routeGeometry(first) }
    useAppStore.setState({ legs: [selected, middle, last] })
    let finish!: (result: RouteResult) => void
    const compute = vi.spyOn(api, 'computeRoute').mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const job = store.retryLeg(middle.id)
    await store.retryLeg(middle.id)
    expect(compute).toHaveBeenCalledTimes(1)
    expect(compute.mock.calls[0][0]).toEqual([[116.4, 39.9], [116.5, 39.9]])
    expect(store.isLegRouting(middle.id)).toBe(true)
    expect(store.isLegRouting(last.id)).toBe(false)
    expect(useAppStore.getState().legs[1]).toBe(middle)
    finish({ ...routeGeometry(middle), distanceM: 7800, source: 'local-brouter' })
    await job
    const refreshed = useAppStore.getState().legs
    expect(refreshed[0]).toBe(selected)
    expect(refreshed[1]).toMatchObject({ id: middle.id, distanceM: 7800 })
    expect(refreshed[2]).toBe(last)
    expect(useAppStore.getState().isRouting).toBe(false)
  })

  it.each(['rejected', 'temporarily unavailable'] as const)('isolates a %s refresh and ignores a late result after clearing', async (failure) => {
    const store = useAppStore.getState()
    for (const x of [116.3, 116.4, 116.5, 116.6]) await store.addWaypoint(x, 39.9)
    const [first, middle, last] = useAppStore.getState().legs
    let finish!: (result: RouteResult) => void
    const compute = vi.spyOn(api, 'computeRoute')
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    if (failure === 'rejected') compute.mockRejectedValueOnce(new Error('offline'))
    else compute.mockResolvedValueOnce({ ...routeGeometry(middle), source: 'direct', transientFailure: true })
    const pending = store.retryLeg(last.id)
    await store.retryLeg(middle.id)
    expect(compute).toHaveBeenCalledTimes(2)
    expect(store.isLegRouting(middle.id)).toBe(false)
    expect(store.isLegRouting(last.id)).toBe(true)
    const afterFailure = useAppStore.getState()
    expect(afterFailure.legs[0]).toBe(first)
    expect(afterFailure.legs[1]).toBe(middle)
    expect(afterFailure.legs[2]).toBe(last)
    expect(afterFailure.isRouting).toBe(true)
    store.clearRoute()
    finish({ ...routeGeometry(last), distanceM: 5000, source: 'local-brouter' })
    await pending
    expect(useAppStore.getState().legs).toHaveLength(0)
    expect(useAppStore.getState().isRouting).toBe(false)
    await store.addWaypoint(116.5, 39.9)
    await store.addWaypoint(116.6, 39.9)
    expect(useAppStore.getState().legs[0].distanceM).toBe(last.distanceM)
  })

  it('downgrades a previously solved segment once a retry finds an explicit restriction', async () => {
    const store = useAppStore.getState()
    for (const x of [116.3, 116.4, 116.5]) await store.addWaypoint(x, 39.9)
    const [first, second] = useAppStore.getState().legs
    vi.spyOn(api, 'computeRoute').mockResolvedValueOnce({
      ...routeGeometry(first), source: 'direct', risks: [{
        kind: 'bridge', access: 'prohibited', label: '桥梁禁止骑行', coordinates: first.coordinates, distanceM: first.distanceM
      }]
    })
    await store.retryLeg(first.id)
    const { legs } = useAppStore.getState()
    expect(legs[0]).toMatchObject({ isDirectFallback: true, risks: [{ access: 'prohibited' }] })
    expect(legs[1]).toBe(second)
  })

  it('releases only a stalled IPC leg, shows an actionable timeout and rejects its late reply', async () => {
    vi.useFakeTimers()
    try {
      const store = useAppStore.getState()
      await store.addWaypoint(116.3, 39.9)
      await store.addWaypoint(116.4, 39.9)
      let late!: (result: RouteResult) => void
      const compute = vi.spyOn(api, 'computeRoute').mockImplementationOnce(() => new Promise((resolve) => { late = resolve }))
      const cancel = vi.spyOn(api, 'cancelRoute')
      const waiting = store.addWaypoint(116.5, 39.9)
      await store.addWaypoint(116.6, 39.9)
      const [first, pending, last] = useAppStore.getState().legs
      const confirmedM = store.getRoutePlan().totalDistanceM
      expect(store.isLegRouting(pending.id)).toBe(true)
      expect(store.isLegRouting(last.id)).toBe(false)
      const request = compute.mock.calls[0][2]
      const key = typeof request === 'string' ? request : request?.requestKey
      expect(key).toBeTruthy()
      await vi.advanceTimersByTimeAsync(71_000)
      await waiting
      const state = useAppStore.getState()
      expect(state.isRouting).toBe(false)
      expect(state.legs[0]).toBe(first)
      expect(state.legs[2]).toBe(last)
      expect(state.legs[1]).toMatchObject({ id: pending.id, isDirectFallback: true, distanceM: 0, warning: expect.stringContaining('超时') })
      expect(state.legs[1].isPending).toBeUndefined()
      expect(store.getRoutePlan().totalDistanceM).toBe(confirmedM)
      expect(cancel).toHaveBeenCalledExactlyOnceWith(key)
      await store.retryLeg(pending.id)
      const recovered = useAppStore.getState().legs[1]
      expect(recovered.isDirectFallback).toBeUndefined()
      late({ ...routeGeometry(recovered), distanceM: 7, source: 'online-brouter' })
      await vi.advanceTimersByTimeAsync(1)
      expect(useAppStore.getState().legs[1]).toBe(recovered)
      expect(useAppStore.getState().legs[0]).toBe(first)
      expect(useAppStore.getState().legs[2]).toBe(last)
    } finally {
      vi.useRealTimers()
    }
  })

  it('settles pending work when the planner is cleared even if the IPC connection never replies', async () => {
    const store = useAppStore.getState()
    await store.addWaypoint(116.3, 39.9)
    let receive!: (stage: RouteProgressStage) => void
    const unsubscribe = vi.fn()
    vi.spyOn(api, 'onRouteProgress').mockImplementationOnce((_key, listener) => {
      receive = listener
      return unsubscribe
    })
    vi.spyOn(api, 'computeRoute').mockImplementationOnce(() => new Promise(() => {}))
    vi.spyOn(api, 'cancelRoute').mockRejectedValueOnce(new Error('IPC closed'))
    const waiting = store.addWaypoint(116.4, 39.9)
    receive('preparing-coverage')
    expect(useAppStore.getState().isRouting).toBe(true)
    store.clearRoute()
    await waiting
    receive('routing')
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(useAppStore.getState().routeProgress).toEqual({})
    expect(useAppStore.getState().isRouting).toBe(false)
    expect(useAppStore.getState().legs).toEqual([])
  })

  it('allows automatic coverage to run longer than normal routing and blocks navigation until the replacement arrives', async () => {
    vi.useFakeTimers()
    try {
      const store = useAppStore.getState()
      await store.addWaypoint(116.3, 39.9)
      await store.addWaypoint(116.4, 39.9)
      const original = useAppStore.getState().legs[0]
      const result = { ...routeGeometry(original), source: 'local-go' as const }
      let receive!: (stage: RouteProgressStage, tile?: RoutingTileProgress) => void
      let complete!: (route: RouteResult) => void
      const unsubscribe = vi.fn()
      vi.spyOn(api, 'onRouteProgress').mockImplementationOnce((_key, listener) => {
        receive = listener
        return unsubscribe
      })
      vi.spyOn(api, 'computeRoute').mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
      const waiting = store.retryLeg(original.id)
      receive('preparing-coverage', { tile: 'E115_N35.rd5', downloadedBytes: 0, totalBytes: 2000 })
      await vi.advanceTimersByTimeAsync(31_000)
      expect(store.isLegRouting(original.id)).toBe(true)
      expect(useAppStore.getState().routeProgress[original.id]).toBe('preparing-coverage')
      expect(navigationExportIssue(store.getRoutePlan().legs)).toContain('未完成')
      receive('preparing-coverage', { tile: 'E115_N35.rd5', downloadedBytes: 2000, totalBytes: 2000 })
      expect(useAppStore.getState().routeTileProgress[original.id]?.downloadedBytes).toBe(2000)
      receive('routing')
      expect(useAppStore.getState().routeTileProgress).toEqual({})
      receive('preparing-coverage', { tile: 'E120_N35.rd5', downloadedBytes: 500 })
      expect(useAppStore.getState().routeProgress[original.id]).toBe('preparing-coverage')
      expect(useAppStore.getState().routeTileProgress[original.id]?.tile).toBe('E120_N35.rd5')
      receive('routing')
      await vi.advanceTimersByTimeAsync(29_000)
      expect(store.isLegRouting(original.id)).toBe(true)
      expect(navigationExportIssue(store.getRoutePlan().legs)).toBeTruthy()
      complete(result)
      await waiting
      expect(useAppStore.getState().routeProgress).toEqual({})
      expect(navigationExportIssue(store.getRoutePlan().legs)).toBeUndefined()
      expect(unsubscribe).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels the selected tile download and ignores progress and results from its replaced request', async () => {
    const store = useAppStore.getState()
    await store.addWaypoint(116.3, 39.9)
    let receive!: (stage: RouteProgressStage, tile?: RoutingTileProgress) => void
    let complete!: (result: RouteResult) => void
    const unsubscribe = vi.fn()
    const progress = vi.spyOn(api, 'onRouteProgress').mockImplementationOnce((_key, listener) => {
      receive = listener
      return unsubscribe
    })
    vi.spyOn(api, 'computeRoute').mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
    const cancel = vi.spyOn(api, 'cancelRoute')
    const waiting = store.addWaypoint(116.4, 39.9)
    const [pending] = useAppStore.getState().legs
    receive('preparing-coverage', { tile: 'E115_N35.rd5', downloadedBytes: 0 })
    store.cancelLegDownload(pending.id)
    await waiting
    expect(cancel).toHaveBeenCalledExactlyOnceWith(progress.mock.calls[0][0])
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(useAppStore.getState().legs[0]).toMatchObject({ id: pending.id, isDirectFallback: true,
      warning: expect.stringContaining('取消') })
    expect(store.isLegRouting(pending.id)).toBe(false)
    expect(useAppStore.getState().routeTileProgress).toEqual({})

    await store.retryLeg(pending.id)
    const [replacement] = useAppStore.getState().legs
    receive('preparing-coverage', { tile: 'E115_N35.rd5', downloadedBytes: 500 })
    complete({ ...routeGeometry(replacement), distanceM: 1, source: 'local-brouter' })
    await Promise.resolve()
    expect(useAppStore.getState().routeTileProgress).toEqual({})
    expect(useAppStore.getState().legs[0]).toBe(replacement)
  })

  it('shows online routing and the automatic local fallback on the same request', async () => {
    const store = useAppStore.getState()
    const start: [number, number] = [14.40, 50.08]
    const end: [number, number] = [14.43, 50.08]
    await store.addWaypoint(...start)
    let receive!: (stage: RouteProgressStage, tile?: RoutingTileProgress) => void
    let complete!: (route: RouteResult) => void
    vi.spyOn(api, 'onRouteProgress').mockImplementationOnce((_key, listener) => {
      receive = listener
      return () => {}
    })
    const cancel = vi.spyOn(api, 'cancelRoute')
    const compute = vi.spyOn(api, 'computeRoute').mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
    const waiting = store.addWaypoint(...end)
    const [{ id }] = useAppStore.getState().legs
    const tile = { tile: 'E10_N50.rd5', downloadedBytes: 0 }
    receive('routing-online')
    expect(useAppStore.getState().routeProgress[id]).toBe('routing-online')
    receive('preparing-coverage', tile)
    receive('preparing-coverage', { ...tile, downloadedBytes: 40 })
    expect(useAppStore.getState().routeTileProgress[id]).toMatchObject({ tile: tile.tile, downloadedBytes: 40 })
    receive('routing')
    expect(useAppStore.getState().routeTileProgress).toEqual({})
    complete({ coordinates: [start, end], source: 'local-brouter', distanceM: 2500, ascentM: 0, descentM: 0 })
    await waiting
    const [leg] = useAppStore.getState().legs
    expect(compute).toHaveBeenCalledTimes(1)
    expect(cancel).not.toHaveBeenCalled()
    expect(leg).toMatchObject({ id, parts: [{ source: 'local-brouter' }] })
    expect(await renderSourceBadge(leg)).not.toContain('BRouter')
    expect(useAppStore.getState().routeProgress).toEqual({})
  })

  it('describes this leg’s coverage, privacy, fallback and checks without consulting another request', async () => {
    const store = useAppStore.getState()
    await store.addWaypoint(115.83, 28.68)
    await store.addWaypoint(115.89, 28.68)
    const [leg] = useAppStore.getState().legs
    const review: RouteReview = { reason: 'structure', label: '桥梁', options: [], amapUrl: '',
      amapCheck: { status: 'detour', detail: '绕行' } }
    const diagnostics = { policy: 'online' as const, attempts: [{ target: 'public' as const, result: 'http-error' as const,
      httpStatus: 403 }], cached: true, downloaded: true }
    const online = JSON.stringify(routeLog('route-job:1', { ...leg, review, diagnostics }, 0))
    for (const label of ['已缓存', 'HTTP 403', '已补图', '在线回退', '高德 · 建议绕行']) expect(online).toContain(label)
    const reused = routeLog('route-job:3', { ...leg, review, diagnostics: { ...diagnostics, reused: true } }, 0)
    expect(reused.source).toContain('路线复用')
    expect(reused.details.join(' ')).not.toContain('HTTP 403')
    const local = JSON.stringify(routeLog('route-job:2', { ...leg, diagnostics: { policy: 'privacy', attempts: [], bundled: true },
      review: { ...review, amapCheck: { status: 'unavailable', detail: '本段仅使用本地算路，未请求高德' } } }, 0))
    for (const label of ['内置', '隐私保护', '高德 · 未完成']) expect(local).toContain(label)
    expect(local).not.toContain('HTTP 403')
    expect(local).not.toContain('服务未完成')
  })

  it('retries with original pins and preserves the online result if the replacement fails', async () => {
    const store = useAppStore.getState()
    const start: [number, number] = [-0.135, 51.50]
    const end: [number, number] = [-0.12, 51.511]
    const online = { coordinates: [[-0.131, 51.50], end] as Coord[], source: 'online-brouter' as const,
      distanceM: 2500, ascentM: 0, descentM: 0 }
    const compute = vi.spyOn(api, 'computeRoute').mockResolvedValueOnce(online)
    await store.addWaypoint(...start)
    await store.addWaypoint(...end)
    const [oldRoute] = useAppStore.getState().legs
    expect(await renderSourceBadge(oldRoute)).not.toContain('BRouter')
    compute.mockResolvedValueOnce({ coordinates: [], source: 'direct', distanceM: 0, ascentM: 0, descentM: 0,
      transientFailure: true, routingIssue: { code: 'outside-coverage' } })
    await store.retryLeg(oldRoute.id)
    expect(compute).toHaveBeenLastCalledWith([start, end], oldRoute.mode, expect.anything())
    expect(useAppStore.getState().legs[0]).toBe(oldRoute)
    await store.retryLeg(oldRoute.id)
    const [local] = useAppStore.getState().legs
    expect(local.parts?.map(({ source }) => source)).toEqual(['local-brouter'])
    expect(await renderSourceBadge(local)).not.toContain('BRouter')
  })

  it('identifies drag edits for public network debounce', async () => {
    const store = useAppStore.getState()
    const start: [number, number] = [14.40, 50.08]
    const end: [number, number] = [14.43, 50.08]
    const solve = async (coordinates: [number, number][]): Promise<RouteResult> => ({ coordinates,
      source: 'online-brouter', distanceM: 2500, ascentM: 0, descentM: 0 })
    const compute = vi.spyOn(api, 'computeRoute').mockImplementation(solve)
    await store.addWaypoint(...start)
    await store.addWaypoint(...end)
    const shifted: [number, number] = [14.44, 50.09]
    await store.moveWaypoint(1, ...shifted)
    expect(compute).toHaveBeenLastCalledWith([start, shifted], 'cycle-main', expect.objectContaining({ dragEdit: true }))
  })

  it.each(['cycle-main', 'cycle-shortest'] as const)('keeps cache entries separate across strategies for %s', async (mode) => {
    const store = useAppStore.getState()
    const start: [number, number] = [14.40, 50.08], end: [number, number] = [14.43, 50.08]
    const compute = vi.spyOn(api, 'computeRoute').mockImplementation(async (points, strategy) => {
      const climb = strategy === 'cycle-low-climb' ? 10 : 38
      return { coordinates: [points[0], [14.415, 50.08, climb], points[1]],
        distanceM: 2200, ascentM: climb, descentM: climb, source: 'local-brouter' }
    })
    store.setDefaultRoutingMode(mode)
    await store.addWaypoint(...start)
    await store.addWaypoint(...end)
    expect(useAppStore.getState().legs[0].ascentM).toBe(38)
    await store.setCyclingStrategy('cycle-low-climb')
    expect(useAppStore.getState().legs[0].ascentM).toBe(10)
    await store.setCyclingStrategy(mode)
    expect(compute.mock.calls.map((call) => call[1])).toEqual([mode, 'cycle-low-climb'])
    expect(useAppStore.getState().legs[0].ascentM).toBe(38)
    expect(useAppStore.getState().legs[0].ascentM).toBe(38)
    expect(useAppStore.getState().waypoints.map(({ lon, lat }) => [lon, lat])).toEqual([start, end])
  })

  it('keeps one watchdog deadline for a leg across tile progress and follow-up downloads', async () => {
    vi.useFakeTimers()
    try {
      const store = useAppStore.getState()
      await store.addWaypoint(116.3, 39.9)
      let receive!: (stage: RouteProgressStage, tile?: RoutingTileProgress) => void
      vi.spyOn(api, 'onRouteProgress').mockImplementationOnce((_key, listener) => {
        receive = listener
        return () => {}
      })
      vi.spyOn(api, 'computeRoute').mockImplementationOnce(() => new Promise(() => {}))
      const cancel = vi.spyOn(api, 'cancelRoute')
      const waiting = store.addWaypoint(116.4, 39.9)
      const [leg] = useAppStore.getState().legs
      receive('preparing-coverage', { tile: 'E115_N35.rd5', downloadedBytes: 0 })
      await vi.advanceTimersByTimeAsync(480_000)
      expect(store.isLegRouting(leg.id)).toBe(true)
      receive('preparing-coverage', { tile: 'E115_N35.rd5', downloadedBytes: 1000 })
      receive('routing')
      receive('preparing-coverage', { tile: 'E120_N35.rd5', downloadedBytes: 0 })
      await vi.advanceTimersByTimeAsync(11_000)
      expect(store.isLegRouting(leg.id)).toBe(false)
      await waiting
      expect(cancel).toHaveBeenCalledOnce()
      expect(useAppStore.getState().routeTileProgress).toEqual({})
      expect(useAppStore.getState().legs[0].routingIssue?.code).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a verified portion and its known prohibition when a draft retry cannot reach the service', async () => {
    const store = useAppStore.getState()
    await store.addWaypoint(116.3, 39.9)
    await store.addWaypoint(116.4, 39.9)
    const leg = useAppStore.getState().legs[0]
    const cut = Math.floor(leg.coordinates.length / 2)
    const partial = { ...leg, isDirectFallback: true,
      parts: [{ startIndex: 0, endIndex: cut, source: 'local-brouter' as const },
        { startIndex: cut, endIndex: leg.coordinates.length - 1, source: 'direct' as const }],
      risks: [{ kind: 'bridge' as const, access: 'prohibited' as const, label: '桥梁禁止骑行',
        coordinates: leg.coordinates.slice(cut), distanceM: 600 }] }
    useAppStore.setState({ legs: [partial] })
    const knownM = store.getRoutePlan().totalDistanceM
    expect(knownM).toBeGreaterThan(0)
    vi.spyOn(api, 'computeRoute').mockResolvedValueOnce({ ...routeGeometry(leg), source: 'direct', transientFailure: true })
    await store.retryLeg(leg.id)
    expect(useAppStore.getState().legs[0]).toBe(partial)
    expect(store.getRoutePlan().totalDistanceM).toBe(knownM)
  })

  it('does not keep old geometry when changing strategy discovers a prohibition on that road', async () => {
    const store = useAppStore.getState()
    const originalMode = store.defaultRoutingMode
    store.setDefaultRoutingMode('cycle-main')
    await store.addWaypoint(116.3, 39.9)
    await store.addWaypoint(116.4, 39.9)
    const [first] = useAppStore.getState().legs
    vi.spyOn(api, 'computeRoute').mockResolvedValueOnce({
      ...routeGeometry(first), source: 'direct', risks: [{
        kind: 'bridge', access: 'prohibited', label: '桥梁禁止骑行', coordinates: first.coordinates, distanceM: first.distanceM
      }]
    })
    await store.setCyclingStrategy('cycle-shortest')
    expect(useAppStore.getState().legs[0]).toMatchObject({ isDirectFallback: true, risks: [{ access: 'prohibited' }] })
    store.setDefaultRoutingMode(originalMode)
  })

  it('uses a waypoint override for one departure and restores it across undo and redo', async () => {
    const store = useAppStore.getState()
    const initialDefault = store.defaultRoutingMode
    store.setDefaultRoutingMode('cycle-main')
    await store.addWaypoint(117.11, 24.11)
    await store.setWaypointMode(0, 'ferry')
    expect(computeRouteCalls).toBe(0)
    await store.addWaypoint(117.21, 24.12)
    expect(useAppStore.getState().legs[0].mode).toBe('ferry')
    expect(useAppStore.getState().waypoints[0].nextMode).toBeUndefined()
    store.undoPlanner()
    expect(useAppStore.getState().waypoints[0].nextMode).toBe('ferry')
    store.redoPlanner()
    await store.addWaypoint(117.31, 24.13)
    expect(useAppStore.getState().legs.map((l) => l.mode)).toEqual(['ferry', 'cycle-main'])
    await store.setWaypointMode(0, 'cycle-shortest')
    expect(useAppStore.getState().legs.map((l) => l.mode)).toEqual(['cycle-shortest', 'cycle-main'])
    store.undoPlanner()
    expect(useAppStore.getState().legs[0].mode).toBe('ferry')
    expect(useAppStore.getState().defaultRoutingMode).toBe('cycle-main')
    await store.setWaypointMode(2, 'freehand')
    await store.setWaypointMode(2)
    expect(useAppStore.getState().waypoints[2].nextMode).toBeUndefined()
    store.setDefaultRoutingMode(initialDefault)
  })

  it('undoes the last stop instead of a global strategy change, preserving the ferry on redo', async () => {
    const store = useAppStore.getState()
    const originalMode = store.defaultRoutingMode
    store.setDefaultRoutingMode('cycle-main')
    await store.addWaypoint(117.1, 24.1)
    await store.addWaypoint(117.15, 24.11)
    await store.setWaypointMode(1, 'ferry')
    await store.addWaypoint(117.22, 24.13)
    const { legs, undoStack } = useAppStore.getState()
    const calls = computeRouteCalls
    await store.setCyclingStrategy('cycle-low-climb')
    const changed = useAppStore.getState()
    expect(computeRouteCalls).toBe(calls + 1)
    expect(changed.defaultRoutingMode).toBe('cycle-main')
    expect(changed.legs[0].mode).toBe('cycle-low-climb')
    expect(changed.legs[1]).toBe(legs[1])
    expect(changed.undoStack).toHaveLength(undoStack.length)
    store.undoPlanner()
    await vi.waitFor(() => expect(useAppStore.getState().isRouting).toBe(false))
    expect(useAppStore.getState().legs.map(l => l.mode)).toEqual(['cycle-low-climb'])
    expect(useAppStore.getState().waypoints.at(-1)?.nextMode).toBe('ferry')
    expect(computeRouteCalls).toBe(calls + 1)
    store.redoPlanner()
    expect(useAppStore.getState().legs.map(l => l.mode)).toEqual(['cycle-low-climb', 'ferry'])
    store.setDefaultRoutingMode(originalMode)
  })

  it('restores a moved pin under its newer single-leg strategy, using the cached matching road', async () => {
    const state = useAppStore.getState
    const compute = api.computeRoute.bind(api)
    const solve = vi.spyOn(api, 'computeRoute').mockImplementation(async (points, mode) => {
      const r = await compute(points, mode)
      if (mode === 'cycle-low-climb') r.coordinates[250][1] += 0.002
      return r
    })
    state().setDefaultRoutingMode('cycle-main')
    for (const x of [117.1, 117.15, 117.2]) await state().addWaypoint(x, 24.1)
    await state().setLegMode(1, 'cycle-low-climb')
    const cached = state().legs[1].coordinates
    await state().setLegMode(1, 'cycle-main')
    await state().moveWaypoint(2, 117.23, 24.12)
    await state().setLegMode(1, 'cycle-low-climb')
    const moved = state().legs[1].coordinates
    solve.mockClear()
    state().undoPlanner()
    await vi.waitFor(() => expect(state().isRouting).toBe(false))
    expect(state().waypoints[2].lon).toBe(117.2)
    expect(state().legs.map(l => l.mode)).toEqual(['cycle-main', 'cycle-low-climb'])
    expect(state().legs[1].coordinates).toEqual(cached)
    state().setDefaultRoutingMode('cycle-shortest')
    state().redoPlanner()
    expect(state().waypoints[2].lon).toBe(117.23)
    expect(state().legs[1].coordinates).toEqual(moved)
    expect(state().defaultRoutingMode).toBe('cycle-shortest')
    expect(solve).not.toHaveBeenCalled()
    state().setDefaultRoutingMode('cycle-main')
  })

  it('keeps redo after changing all, one segment and the next departure, re-solving stale geometry', async () => {
    const state = useAppStore.getState
    state().setDefaultRoutingMode('cycle-main')
    for (const x of [117.1, 117.15, 117.2]) await state().addWaypoint(x, 24.1)
    await state().moveWaypoint(1, 117.16, 24.12)
    state().undoPlanner()
    const depth = state().undoStack.length
    await state().setCyclingStrategy('cycle-shortest')
    await state().setLegMode(0, 'cycle-low-climb')
    await state().setWaypointMode(2, 'cycle-shortest')
    expect(state().undoStack).toHaveLength(depth)
    expect(state().redoStack).toHaveLength(1)
    const solve = vi.spyOn(api, 'computeRoute')
    state().redoPlanner()
    await vi.waitFor(() => expect(state().isRouting).toBe(false))
    expect(solve.mock.calls.map(([points, mode]) => [points, mode])).toEqual([
      [[[117.1, 24.1], [117.16, 24.12]], 'cycle-low-climb'],
      [[[117.16, 24.12], [117.2, 24.1]], 'cycle-shortest']
    ])
    expect(state().legs.map(l => l.mode)).toEqual(['cycle-low-climb', 'cycle-shortest'])
    expect(state().waypoints[2].nextMode).toBe('cycle-shortest')
    state().undoPlanner()
    expect(state().waypoints[1].lon).toBe(117.15)
    expect(state().legs.map(l => l.mode)).toEqual(['cycle-low-climb', 'cycle-shortest'])
  })

  it('commits every completed strategy change while keeping a stalled leg ready for its own retry', async () => {
    const store = useAppStore.getState()
    store.setDefaultRoutingMode('cycle-main')
    for (const x of [118.1, 118.2, 118.3, 118.4, 118.5]) await store.addWaypoint(x, 24)
    store.setDefaultRoutingMode('cycle-shortest')
    const before = useAppStore.getState().legs
    const previousErrors = useAppStore.getState().toasts.filter((toast) => toast.type === 'error')
    const compute = api.computeRoute.bind(api)
    const requests = vi.spyOn(api, 'computeRoute').mockImplementation((points, mode) =>
      points[0][0] === 118.2 ? new Promise(() => {}) : compute(points, mode))
    vi.useFakeTimers()
    try {
      const changing = store.setCyclingStrategy('cycle-low-climb')
      expect(useAppStore.getState().legs.every((leg) => leg.requestedMode === 'cycle-low-climb')).toBe(true)
      await vi.advanceTimersByTimeAsync(24_000)
      await changing
    } finally {
      vi.useRealTimers()
    }
    const { defaultRoutingMode, legs, isRouting } = useAppStore.getState()
    expect(requests).toHaveBeenCalledTimes(4)
    expect(defaultRoutingMode).toBe('cycle-shortest')
    expect(isRouting).toBe(false)
    expect(legs.map((leg) => leg.mode)).toEqual(['cycle-low-climb', 'cycle-main', 'cycle-low-climb', 'cycle-low-climb'])
    expect(legs[1]).toMatchObject({ coordinates: before[1].coordinates, requestedMode: 'cycle-low-climb', strategyIssue: expect.any(String) })
    expect(useAppStore.getState().toasts.filter((t) => t.type === 'error')).toEqual(previousErrors)
    requests.mockRestore()
    await store.retryLeg(legs[1].id)
    const completed = useAppStore.getState().legs
    expect(completed.every((leg) => leg.mode === 'cycle-low-climb' && !leg.requestedMode)).toBe(true)
    expect(completed[3]).toBe(legs[3])
  })

  it('keeps editable stops but never counts or exports a cycling leg beyond 250 km', async () => {
    const store = useAppStore.getState()
    store.setDefaultRoutingMode('cycle-main')
    await store.addWaypoint(118, 24)
    await store.addWaypoint(121, 24)
    let route = store.getRoutePlan()
    expect(computeRouteCalls).toBe(0)
    expect(route.waypoints).toHaveLength(2)
    expect(route.totalDistanceM).toBe(0)
    expect(route.legs[0]).toMatchObject({ coordinates: [], limitExceededM: expect.any(Number) })
    expect(navigationExportIssue(route.legs)).toBe(ROUTE_LEG_LIMIT_MESSAGE)

    store.clearRoute()
    await store.addWaypoint(118, 24)
    const coordinates: Coord[] = [[118, 24], [118, 25.3], [118.1, 24]]
    vi.spyOn(api, 'computeRoute').mockResolvedValueOnce({ coordinates, source: 'online-brouter',
      distanceM: Math.round(computeGeodesicLengthMeters(coordinates)), ascentM: 0, descentM: 0 })
    await store.addWaypoint(118.1, 24)
    route = store.getRoutePlan()
    expect(route.legs[0].limitExceededM).toBeGreaterThan(ROUTE_LEG_LIMIT_M)
    expect(route.legs[0].coordinates).toEqual([])
    expect(route.totalDistanceM).toBe(0)
    expect(navigationExportIssue(route.legs)).toBe(ROUTE_LEG_LIMIT_MESSAGE)
  })

  it('commits a dragged road as one hidden bend, retaining the original segment when a later drag fails', async () => {
    const store = useAppStore.getState()
    for (const lon of [118.1, 118.15, 118.2]) await store.addWaypoint(lon, 24.2)
    const original = useAppStore.getState()
    const leg = original.legs[0]
    const [x, y] = leg.coordinates[250]
    const bend = prepareLegBend(leg, [x, y])!
    expect(bend).toMatchObject({ viaIndex: 0, replace: false })
    const target: [number, number] = [x, y + 0.005]
    await store.reshapeLeg(leg, bend.viaIndex, bend.replace, target)
    const changed = useAppStore.getState()
    expect(changed.waypoints).toBe(original.waypoints)
    expect(changed.legs[0].viaCoords).toEqual([target])
    expect(changed.legs[1]).toBe(original.legs[1])
    expect(lastComputeRouteWaypoints[1]).toEqual(target)
    const nextBend = prepareLegBend(changed.legs[0], target)!
    expect(nextBend).toMatchObject({ viaIndex: 0, replace: true })

    vi.spyOn(api, 'computeRoute').mockResolvedValueOnce({
      coordinates: [[118.1, 24.2], [118.15, 24.2]], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct'
    })
    await store.reshapeLeg(changed.legs[0], nextBend.viaIndex, nextBend.replace, [x + 0.001, y + 0.005])
    expect(useAppStore.getState().legs).toBe(changed.legs)
    expect(useAppStore.getState().undoStack).toBe(changed.undoStack)
    expect(useAppStore.getState().isRouting).toBe(false)
    store.undoPlanner()
    expect(useAppStore.getState().legs).toEqual(original.legs)
  })

  it('replaces repeated drag pins, returns to the original corridor, and clears one or all pins across history', async () => {
    const store = useAppStore.getState()
    const leg = () => useAppStore.getState().legs[0]
    await store.addWaypoint(118.1, 24.2)
    await store.addWaypoint(118.15, 24.2)
    const pos = (i: number) => leg().coordinates[i].slice(0, 2) as [number, number]
    const origin = pos(250), returning = pos(265)
    const first: [number, number] = [origin[0], origin[1] + 0.01]
    const second: [number, number] = [origin[0], origin[1] + 0.015]
    await store.reshapeLeg(leg(), 0, false, first, origin)
    await store.reshapeLeg(leg(), 0, true, second, first)
    expect(leg().viaCoords).toEqual([second])
    await store.reshapeLeg(leg(), 0, true, returning, second)
    expect(leg().viaCoords).toBeUndefined()
    store.undoPlanner()
    expect(leg().viaCoords).toEqual([second])
    store.redoPlanner()
    expect(leg().viaCoords).toBeUndefined()
    await store.reshapeLeg(leg(), 0, false, second, origin)
    const before: [number, number] = [118.112, 24.207]
    await store.reshapeLeg(leg(), 0, false, before, pos(245))
    await store.setLegMode(0, 'cycle-low-climb')
    expect(leg().viaCoords).toEqual([before, second])
    await store.retryLeg(leg().id)
    expect(lastComputeRouteWaypoints.slice(1, -1)).toEqual([before, second])
    await store.clearLegBends(leg(), 0)
    expect(leg().viaCoords).toEqual([second])
    await store.clearLegBends(leg())
    expect(lastComputeRouteWaypoints).toEqual([[118.1, 24.2], [118.15, 24.2]])
    expect(leg().viaCoords).toBeUndefined()
    expect(leg().mode).toBe('cycle-low-climb')
    store.undoPlanner()
    expect(leg().viaCoords).toEqual([second])
  })

  it('drops solver-rejected pins from subsequent refreshes and from leg cache identity', async () => {
    const store = useAppStore.getState()
    const leg = () => useAppStore.getState().legs[0]
    await store.addWaypoint(118.1, 24.2)
    await store.addWaypoint(118.15, 24.2)
    const rejected: [number, number] = [118.12, 24.21]
    vi.spyOn(api, 'computeRoute').mockResolvedValueOnce({ coordinates: leg().coordinates,
      distanceM: 5200, ascentM: 5, descentM: 5, source: 'local-brouter', removedShapeIndices: [0] })
    await store.reshapeLeg(leg(), 0, false, rejected)
    expect(leg().viaCoords).toBeUndefined()
    await store.retryLeg(leg().id)
    expect(lastComputeRouteWaypoints).toHaveLength(2)
    await store.reshapeLeg(leg(), 0, false, rejected)
    expect(leg().viaCoords).toEqual([rejected])
  })

  it('reuses synchronous alternatives for every strategy, returning preferences, pin moves and bend removal', async () => {
    const state = useAppStore.getState
    const review: RouteReview = { reason: 'strategy', label: '备选路线', options: [], amapUrl: '' }
    const compute = vi.spyOn(api, 'computeRoute').mockImplementation(async points => ({
      coordinates: points, distanceM: 4200, ascentM: 15, descentM: 9, source: 'local-brouter', review,
      diagnostics: { policy: 'covered', attempts: [] }
    }))
    state().setDefaultRoutingMode('cycle-main')
    await state().addWaypoint(118.1, 24.2)
    await state().addWaypoint(118.15, 24.2)
    await state().setCyclingStrategy('cycle-shortest')
    await state().setCyclingStrategy('cycle-low-climb')
    for (const mode of ['cycle-main', 'cycle-shortest', 'cycle-low-climb'] as const) {
      await state().setLegMode(0, mode)
      expect(state().legs[0]).toMatchObject({ mode, review, diagnostics: { reused: true } })
    }
    expect(compute).toHaveBeenCalledTimes(3)
    const original = state().passagePreferences
    await state().setPassagePreferences({ river: 'ferry', mountain: 'pass' })
    await state().setPassagePreferences(original)
    expect(compute).toHaveBeenCalledTimes(4)
    await state().moveWaypoint(1, 118.16, 24.21)
    await state().moveWaypoint(1, 118.15, 24.2)
    expect(compute).toHaveBeenCalledTimes(5)
    await state().reshapeLeg(state().legs[0], 0, false, [118.12, 24.21])
    expect(state().legs[0].viaCoords).toHaveLength(1)
    await state().clearLegBends(state().legs[0])
    expect(compute).toHaveBeenCalledTimes(6)
    expect(state().legs[0].viaCoords).toBeUndefined()
    expect(state().legs[0].diagnostics?.reused).toBe(true)
  })

  it('does not resurrect a deliberately cleared bend after an offline miss, retry or undo', async () => {
    const store = useAppStore.getState()
    const leg = () => useAppStore.getState().legs[0]
    await store.addWaypoint(118.1, 24.2)
    await store.addWaypoint(118.15, 24.2)
    const tip: [number, number] = [118.12, 24.21]
    await store.reshapeLeg(leg(), 0, false, tip)
    clearLegCacheForTests() // Simulate eviction of the route without the bend.
    vi.spyOn(api, 'computeRoute').mockRejectedValueOnce(Error('offline'))
    await store.clearLegBends(leg())
    expect(leg().viaCoords).toBeUndefined()
    expect(leg().isDirectFallback).toBe(true)
    await store.retryLeg(leg().id)
    expect(lastComputeRouteWaypoints).toEqual([[118.1, 24.2], [118.15, 24.2]])
    expect(leg().viaCoords).toBeUndefined()
    store.undoPlanner()
    expect(leg().viaCoords).toEqual([tip])
  })

  it('carries administrative levels into GeoJSON, clears moved names and suppresses private names on export', async () => {
    const store = useAppStore.getState()
    const project = { filePath: 'names.gpkg', privacyZones: [] } as unknown as ProjectStatePayload
    const previous = store.project
    try {
      store.setProject(project)
      await store.addWaypoint(118.1, 24.2)
      await store.addWaypoint(118.15, 24.2)
      const place = { title: '行政街道', subtitle: '上级区域' }
      useAppStore.setState(s => ({ waypoints: s.waypoints.map(w => ({ ...w, place })) }))
      expect(buildRouteGeoJson(store.getRoutePlan()).features[0].properties).toMatchObject({ fromPlace: place, toPlace: place })
      await store.moveWaypoint(1, 118.16, 24.2)
      expect(store.getRoutePlan().waypoints[1].place).toBeUndefined()
      store.setProject({ ...project, privacyZones: [{ shapeType: 'circle', radiusM: 100,
        coordinates: [[118.1, 24.2]], enabled: true, zoneId: 'home', exitGates: [], createdAt: '', name: '' }] })
      expect(store.getRoutePlan().waypoints[0].place).toBeUndefined()
      store.undoPlanner()
      expect(store.getRoutePlan().waypoints[0].place).toBeUndefined()
    } finally {
      useAppStore.setState({ project: previous })
    }
  })

  it('keeps selected physical modes on reversal and gives an explicitly drawn departure its own mode', async () => {
    const store = useAppStore.getState()
    await store.addWaypoint(117.12, 24.21)
    await store.setWaypointMode(0, 'ferry')
    await store.addWaypoint(117.22, 24.22)
    await store.setWaypointMode(1, 'cycle-shortest')
    await store.reverseRoute()
    expect(useAppStore.getState().legs[0].mode).toBe('ferry')
    expect(useAppStore.getState().waypoints.every((p) => !p.nextMode)).toBe(true)
    await store.setWaypointMode(1, 'cycle-main')
    store.addFreehandLeg([[117.12, 24.21], [117.125, 24.215], [117.13, 24.22]])
    expect(useAppStore.getState().legs[1].mode).toBe('freehand')
    expect(useAppStore.getState().waypoints[1].nextMode).toBeUndefined()
  })

  it('keeps strategies with their departure point when waypoints change order', async () => {
    const store = useAppStore.getState()
    for (const x of [117.1, 117.2, 117.3, 117.4]) await store.addWaypoint(x, 24.31)
    await store.setWaypointMode(0, 'ferry')
    await store.setWaypointMode(1, 'cycle-shortest')
    await store.setWaypointMode(2, 'freehand')
    await store.setWaypointMode(3, 'cycle-main')
    await store.reorderWaypoints(1, 3)
    expect(useAppStore.getState().legs.map((l) => l.mode)).toEqual(['ferry', 'freehand', 'cycle-main'])
    expect(useAppStore.getState().waypoints[2].nextMode).toBeUndefined()
    store.undoPlanner()
    expect(useAppStore.getState().waypoints[3].nextMode).toBe('cycle-main')
  })

  it('does not turn an inserted waypoint into another height observation on a sparse DEM spike', async () => {
    const store = useAppStore.getState()
    const at = (m: number) => 10 + m * 180 / (6371008.8 * Math.PI)
    const coordinates: Coord[] = [[0, 511.5], [83.8, 526], [605.2, 598.5], [882, 611.75],
      [1223.9, 513.25], [1260.5, 506], [1450.2, 488.75]].map(([m, z]) => [at(m), 0, z])
    await store.addWaypoint(at(0), 0)
    await store.addWaypoint(at(1450.2), 0)
    const [leg] = useAppStore.getState().legs
    useAppStore.setState({ legs: [{ ...leg, coordinates, parts: [
      { source: 'local-brouter', startIndex: 0, endIndex: coordinates.length - 1 }
    ] }] })
    const verify = () => {
      const plan = store.getRoutePlan()
      expect(plan.totalAscentM).toBe(0)
      expect(plan.legs.flatMap(l => l.risks?.filter(r => r.kind === 'steep'))).toEqual([])
    }
    verify()
    await store.insertWaypointAtLeg(0, at(1052.95), 0)
    expect(useAppStore.getState().legs).toHaveLength(2)
    expect(store.getRoutePlan().legs[0].coordinates.at(-1)).toHaveLength(2)
    verify()
    expect(store.mergeLegs(0, 1)).toBe(true)
    verify()
    store.undoPlanner()
    verify()
    expect(computeRouteCalls).toBe(1)
  })

  it('preserves unknown approach grades through on-route insertion, merge and undo', async () => {
    const store = useAppStore.getState()
    await store.addWaypoint(10, 0)
    await store.addWaypoint(10.004, 0)
    const [leg] = useAppStore.getState().legs
    const coordinates: Coord[] = [[10, 0, 10], [10.001, 0, 14], [10.003, 0, 44], [10.004, 0, 47]]
    useAppStore.setState({ legs: [{ ...leg, coordinates, parts: [
      { source: 'local-brouter', startIndex: 0, endIndex: 1 },
      { source: 'local-brouter', startIndex: 1, endIndex: 2, gradeUnknown: true },
      { source: 'local-brouter', startIndex: 2, endIndex: 3 }
    ] }] })
    const verify = () => {
      const plan = store.getRoutePlan()
      expect(plan.totalAscentM).toBe(7)
      expect(plan.legs.flatMap(l => l.risks?.filter(r => r.kind === 'steep'))).toEqual([])
    }
    verify()
    await store.insertWaypointAtLeg(0, 10.002, 0)
    expect(useAppStore.getState().legs).toHaveLength(2)
    expect(store.getRoutePlan().legs[0].coordinates.at(-1)).toHaveLength(2)
    verify()
    expect(store.mergeLegs(0, 1)).toBe(true)
    verify()
    store.undoPlanner()
    verify()
    expect(computeRouteCalls).toBe(1)
  })

  it('switches complete legs independently and restores original distances, altitude and export geometry on undo', async () => {
    const store = useAppStore.getState()
    for (const lon of [118.10, 118.20, 118.30]) await store.addWaypoint(lon, 24.20)
    const originals = useAppStore.getState().legs
    const legs = originals.map((leg, i) => {
      const a = leg.coordinates[0], b = leg.coordinates.at(-1)!
      const midpoint: Coord = [(a[0] + b[0]) / 2, a[1] + 0.01 * (i + 1), 80]
      const path = { ...routeGeometry(leg), coordinates: [a, midpoint, b], distanceM: 12000 + i * 2000,
        ascentM: 140, descentM: 145, parts: [{ startIndex: 0, endIndex: 2, source: 'local-brouter' as const }] }
      const review: RouteReview = { reason: 'structure', label: '桥隧核对', amapUrl: '', options: [], alternatives: [
        { id: '0-first', source: 'amap', section: 0, anchor: [midpoint[0], midpoint[1]], path }
      ] }
      return { ...leg, review }
    })
    useAppStore.setState({ legs, undoStack: [], redoStack: [] })
    store.selectRouteAlternative(legs[0].id, 'does-not-exist')
    expect(useAppStore.getState().undoStack).toHaveLength(0)
    store.selectRouteAlternative(legs[0].id, '0-first')
    store.selectRouteAlternative(legs[1].id, '0-first')
    const selected = store.getRoutePlan()
    expect(selected.totalDistanceM).toBe(26000)
    expect(selected.legs.map(l => l.ascentM)).toEqual([20, 20])
    expect(selected.totalAscentM).toBe(40)
    expect(selected.legs.map((l) => l.selectedAlternativeId)).toEqual(['0-first', '0-first'])
    expect(selected.waypoints).toHaveLength(3)
    expect(buildRouteGeoJson(selected).features[0].geometry).toEqual({
      type: 'LineString', coordinates: legs[0].review.alternatives![0].path.coordinates
    })
    expect(buildRouteGpxXml(selected)).toContain('lat="24.2100000"')
    store.selectRouteAlternative(legs[0].id)
    expect(store.getRoutePlan().legs[0].coordinates).toEqual(originals[0].coordinates)
    expect(store.getRoutePlan().legs[1].selectedAlternativeId).toBe('0-first')
    store.undoPlanner()
    expect(store.getRoutePlan().totalDistanceM).toBe(26000)
    store.redoPlanner()
    expect(store.getRoutePlan().totalDistanceM).toBe(originals[0].distanceM + 14000)
    expect(computeRouteCalls).toBe(2)
  })

  it('switches and restores an AMap trace without a confirmation card', async () => {
    const store = useAppStore.getState()
    await store.addWaypoint(118.10, 24.20)
    await store.addWaypoint(118.20, 24.20)
    const [previous] = useAppStore.getState().legs
    const path = { ...routeGeometry(previous),
      parts: [{ startIndex: 0, endIndex: previous.coordinates.length - 1, source: 'amap-cycling' as const }] }
    const preview = { id: 'amap-preview', source: 'amap' as const, section: 0, anchor: [118.15, 24.20] as [number, number],
      path, reviewOnly: true }
    const draft = { ...previous, isDirectFallback: true,
      parts: [{ startIndex: 0, endIndex: previous.coordinates.length - 1, source: 'direct' as const }],
      review: { reason: 'structure' as const, label: '桥隧待核', amapUrl: '', options: [],
        alternatives: [preview, { ...preview, id: 'amap-confirmed', reviewOnly: false }] } }
    useAppStore.setState({ legs: [draft] })
    store.selectRouteAlternative(draft.id, preview.id, { x: 125, y: 210 })
    expect(useAppStore.getState().choicePrompt).toBeNull()
    expect(useAppStore.getState().legs[0].selectedAlternativeId).toBe(preview.id)
    expect(navigationExportIssue(store.getRoutePlan().legs)).toBeUndefined()
    store.selectRouteAlternative(draft.id, preview.id)
    expect(useAppStore.getState().legs[0].selectedAlternativeId).toBeUndefined()
    expect(store.getRoutePlan().totalDistanceM).toBe(0)
    store.selectRouteAlternative(draft.id, 'amap-confirmed')
    expect(useAppStore.getState().choicePrompt).toBeNull()
    expect(store.getRoutePlan().totalDistanceM).toBe(previous.distanceM)
    expect(useAppStore.getState().legs[0].isDirectFallback).toBeUndefined()
    store.selectRouteAlternative(draft.id)
    expect(store.getRoutePlan().totalDistanceM).toBe(0)
    expect(useAppStore.getState().legs[0].isDirectFallback).toBe(true)
  })

  it('handles 30 waypoints + 15-leg merge + O(1) start/end/middle deletions without O(N) re-routing or straight-line collapse', async () => {
    const store = useAppStore.getState()

    // 1. Add 30 waypoints (~14,500+ coordinates total across 29 legs)
    for (let i = 0; i < 30; i++) {
      await store.addWaypoint(110.5 + i * 0.065, 25.0 + Math.sin(i * 0.4) * 0.22, `WP-${i}`)
    }
    expect(useAppStore.getState().waypoints.length).toBe(30)
    expect(useAppStore.getState().legs.length).toBe(29)
    expect(computeRouteCalls).toBe(29)

    // 2. Merge 15 consecutive legs (indices 3..17 -> 1 merged multi-province corridor)
    const tMergeStart = performance.now()
    useAppStore.getState().mergeLegs(3, 17)
    const tMergeMs = performance.now() - tMergeStart
    expect(tMergeMs).toBeLessThan(100)

    const mergedState = useAppStore.getState()
    expect(mergedState.waypoints.length).toBe(16)
    expect(mergedState.legs.length).toBe(15)
    expect(mergedState.legs[3].coordinates.length).toBeGreaterThan(7000)
    expect(mergedState.legs[3].lockedGeometry).toBe(true)
    expect(mergedState.legs[3].viaCoords?.length).toBe(14)
    const mergedCorridorVertexCount = mergedState.legs[3].coordinates.length

    // 3. Delete Start waypoint -> 0 computeRoute calls & sub-15ms
    computeRouteCalls = 0
    const tDelStart = performance.now()
    await useAppStore.getState().removeWaypoint(0)
    const delStartMs = performance.now() - tDelStart
    expect(computeRouteCalls).toBe(0)
    expect(delStartMs).toBeLessThan(15)
    expect(useAppStore.getState().waypoints.length).toBe(15)
    expect(useAppStore.getState().legs.length).toBe(14)
    // Merged leg shifted cleanly to index 2 with ALL ~7,500 road vertices intact
    expect(useAppStore.getState().legs[2].coordinates.length).toBe(mergedCorridorVertexCount)

    // 4. Delete End waypoint -> 0 computeRoute calls & sub-15ms
    computeRouteCalls = 0
    const lastIdx = useAppStore.getState().waypoints.length - 1
    const tDelEnd = performance.now()
    await useAppStore.getState().removeWaypoint(lastIdx)
    const delEndMs = performance.now() - tDelEnd
    expect(computeRouteCalls).toBe(0)
    expect(delEndMs).toBeLessThan(15)
    expect(useAppStore.getState().waypoints.length).toBe(14)
    expect(useAppStore.getState().legs.length).toBe(13)

    // 5. Delete a middle waypoint outside the merged leg (e.g., index 7) -> strictly 1 computeRoute call
    computeRouteCalls = 0
    const tDelMid = performance.now()
    await useAppStore.getState().removeWaypoint(7)
    const delMidMs = performance.now() - tDelMid
    expect(computeRouteCalls).toBe(1)
    expect(delMidMs).toBeLessThan(30)
    expect(useAppStore.getState().waypoints.length).toBe(13)
    expect(useAppStore.getState().legs.length).toBe(12)
    // Merged corridor MUST NEVER collapse into a 2-point straight line
    expect(useAppStore.getState().legs[2].coordinates.length).toBe(mergedCorridorVertexCount)

    // 6. Changing mode on the merged leg sends preserved viaCoords chain (never just 2 endpoints)
    computeRouteCalls = 0
    await useAppStore.getState().setLegMode(2, 'cycle-main')
    expect(computeRouteCalls).toBe(1)
    expect(lastComputeRouteWaypoints.length).toBe(16)
    expect(useAppStore.getState().legs[2].coordinates.length).toBeGreaterThan(7000)

    // 7. Reorder an outer waypoint while keeping merged leg untouched -> reuses cached/existing legs without O(N) storm
    computeRouteCalls = 0
    await useAppStore.getState().reorderWaypoints(0, 1)
    expect(computeRouteCalls).toBeLessThanOrEqual(2)
    expect(useAppStore.getState().legs.some((l) => l.coordinates.length > 7000)).toBe(true)
  })

  it('aborts superseded rapid previews and resolves only the latest from the local server', async () => {
    const svc = new BRouterService('C:/tmp/rp-test-ud', path.resolve('resources/profiles'))
    Object.assign(svc, { localRunning: true })
    let callSeq = 0
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      expect(new URL(url).hostname).toBe('127.0.0.1')
      expect(new URL(url).pathname).toBe('/brouter')
      const mySeq = ++callSeq
      const [start, end] = new URL(url).searchParams.get('lonlats')!.split('|')
        .map((point) => point.split(',').map(Number))
      return new Promise((resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'))
          return
        }
        const onAbort = () => {
          clearTimeout(timer)
          reject(new DOMException('Aborted', 'AbortError'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          const fc: GeoJSON.FeatureCollection = {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: {
                  messages: [
                    ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
                    [Math.round(end[0] * 1e6), Math.round(end[1] * 1e6), 45, 1800, 1100, 0, 0, 0, 0, 'highway=tertiary']
                  ]
                },
                geometry: {
                  type: 'LineString',
                  coordinates: [
                    [start[0], start[1], 40],
                    [(start[0] + end[0]) / 2 + mySeq * 0.0001, (start[1] + end[1]) / 2, 42],
                    [end[0], end[1], 45]
                  ]
                }
              }
            ]
          }
          resolve(new Response(JSON.stringify(fc), { status: 200 }))
        }, 40)
      })
    })

    const promises = []
    for (let i = 0; i < 10; i++) {
      promises.push(
        svc.previewLegs([
          {
            waypoints: [
              [116.39, 39.9],
              [116.4 + i * 0.002, 39.91]
            ],
            mode: 'cycle-frontage'
          }
        ])
      )
    }

    const settled = await Promise.all(promises)
    const abortedCount = settled.filter((r) => r.aborted).length
    const completed = settled.filter((r) => !r.aborted)
    expect(abortedCount).toBe(9)
    expect(completed.length).toBe(1)
    expect(completed[0].segments[0].coordinates.length).toBe(3)
    expect(completed[0].segments[0].coordinates.at(-1)).toEqual([116.418, 39.91, 45])
    expect(fetchSpy).toHaveBeenCalled()
  })

  it('handles 10 overlapping out-of-order addWaypoint calls with zero dropped legs, fast merged-tail move, and synced cue distances', async () => {
    let customDelay = 50
    const mockApi = {
      computeRoute: async (waypoints: [number, number][], _mode: RoutingMode) => {
        const delayMs = Math.max(5, customDelay)
        customDelay = (customDelay + 35) % 80
        await new Promise((r) => setTimeout(r, delayMs))
        const allCoords: Coord[] = []
        for (let i = 0; i < waypoints.length - 1; i++) {
          const seg = buildCurvedLegCoords(waypoints[i], waypoints[i + 1], 40)
          for (const c of seg) {
            if (allCoords.length > 0) {
              const last = allCoords[allCoords.length - 1]
              if (last[0] === c[0] && last[1] === c[1]) continue
            }
            allCoords.push(c)
          }
        }
        return {
          coordinates: allCoords,
          distanceM: 12000,
          ascentM: 100,
          descentM: 80,
          source: 'local-brouter' as const
        }
      },
      previewRoute: async (legs: { waypoints: [number, number][]; mode: RoutingMode }[]) => ({
        aborted: false,
        segments: legs.map((l) => ({ status: 'ready', coordinates: buildCurvedLegCoords(l.waypoints[0], l.waypoints[l.waypoints.length - 1], 20) }))
      }),
      cancelPreviewRoute: async () => {}
    }
    ;(globalThis as unknown as { window: { roadplan: typeof mockApi } }).window = {
      roadplan: mockApi
    }

    // Fire 10 simultaneous rapid clicks without awaiting each one!
    const promises = []
    for (let i = 0; i < 10; i++) {
      promises.push(useAppStore.getState().addWaypoint(116.3 + i * 0.05, 39.9 + i * 0.01, `Fast-${i}`))
    }
    await Promise.all(promises)

    const st1 = useAppStore.getState()
    expect(st1.waypoints.length).toBe(10)
    expect(st1.legs.length).toBe(9)
    expect(st1.isRouting).toBe(false)
    for (let i = 0; i < st1.legs.length; i++) {
      expect(st1.legs[i].fromWaypointId).toBe(st1.waypoints[i].id)
      expect(st1.legs[i].toWaypointId).toBe(st1.waypoints[i + 1].id)
      expect(st1.legs[i].coordinates.length).toBeGreaterThanOrEqual(40)
    }

    // Add cue point near waypoint 5, then merge legs 1..4 and move merged endpoint -> cue distance syncs cleanly
    const wp5 = st1.waypoints[5]
    useAppStore.getState().addCuePoint({ name: '', type: 'lodging', lon: wp5.lon, lat: wp5.lat })
    const cueBefore = useAppStore.getState().cuePoints[0].distanceM
    expect(cueBefore).toBeGreaterThan(1000)

    useAppStore.getState().mergeLegs(1, 3)
    expect(useAppStore.getState().waypoints.length).toBe(8)
    expect(useAppStore.getState().legs.length).toBe(7)
    await useAppStore.getState().moveWaypoint(0, 116.25, 39.88)
    const st2 = useAppStore.getState()
    expect(st2.legs.length).toBe(7)
    expect(st2.cuePoints[0].distanceM).not.toBe(cueBefore)
  })

  it('handles 30x overlapping wide & merged moveWaypoint drags + 20x fast on-route splits & reshapes without stalling', async () => {
    let abortedCount = 0
    const pendingAborters = new Map<string, () => void>()
    const mockApi = {
      computeRoute: (waypoints: [number, number][], _mode: RoutingMode, input?: string | RouteComputeOptions) => {
        const requestKey = typeof input === 'string' ? input : input?.requestKey
        if (requestKey) {
          const prevAbort = pendingAborters.get(requestKey)
          if (prevAbort) prevAbort()
        }
        return new Promise<{
          coordinates: Coord[]
          distanceM: number
          ascentM: number
          descentM: number
          source: 'local-brouter'
          aborted?: boolean
        }>((resolve) => {
          let settled = false
          const abortNow = () => {
            if (settled) return
            settled = true
            abortedCount++
            clearTimeout(timer)
            resolve({ coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'local-brouter', aborted: true })
          }
          if (requestKey) pendingAborters.set(requestKey, abortNow)
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            if (requestKey && pendingAborters.get(requestKey) === abortNow) {
              pendingAborters.delete(requestKey)
            }
            const seg = buildCurvedLegCoords(waypoints[0], waypoints[waypoints.length - 1], 60)
            resolve({
              coordinates: seg,
              distanceM: 18000,
              ascentM: 120,
              descentM: 90,
              source: 'local-brouter'
            })
          }, 25)
        })
      },
      previewRoute: async (legs: { waypoints: [number, number][]; mode: RoutingMode }[]) => ({
        aborted: false,
        segments: legs.map((l) => ({ status: 'ready', coordinates: buildCurvedLegCoords(l.waypoints[0], l.waypoints[l.waypoints.length - 1], 30) }))
      }),
      cancelPreviewRoute: async () => {},
      cancelRoute: async (requestKey?: string) => {
        if (requestKey) {
          pendingAborters.get(requestKey)?.()
          pendingAborters.delete(requestKey)
        } else {
          for (const fn of pendingAborters.values()) fn()
          pendingAborters.clear()
        }
      }
    }
    ;(globalThis as unknown as { window: { roadplan: typeof mockApi } }).window = {
      roadplan: mockApi
    }

    await useAppStore.getState().addWaypoint(116.1, 39.9, 'A')
    await useAppStore.getState().addWaypoint(116.4, 40.0, 'B')
    await useAppStore.getState().addWaypoint(116.7, 40.1, 'C')
    await useAppStore.getState().addWaypoint(117.0, 40.2, 'D')

    // Merge legs 0..1 so waypoint 1 moves a merged corridor's tail while waypoint 2 moves a normal leg
    useAppStore.getState().mergeLegs(0, 1)
    expect(useAppStore.getState().waypoints.length).toBe(3)
    expect(useAppStore.getState().legs[0].viaCoords?.length).toBe(1)

    // 1. Fire 30 overlapping rapid drags across short & >200km wide jumps
    const movePromises: Promise<void>[] = []
    for (let i = 0; i < 30; i++) {
      const targetLon = i % 5 === 0 ? 118.8 + i * 0.02 : 116.65 + i * 0.015
      const targetLat = i % 5 === 0 ? 41.5 + i * 0.01 : 40.08 + i * 0.005
      movePromises.push(useAppStore.getState().moveWaypoint(1, targetLon, targetLat))
    }
    await Promise.all(movePromises)

    const afterDrags = useAppStore.getState()
    expect(afterDrags.isRouting).toBe(false)
    expect(afterDrags.legs.length).toBe(2)
    expect(afterDrags.legs[0].viaCoords?.length).toBe(1)
    expect(afterDrags.legs[0].coordinates.length).toBeGreaterThan(80)
    expect(afterDrags.waypoints[1].lon).toBeCloseTo(116.65 + 29 * 0.015, 5)
    expect(abortedCount).toBeGreaterThanOrEqual(40)

    // 2. Perform 20 fast mid-route on-route splits using existing vertices (0 HTTP computeRoute calls)
    for (let k = 0; k < 20; k++) {
      const stNow = useAppStore.getState()
      const leg0 = stNow.legs[0]
      const midPt = leg0.coordinates[Math.floor(leg0.coordinates.length / 2)]
      const res = await stNow.insertWaypointAtLeg(0, midPt[0], midPt[1])
      expect(res).not.toBeNull()
      expect(res?.index).toBe(1)
    }
    expect(useAppStore.getState().waypoints.length).toBe(23)
    expect(useAppStore.getState().legs.length).toBe(22)
    expect(useAppStore.getState().isRouting).toBe(false)

    // 3. Drag 15 newly inserted middle waypoints rapidly -> verify consistent state & zero hang
    const reshapeMoves: Promise<void>[] = []
    for (let j = 1; j <= 15; j++) {
      const wp = useAppStore.getState().waypoints[j]
      reshapeMoves.push(useAppStore.getState().moveWaypoint(j, wp.lon + 0.01, wp.lat - 0.01))
    }
    await Promise.all(reshapeMoves)
    expect(useAppStore.getState().isRouting).toBe(false)
    expect(useAppStore.getState().legs.length).toBe(22)
  })

  it('enforces BRouterService remote concurrency<=2, local-only preview, requestKey abort, and watchdog diagnostics', async () => {
    const svc = new BRouterService('C:/tmp/rp-test-conc', path.resolve('resources/profiles'))
    let inFlight = 0
    let maxInFlight = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.includes('/profile/')) {
        return Promise.resolve(new Response(JSON.stringify({ profileid: 'custom_rp_mock' }), { status: 200 }))
      }
      if (url.includes('115.000000,26.500000')) {
        return Promise.resolve(new Response('operation killed by thread-priority-watchdog after 0 seconds', { status: 400 }))
      }
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise((resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          inFlight--
          reject(new DOMException('Aborted', 'AbortError'))
          return
        }
        const timer = setTimeout(() => {
          inFlight--
          resolve(
            new Response(
              JSON.stringify({
                type: 'FeatureCollection',
                features: [
                  {
                    type: 'Feature',
                    properties: {},
                    geometry: {
                      type: 'LineString',
                      coordinates: [
                        [116.39, 39.9, 40],
                        [116.4, 39.91, 45]
                      ]
                    }
                  }
                ]
              }),
              { status: 200 }
            )
          )
        }, 30)
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            inFlight--
            reject(new DOMException('Aborted', 'AbortError'))
          },
          { once: true }
        )
      })
    })

    // A) An unavailable local graph must never send a long preview to the online service.
    const widePreview = await svc.previewLegs([
      { waypoints: [[116.3, 39.9], [118.5, 40.5]], mode: 'cycle-frontage' }
    ])
    expect(widePreview.aborted).toBe(false)
    expect(widePreview.segments[0].coordinates).toEqual([])
    expect(maxInFlight).toBe(0)

    // B) 10 parallel route() calls never exceed MAX_ONLINE_CONCURRENCY = 2
    await svc.route([[116.39, 39.9], [116.4, 39.91]], 'cycle-frontage')
    maxInFlight = 0
    const parallel = Array.from({ length: 10 }, (_, idx) =>
      svc.route(
        [[116.39 + idx * 0.001, 39.9], [116.4 + idx * 0.001, 39.91]],
        'cycle-frontage',
        `slot_${idx}`
      )
    )
    await Promise.all(parallel)
    expect(maxInFlight).toBeLessThanOrEqual(2)

    // C) Superseded requestKey aborts previous route() cleanly
    const r1 = svc.route([[116.39, 39.9], [116.4, 39.91]], 'cycle-frontage', 'same_slot')
    const r2 = svc.route([[116.39, 39.9], [116.41, 39.92]], 'cycle-frontage', 'same_slot')
    const [res1, res2] = await Promise.all([r1, r2])
    expect(res1.aborted).toBe(true)
    expect(res2.aborted).toBeUndefined()
    expect(res2.coordinates.length).toBe(2)

    // D) Watchdog 400 yields clear watchdog diagnostic instead of missing-data fallback
    const wd = await svc.route([[115.0, 26.5], [116.7, 28.0]], 'cycle-frontage')
    expect(wd.source).toBe('direct')
    expect(wd.warning).toMatch(/超时.*重算本段/)
  })

  it('keeps legs.length === waypoints.length - 1 after addFreehandLeg so subsequent addWaypoint routes cleanly', async () => {
    await useAppStore.getState().addWaypoint(118.10, 24.55, 'WP0')
    await useAppStore.getState().addWaypoint(118.08, 24.48, 'WP1')
    await useAppStore.getState().addWaypoint(118.07, 24.45, 'WP2')

    // 1. Freehand leg starting near last waypoint (within 300m) -> merges seamlessly, no duplicate waypoint
    useAppStore.getState().addFreehandLeg([
      [118.0705, 24.4495],
      [118.065, 24.425],
      [118.062, 24.405]
    ])
    let st = useAppStore.getState()
    expect(st.waypoints.length).toBe(4)
    expect(st.legs.length).toBe(3)
    expect(st.legs[2].mode).toBe('freehand')

    // 2. Subsequent normal waypoint MUST resolve to routed geometry (NOT stuck as 2-point straight line)
    await useAppStore.getState().addWaypoint(117.855, 24.055, 'Chihu')
    st = useAppStore.getState()
    expect(st.waypoints.length).toBe(5)
    expect(st.legs.length).toBe(4)
    expect(st.legs[3].coordinates.length).toBeGreaterThan(50)

    // 3. Detached freehand leg (>300m gap) also maintains invariant and keeps subsequent routing intact
    useAppStore.getState().addFreehandLeg([
      [117.80, 24.00],
      [117.78, 23.98]
    ])
    st = useAppStore.getState()
    expect(st.waypoints.length).toBe(7)
    expect(st.legs.length).toBe(6)

    await useAppStore.getState().addWaypoint(117.75, 23.95, 'Final')
    st = useAppStore.getState()
    expect(st.waypoints.length).toBe(8)
    expect(st.legs.length).toBe(7)
    expect(st.legs[6].coordinates.length).toBeGreaterThan(50)
  })

  it('maintains leg-waypoint invariants across merge, split, move, reverse, undo, redo, strategy change, and nogos', async () => {
    const assertInvariant = () => {
      const s = useAppStore.getState()
      expect(s.legs.length).toBe(Math.max(0, s.waypoints.length - 1))
      for (let i = 0; i < s.legs.length; i++) {
        expect(s.legs[i].fromIndex).toBe(i)
        expect(s.legs[i].toIndex).toBe(i + 1)
        expect(s.legs[i].fromWaypointId).toBe(s.waypoints[i].id)
        expect(s.legs[i].toWaypointId).toBe(s.waypoints[i + 1].id)
      }
      expect(s.isRouting).toBe(false)
    }

    await useAppStore.getState().addWaypoint(118.10, 24.55, 'W0')
    await useAppStore.getState().addWaypoint(118.08, 24.50, 'W1')
    await useAppStore.getState().addWaypoint(118.06, 24.46, 'W2')
    await useAppStore.getState().addWaypoint(118.04, 24.42, 'W3')
    assertInvariant()

    useAppStore.getState().mergeLegs(0, 1)
    expect(useAppStore.getState().waypoints.length).toBe(3)
    assertInvariant()

    await useAppStore.getState().insertWaypointAtLeg(1, 118.05, 24.44, 'MidSplit')
    expect(useAppStore.getState().waypoints.length).toBe(4)
    assertInvariant()

    await useAppStore.getState().moveWaypoint(1, 118.065, 24.465)
    assertInvariant()

    await useAppStore.getState().reverseRoute()
    expect(useAppStore.getState().waypoints[0].label).toBe('W3')
    assertInvariant()

    useAppStore.getState().undoPlanner()
    assertInvariant()
    useAppStore.getState().redoPlanner()
    assertInvariant()

    await useAppStore.getState().setCyclingStrategy('cycle-low-climb')
    assertInvariant()
    await useAppStore.getState().addNogoPoint(118.05, 24.44, '避让测试', 150)
    expect(useAppStore.getState().nogoPoints.length).toBe(1)
    assertInvariant()
    await useAppStore.getState().removeNogoPoint(useAppStore.getState().nogoPoints[0].id)
    expect(useAppStore.getState().nogoPoints.length).toBe(0)
    assertInvariant()
    await useAppStore.getState().addNogoPoint(118.05, 24.44, '避让测试2', 150)
    await useAppStore.getState().clearNogoPoints()
    expect(useAppStore.getState().nogoPoints.length).toBe(0)
    assertInvariant()
  })

  it('persists dismissed risks across re-routes and restores them cleanly via restoreDismissedRisks', async () => {
    const storeMem = new Map<string, string>()
    ;(globalThis as unknown as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => storeMem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storeMem.set(k, v)
      },
      removeItem: (k: string) => {
        storeMem.delete(k)
      }
    }
    clearLegCacheForTests()

    let callNum = 0
    const mockBridgeRisk = {
      kind: 'bridge' as const,
      label: '厦门大桥',
      distanceM: 2100,
      coordinates: [
        [118.101, 24.551],
        [118.105, 24.540]
      ] as [number, number][]
    }
    const mockApi = {
      computeRoute: async () => {
        callNum++
        if (callNum === 1) {
          return {
            coordinates: [
              [118.10, 24.55, 10],
              [118.11, 24.53, 12]
            ] as Coord[],
            distanceM: 3200,
            ascentM: 5,
            descentM: 3,
            source: 'direct' as const,
            needsManualVerify: true,
            warning: '算路退回直连',
            risks: [mockBridgeRisk]
          }
        }
        return {
          coordinates: [
            [118.10, 24.55, 10],
            [118.105, 24.54, 15],
            [118.11, 24.53, 12]
          ] as Coord[],
          distanceM: 3200,
          ascentM: 8,
          descentM: 6,
          source: 'online-brouter' as const,
          needsManualVerify: true,
          risks: [mockBridgeRisk]
        }
      },
      previewRoute: async () => ({ aborted: false, segments: [] }),
      cancelPreviewRoute: async () => {},
      cancelRoute: async () => {}
    }
    ;(globalThis as unknown as { window: { roadplan: typeof mockApi } }).window = {
      roadplan: mockApi
    }

    await useAppStore.getState().addWaypoint(118.10, 24.55, 'Start')
    await useAppStore.getState().addWaypoint(118.11, 24.53, 'End')

    expect(useAppStore.getState().legs[0].isDirectFallback).toBe(true)
    expect(useAppStore.getState().legs[0].risks?.length).toBe(1)

    // Retry direct-fallback leg -> resolves via online-brouter and clears isDirectFallback
    await useAppStore.getState().setLegMode(0, 'cycle-shortest')
    expect(useAppStore.getState().legs[0].isDirectFallback).toBeUndefined()
    expect(useAppStore.getState().legs[0].risks?.length).toBe(1)

    // Dismiss risk -> saved to localStorage and survives strategy change re-route
    useAppStore.getState().dismissLegRisk(0, mockBridgeRisk)
    expect(useAppStore.getState().legs[0].risks?.length).toBe(0)
    expect(useAppStore.getState().dismissedRiskKeys.length).toBe(1)
    expect(storeMem.get('roadplan_dismissed_risks')).toBeTruthy()

    await useAppStore.getState().setCyclingStrategy('cycle-low-climb')
    expect(useAppStore.getState().legs[0].risks?.length).toBe(0)

    // Restore dismissed risks -> re-appears
    await useAppStore.getState().restoreDismissedRisks()
    expect(useAppStore.getState().dismissedRiskKeys.length).toBe(0)
    expect(useAppStore.getState().legs[0].risks?.length).toBe(1)

    delete (globalThis as unknown as { localStorage?: unknown }).localStorage
  })

  it('never drops same-leg recompute when an aborted addWaypoint request finishes late after strategy change', async () => {
    const pendingControllers = new Map<string, (aborted: boolean) => void>()

    const mockApi = {
      computeRoute: (
        waypoints: [number, number][],
        _mode: RoutingMode,
        reqOrOpts?: string | { requestKey?: string }
      ) => {
        const requestKey = typeof reqOrOpts === 'string' ? reqOrOpts : reqOrOpts?.requestKey
        if (requestKey && pendingControllers.has(requestKey)) {
          pendingControllers.get(requestKey)!(true)
        }
        return new Promise<{
          coordinates: Coord[]
          distanceM: number
          ascentM: number
          descentM: number
          source: 'online-brouter'
          aborted?: boolean
        }>((resolve) => {
          const delay = _mode === 'cycle-low-climb' ? 60 : 200
          let settled = false
          const finish = (aborted: boolean) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (aborted) {
              resolve({ coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'online-brouter', aborted: true })
            } else {
              const coords = buildCurvedLegCoords(waypoints[0], waypoints[waypoints.length - 1], 45)
              resolve({ coordinates: coords, distanceM: 189200, ascentM: 800, descentM: 750, source: 'online-brouter' })
            }
          }
          if (requestKey) pendingControllers.set(requestKey, finish)
          const timer = setTimeout(() => finish(false), delay)
        })
      },
      previewRoute: async () => ({ aborted: false, segments: [] }),
      cancelPreviewRoute: async () => {},
      cancelRoute: async () => {}
    }
    ;(globalThis as unknown as { window: { roadplan: typeof mockApi } }).window = {
      roadplan: mockApi
    }

    useAppStore.getState().setDefaultRoutingMode('cycle-shortest')
    await useAppStore.getState().addWaypoint(121.46006, 31.14098, '上海')
    // Start Leg 0 without awaiting (simulating 189km leg still routing while user clicks strategy change)
    const addPromise = useAppStore.getState().addWaypoint(119.84672, 30.15671, '富阳')
    await new Promise((r) => setTimeout(r, 15))
    expect(useAppStore.getState().legs[0].isPending).toBe(true)

    const changePromise = useAppStore.getState().setCyclingStrategy('cycle-low-climb')
    await Promise.all([addPromise, changePromise])

    const finalState = useAppStore.getState()
    expect(finalState.isRouting).toBe(false)
    expect(finalState.legs[0].isPending).toBeUndefined()
    expect(finalState.legs[0].coordinates.length).toBe(45)
  })

  it('never invalidates slow Leg 0 recompute when another batch updates only fast Leg 1', async () => {
    const mockApi = {
      computeRoute: async (
        waypoints: [number, number][],
        _mode: RoutingMode,
        reqOrOpts?: string | { requestKey?: string; nogos?: unknown[] }
      ) => {
        const isLeg0 = Math.abs(waypoints[0][0] - 121.46) < 0.05
        // Leg 0 takes much longer when recomputing in low-climb mode
        const delay = _mode === 'cycle-low-climb' ? (isLeg0 ? 140 : 15) : 10
        await new Promise((r) => setTimeout(r, delay))
        const coords = buildCurvedLegCoords(waypoints[0], waypoints[waypoints.length - 1], 60)
        return {
          coordinates: coords,
          distanceM: isLeg0 ? 189200 : 197190,
          ascentM: 900,
          descentM: 880,
          source: 'online-brouter' as const
        }
      },
      previewRoute: async () => ({ aborted: false, segments: [] }),
      cancelPreviewRoute: async () => {},
      cancelRoute: async () => {}
    }
    ;(globalThis as unknown as { window: { roadplan: typeof mockApi } }).window = {
      roadplan: mockApi
    }

    useAppStore.getState().setDefaultRoutingMode('cycle-shortest')
    await useAppStore.getState().addWaypoint(121.46, 31.14, 'Start')
    await useAppStore.getState().addWaypoint(119.84, 30.15, 'Mid')
    await useAppStore.getState().addWaypoint(118.63, 29.41, 'End')

    // Start strategy change batch (recomputes Leg 0 slow + Leg 1 fast)
    const changePromise = useAppStore.getState().setCyclingStrategy('cycle-low-climb')
    await new Promise((r) => setTimeout(r, 40))

    // Leg 1 already finished while Leg 0 is still in flight; click "绕开" on Leg 1!
    const leg1Mid = useAppStore.getState().legs[1].coordinates[30]
    const nogoPromise = useAppStore.getState().addNogoPoint(leg1Mid[0], leg1Mid[1], '绕开隧道', 150)

    await Promise.all([changePromise, nogoPromise])

    const finalState = useAppStore.getState()
    expect(finalState.isRouting).toBe(false)
    expect(finalState.legs[0].isPending).toBeUndefined()
    expect(finalState.legs[0].coordinates.length).toBe(60)
    expect(finalState.legs[1].coordinates.length).toBe(60)
  })
})
