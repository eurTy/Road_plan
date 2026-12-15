import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { navigationExportIssue } from '../shared/geo'
import { DEFAULT_PASSAGE_PREFERENCES } from '../shared/types'
import type { Coord, CorridorRequest, CorridorResult, ProjectStatePayload, RouteComputeOptions, RouteResult, RouteReviewUpdate, RoutingMode } from '../shared/types'
import { useAppStore, clearLegCacheForTests, interruptLegReview } from '../renderer/src/store/useAppStore'

const state = useAppStore.getState
const ferryAndPass = { river: 'ferry', mountain: 'pass' } as const
const cancel = vi.fn(async (_key?: string) => {})
let deliver: (packet: RouteReviewUpdate) => void
const replies: RouteReviewUpdate[] = []
let early = false

function geometry(coordinates: Coord[], distanceM: number): RouteResult {
  return { coordinates, source: 'local-brouter', distanceM, ascentM: 12, descentM: 9,
    parts: [{ startIndex: 0, endIndex: coordinates.length - 1, source: 'local-brouter' }] }
}

const computeRoute = vi.fn(async (points: [number,number][], _mode: RoutingMode, opts: RouteComputeOptions) => {
  const identity = { requestKey: opts.requestKey!, ...opts.reviewContext! }
  const line: Coord[] = points.map(([x, y], i) => [x, y, 25 + i])
  const pin: [number,number] = [line[0][0] + .003, line[0][1] + .002]
  const review = { label: '备选路线', reason: 'strategy' as const, amapUrl: '', options: [], alternatives: [{
    id: 'pick', section: 0, source: 'brouter' as const, anchor: pin, path: geometry([line[0],pin,line.at(-1)!],1200)
  }] }
  const reply: RouteReviewUpdate = { ...identity, result: geometry(line, 999), status: 'reviewed' }
  replies.push(reply)
  if (early) deliver(reply)
  return { ...geometry(line, 1000), reviewPending: identity, review }
})
const add = (i: number) => state().addWaypoint(114.2 + i * .01, 30.5)
async function plan(n = 2) {
  for (let i = 0; i < n; i++) await add(i)
}
const settled = () => vi.waitFor(() => expect(state().isRouting).toBe(false))

beforeEach(() => {
  clearLegCacheForTests()
  state().clearRoute()
  useAppStore.setState({ defaultRoutingMode: 'cycle-main', nogoPoints: [], amapKey: '',
    routingLogs: [], routingPriority: 'smart', passagePreferences: DEFAULT_PASSAGE_PREFERENCES, localRoutingStatus: null })
  early = false
  replies.length = 0
  vi.clearAllMocks()
  vi.stubGlobal('window', { roadplan: {
    computeRoute, cancelRoute: cancel,
    onRouteReviewUpdate(listener: typeof deliver) { deliver = listener; return () => {} }
  } })
})
afterEach(() => { state().clearRoute(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('progressive planner', () => {
  it.each(['cycle-main', 'cycle-low-climb', 'cycle-shortest'] as const)(
    'separates both passage preferences in the %s cache, review input, logs and history', async mode => {
      const setItem = vi.fn()
      vi.stubGlobal('localStorage', { setItem })
      state().setDefaultRoutingMode(mode)
      await plan()
      deliver(replies[0])
      const bridgeAndPass = { ...ferryAndPass, river: 'bridge' } as const
      for (const pref of [bridgeAndPass, ferryAndPass]) {
        await state().setPassagePreferences(pref)
        expect(computeRoute.mock.calls.at(-1)!.slice(1)).toEqual([mode, expect.objectContaining({ passagePreferences: pref })])
        expect(state().legs[0].mode).toBe(mode)
        expect(setItem).toHaveBeenLastCalledWith('meridian_passage_preferences', JSON.stringify(pref))
        deliver(replies.at(-1)!)
      }
      expect(new Set(replies.map(r => r.inputHash)).size).toBe(3)
      expect(state().routingLogs[0].details).toContain('跨河 · 轮渡优先　穿山 · 翻垭口优先')
      await state().setPassagePreferences(ferryAndPass)
      state().undoPlanner()
      expect(state().passagePreferences).toEqual(bridgeAndPass)
      expect(setItem).toHaveBeenLastCalledWith('meridian_passage_preferences', JSON.stringify(bridgeAndPass))
      state().redoPlanner()
      expect(state().passagePreferences).toEqual(ferryAndPass)
      expect(setItem).toHaveBeenLastCalledWith('meridian_passage_preferences', JSON.stringify(ferryAndPass))
      await state().setPassagePreferences(DEFAULT_PASSAGE_PREFERENCES)
      expect(computeRoute).toHaveBeenCalledTimes(3)
      expect(state().routingLogs[0].details).toContain('跨河 · 桥梁优先　穿山 · 均衡')
    })

  it('only reapplies preferences to cycling legs, leaving hand-drawn and explicit ferry geometry alone', async () => {
    await plan(4)
    for (const reply of replies) deliver(reply)
    useAppStore.setState(s => ({ legs: [s.legs[0], { ...s.legs[1], mode: 'freehand' }, { ...s.legs[2], mode: 'ferry' }] }))
    const untouched = state().legs.slice(1)
    computeRoute.mockClear()
    await state().setPassagePreferences(ferryAndPass)
    expect(computeRoute).toHaveBeenCalledTimes(1)
    expect(state().legs.slice(1)).toEqual(untouched)
  })

  it('resumes an interrupted passage change on redo using the new inputs', async () => {
    await plan()
    deliver(replies[0])
    const pending = state().setPassagePreferences(ferryAndPass)
    state().undoPlanner()
    await pending
    expect(state().passagePreferences).toEqual(DEFAULT_PASSAGE_PREFERENCES)
    state().redoPlanner()
    await settled()
    expect(computeRoute).toHaveBeenCalledTimes(3)
    expect(computeRoute.mock.calls[2][2].passagePreferences).toEqual(ferryAndPass)
    deliver(replies[1])
    expect(state().legs[0].reviewPending?.requestKey).toBe(replies[2].requestKey)
  })

  it('keeps the corrected route identity through name enrichment and the asynchronous review', async () => {
    await plan()
    const original = state().legs[0]
    const baseline = computeRoute.getMockImplementation()!
    computeRoute.mockImplementationOnce(async (points, mode, opts) => {
      expect(opts.shapeIndices).toEqual([0])
      return { ...await baseline([points[0], points.at(-1)!], mode, opts), removedShapeIndices: [0] }
    })
    await state().reshapeLeg(original, 0, false, [114.205, 30.502])
    expect(state().legs[0].viaCoords).toBeUndefined()
    expect(state().legs[0].reviewPending?.requestKey).toBe(replies[1].requestKey)
    useAppStore.setState(s => ({ waypoints: s.waypoints.map(w => ({ ...w, place: { title: '镇', subtitle: '县' } })) }))
    deliver(replies[0])
    expect(state().legs[0].distanceM).toBe(1000)
    deliver(replies[1])
    expect(state().legs[0].distanceM).toBe(999)
    expect(state().legs[0].viaCoords).toBeUndefined()
    expect(state().legs[0].reviewPending).toBeUndefined()
  })

  it('retains 30 newest computations and never resurrects cleared or evicted logs on a late update', async () => {
    await plan(33)
    expect(state().routingLogs.map(l => l.id)).toEqual(replies.slice(-30).reverse().map(r => r.requestKey))
    deliver(replies[0])
    expect(state().routingLogs.some(l => l.id === replies[0].requestKey)).toBe(false)
    state().clearRoutingLogs()
    deliver(replies.at(-1)!)
    expect(state().routingLogs).toEqual([])
    expect(state().legs.at(-1)?.distanceM).toBe(999)
  })

  it('never copies server messages, provider URLs, unknown profile strings or private coordinates into logs', async () => {
    await plan()
    const packet = replies[0]
    const opaque = 'secret-test-key'
    deliver({ ...packet, result: { ...packet.result, diagnostics: { policy: 'privacy', attempts: [] },
      warning: opaque, review: { ...state().legs[0].review!, amapUrl: 'https://example.org/?key=' + opaque },
      parts: [{ ...packet.result.parts![0], profile: opaque }] } })
    const text = JSON.stringify(state().routingLogs)
    expect(text).toContain('隐私保护')
    expect(text).not.toMatch(/114\.2|30\.5|secret-test-key|example\.org/)
  })

  it('reconciles nearby 2D provider snaps at shared pins without assigning heights, then restores on a second click', async () => {
    await plan(3)
    const original = state().legs[0]
    const pins = state().waypoints
    const choice = original.review!.alternatives![0]
    const coordinates: Coord[] = [[114.2,30.5], [114.2099,30.5]]
    const option = { ...choice, source: 'amap' as const, reviewOnly: true, path: { ...choice.path, coordinates,
      ascentM: 0, descentM: 0, auditIncomplete: true, parts: [{ source: 'amap-cycling' as const, startIndex: 0, endIndex: 1 }] } }
    useAppStore.setState(s => ({ legs: [{ ...original, review: { ...original.review!, alternatives: [option] } }, s.legs[1]] }))
    state().selectRouteAlternative(original.id, choice.id)
    const selected = state().legs[0]
    expect(selected.coordinates).toEqual([...coordinates, state().legs[1].coordinates[0].slice(0,2)])
    expect(selected.parts?.at(-1)?.gradeUnknown).toBe(true)
    expect(navigationExportIssue(state().legs)).toBeUndefined()
    expect(selected.distanceM).toBeGreaterThan(option.path.distanceM)
    expect(coordinates).toHaveLength(2)
    state().selectRouteAlternative(original.id, choice.id)
    expect(state().legs[0].coordinates).toEqual(original.coordinates)
    expect(state().waypoints).toEqual(pins)
    const nearCap = { ...option, path: { ...option.path, distanceM: 249999 } }
    useAppStore.setState(s => ({ legs: [{ ...s.legs[0], review: { ...original.review!, alternatives: [nearCap] } }, s.legs[1]] }))
    state().selectRouteAlternative(original.id, choice.id)
    expect(state().legs[0].selectedAlternativeId).toBeUndefined()
    expect(state().legs[0].coordinates).toEqual(original.coordinates)
  })

  it('unblocks editing immediately, checks all five fields and caches only the reviewed route', async () => {
    await plan()
    expect(state().isRouting).toBe(false)
    expect(state().getRoutePlan().totalDistanceM).toBe(1000)
    expect(navigationExportIssue(state().legs)).toBeUndefined()
    expect(state().routingLogs[0].review).toBe('后台补齐中')
    for (const field of ['projectRevision', 'requestKey', 'legId', 'legRevision', 'inputHash']) {
      deliver({ ...replies[0], [field]: 'stale' })
      expect(state().legs[0].distanceM).toBe(1000)
    }
    await state().removeWaypoint(1)
    await add(1)
    expect(computeRoute).toHaveBeenCalledTimes(2)
    deliver(replies[1])
    expect(state().legs[0].distanceM).toBe(999)
    expect(navigationExportIssue(state().legs)).toBeUndefined()
    expect(state().routingLogs.filter(log => log.id === replies[1].requestKey)).toHaveLength(1)
    expect(state().routingLogs.find(log => log.id === replies[1].requestKey)?.details.join(' ')).toContain('全程')
    await state().removeWaypoint(1)
    await add(1)
    expect(computeRoute).toHaveBeenCalledTimes(2)
    expect(state().legs[0].distanceM).toBe(999)
  })

  it('reuses reviewed alternatives and advisory risks on a strategy round trip until an explicit refresh', async () => {
    await plan()
    const packet = replies[0]
    const review = state().legs[0].review
    deliver({ ...packet, result: { ...packet.result, review, diagnostics: { policy: 'online', attempts: [] },
      warning: '桥梁未标明骑行通道', risks: [{ kind: 'bridge', label: '桥梁', distanceM: 400,
        access: 'unverified', coordinates: packet.result.coordinates }] } })
    await state().setCyclingStrategy('cycle-shortest')
    await state().setCyclingStrategy('cycle-main')
    expect(computeRoute).toHaveBeenCalledTimes(2)
    expect(state().legs[0]).toMatchObject({ distanceM: 999, review, needsManualVerify: true, diagnostics: { reused: true } })
    expect(state().routingLogs[0].source).toContain('路线复用')
    await state().retryLeg(state().legs[0].id)
    expect(computeRoute).toHaveBeenCalledTimes(3)
    expect(state().legs[0].reviewPending?.requestKey).toBe(replies[2].requestKey)
    deliver({ ...replies[2], status: 'timeout' })
    await state().removeWaypoint(1)
    await add(1)
    expect(computeRoute).toHaveBeenCalledTimes(4)
  })

  it('reuses the original stop when snapped roads meet, but rejects a different carriageway', async () => {
    await plan(3)
    const junction: Coord = [114.21, 30.5001, 24]
    for (const [i, reply] of replies.entries()) {
      const ends = [...reply.result.coordinates]
      ends[1 - i] = junction
      deliver({ ...reply, result: geometry(ends, 999) })
    }
    await state().setLegMode(0, 'cycle-shortest')
    deliver(replies[2])
    await state().setLegMode(0, 'cycle-main')
    expect(computeRoute).toHaveBeenCalledTimes(3)
    expect(state().legs[0].coordinates.at(-1)).toEqual(junction)
    await state().setLegMode(0, 'cycle-shortest')
    useAppStore.setState(({ legs }) => ({ legs: [legs[0], { ...legs[1], coordinates: [[114.21, 30.5002], legs[1].coordinates[1]] }] }))
    await state().setLegMode(0, 'cycle-main')
    expect(computeRoute).toHaveBeenCalledTimes(4)
    expect(computeRoute.mock.calls.at(-1)![0][1]).toEqual([114.21, 30.5002])
  })

  it.each(['local-brouter', 'online-brouter'] as const)('keeps the %s comparison on its original graph without changing new legs or manual retries', async source => {
    state().setDefaultRoutingMode('cycle-low-climb')
    await plan()
    const finish = () => {
      const packet = replies.at(-1)!
      deliver({ ...packet, result: { ...packet.result, source,
        parts: packet.result.parts!.map(p => ({ ...p, source })) } })
    }
    expect(computeRoute.mock.calls[0][2].preferLocal).toBeUndefined()
    finish()
    for (const mode of ['cycle-shortest', 'cycle-main'] as const) {
      await state().setCyclingStrategy(mode)
      expect(computeRoute.mock.calls.at(-1)![2].preferLocal).toBe(source === 'local-brouter' ? true : undefined)
      finish()
    }
    await state().setCyclingStrategy('cycle-low-climb')
    expect(computeRoute).toHaveBeenCalledTimes(3)
    expect(state().routingPriority).toBe('smart')
    await state().retryLeg(state().legs[0].id)
    expect(computeRoute).toHaveBeenCalledTimes(4)
    expect(computeRoute.mock.calls[3][2].preferLocal).toBeUndefined()
    finish()
    await add(2)
    expect(computeRoute.mock.calls[4][2].preferLocal).toBeUndefined()
  })

  it('keeps a valid road with missing heights and advisory risks reusable through a second full rotation', async () => {
    await plan()
    const complete = () => {
      const packet = replies.at(-1)!
      const [a,b] = packet.result.coordinates
      const coords: Coord[] = [a, [(a[0] + b[0]) / 2, a[1]], b]
      deliver({ ...packet, result: { ...geometry(coords, 1001), graphAccessComplete: true, auditIncomplete: true,
        risks: [{ kind: 'bridge', label: '桥梁', distanceM: 30, access: 'unverified', coordinates: coords }] } })
    }
    complete()
    for (const mode of ['cycle-low-climb','cycle-shortest'] as const) {
      await state().setCyclingStrategy(mode)
      complete()
    }
    const onWork = vi.fn()
    const stop = useAppStore.subscribe(s => { if (Object.keys(s.routeWork).length) onWork() })
    for (const mode of ['cycle-main','cycle-low-climb','cycle-shortest'] as const) {
      await state().setCyclingStrategy(mode)
      expect(state().legs[0]).toMatchObject({ mode, distanceM: 1001, auditIncomplete: true, needsManualVerify: true })
      expect(state().legs[0].coordinates[1][2]).toBeUndefined()
    }
    stop()
    expect(onWork).not.toHaveBeenCalled()
    expect(computeRoute).toHaveBeenCalledTimes(3)
  })

  it('can restore a cancelled first line on the same live leg only, without accepting a late review', async () => {
    const first = computeRoute.getMockImplementation()!
    computeRoute.mockImplementationOnce(async (points, mode, opts) => ({
      ...await first(points, mode, opts),
      graphAccessComplete: true, diagnostics: { policy:'offline' as const, attempts:[] }
    }))
    await plan()
    const old = replies[0]
    await state().setCyclingStrategy('cycle-shortest')
    await state().setCyclingStrategy('cycle-main')
    expect(computeRoute).toHaveBeenCalledTimes(2)
    expect(state().legs[0]).toMatchObject({ mode: 'cycle-main', diagnostics: { reused: true, reviewStatus: 'unavailable' } })
    expect(state().legs[0].reviewPending).toBeUndefined()
    deliver(old)
    expect(state().legs[0].distanceM).toBe(1000)
    await state().removeWaypoint(1)
    await add(1)
    expect(computeRoute).toHaveBeenCalledTimes(3)
  })

  it('isolates the result cache after privacy, exclusion and provider changes', async () => {
    const project = { filePath: 'route.gpkg', privacyZones: [] } as unknown as ProjectStatePayload
    state().setProject(project)
    await plan()
    deliver(replies[0])
    state().setProject({ ...project, privacyZones: [{ shapeType: 'circle', radiusM: 100,
      coordinates: [[114.2, 30.5]], enabled: true, zoneId: 'home', exitGates: [], createdAt: '', name: '' }] })
    await state().removeWaypoint(1)
    await add(1)
    expect(computeRoute).toHaveBeenCalledTimes(2)
    deliver(replies[1])
    await state().addNogoPoint(114.2, 30.5)
    expect(computeRoute).toHaveBeenCalledTimes(3)
    expect(computeRoute.mock.calls[2][2].nogos).toHaveLength(1)
    deliver(replies[2])
    state().setAmapKey('test-key')
    await state().removeWaypoint(1)
    await add(1)
    expect(computeRoute).toHaveBeenCalledTimes(4)
  })

  it.each(['blocked-crossing', 'blocked-ferry', 'outside-coverage'] as const)('does not cache %s even when coordinates are present', async code => {
    await plan()
    deliver({ ...replies[0], result: { ...replies[0].result, routingIssue: { code } } })
    await state().removeWaypoint(1)
    await add(1)
    expect(computeRoute).toHaveBeenCalledTimes(2)
  })

  it('keeps the foreground route on footprint edits but cancels review of the old project revision', async () => {
    const project = { filePath:'planner.gpkg', privacyZones:[], fileSha256:'v1' } as unknown as ProjectStatePayload
    state().setProject(project)
    await add(0)
    const adding = add(1)
    state().setProject({ ...project, fileSha256:'v2' })
    expect(cancel).not.toHaveBeenCalledWith(replies[0].requestKey)
    expect(state().legs[0].isPending).toBe(true)
    await adding
    expect(cancel).toHaveBeenCalledWith(replies[0].requestKey)
    deliver(replies[0])
    expect(state().legs[0]).toMatchObject({distanceM:1000, reviewPending:undefined})
  })

  it('holds early events until the first response is installed', async () => {
    early = true
    await plan()
    expect(state().legs[0]).toMatchObject({ distanceM: 999, reviewPending: undefined })
  })

  it('leaves export after timeout subject to the existing ferry and access gates', async () => {
    await plan()
    deliver({ ...replies[0], status: 'timeout', result: geometry(state().legs[0].coordinates, 1000) })
    expect(navigationExportIssue(state().legs)).toBeUndefined()
    await state().retryLeg(state().legs[0].id)
    const last = replies.at(-1)!
    deliver({ ...last, result: { ...last.result, source: 'direct', blockedByProhibition: true, routingIssue: { code: 'blocked-ferry' } } })
    expect(navigationExportIssue(state().legs)).toContain('轮渡')
  })

  it('releases a lost IPC subscription and never trusts a late answer', async () => {
    vi.useFakeTimers()
    await plan()
    await vi.advanceTimersByTimeAsync(23000)
    expect(state().legs[0].reviewPending).toBeUndefined()
    expect(state().routingLogs[0].review).toBe('后台已取消')
    expect(cancel).toHaveBeenCalledWith(replies[0].requestKey)
    deliver(replies[0])
    expect(state().legs[0].distanceM).toBe(1000)
  })

  const edits = {
    drag: () => state().moveWaypoint(1,114.215,30.502),
    bend: () => state().reshapeLeg(state().legs[0],0,false,[114.204,30.501]),
    startDrag: () => interruptLegReview(state().legs[0]),
    retry: () => state().retryLeg(state().legs[0].id),
    change: () => state().setLegMode(0,'cycle-shortest'),
    global: () => state().setCyclingStrategy('cycle-low-climb'),
    passage: () => state().setPassagePreferences(ferryAndPass),
    split: () => state().insertWaypointAtLeg(0,114.205,30.5),
    remove: () => state().removeWaypoint(1),
    merge: () => state().mergeLegs(0,1),
    reverse: () => state().reverseRoute(),
    reorder: () => state().reorderWaypoints(0,1),
    clear: () => state().clearRoute(),
    undo: () => state().undoPlanner(),
    project: () => state().setProject({ filePath: 'new.gpkg', privacyZones: [] } as unknown as ProjectStatePayload),
    alternative: () => state().selectRouteAlternative(state().legs[0].id,'pick'),
    avoid: () => state().addNogoPoint(114.2,30.5),
    hidden: () => useAppStore.setState(s => ({ legs: [{ ...s.legs[0], viaCoords: [[114.206,30.501]] }, s.legs[1]] })),
    pin: () => useAppStore.setState(s => ({ waypoints: [{ ...s.waypoints[0], lon:114.199 }, ...s.waypoints.slice(1)] }))
  }
  async function trial() {
    await plan(3)
    const original = interruptLegReview(state().legs[0])
    const graph = original.review!.alternatives![0]
    const provider = { ...graph, id: 'provider', source: 'amap' as const, reviewOnly: true,
      path: { ...graph.path, auditIncomplete: true } }
    const leg = { ...original, review: { ...original.review!, alternatives: [graph, provider] } }
    useAppStore.setState(s => ({ legs: [leg, s.legs[1]] }))
    let resolve!: (result: CorridorResult) => void
    const start = vi.fn((_req: CorridorRequest) => new Promise<CorridorResult>(done => { resolve = done }))
    Object.assign((window as unknown as { roadplan: object }).roadplan, { reconstructCorridor: start })
    const pending = state().reconstructCorridor(leg.id, provider.id)
    await state().reconstructCorridor(leg.id, provider.id)
    expect(start).toHaveBeenCalledTimes(1)
    expect(start.mock.calls[0][0].passagePreferences).toEqual(state().passagePreferences)
    const done = async () => {
      resolve({ alternative: { ...graph, id: 'built', reconstructedFrom: provider.id } })
      await pending
    }
    return { done, leg, key: start.mock.calls[0][0].requestKey }
  }

  it('attaches a manual graph choice without moving the main line, then switches and restores', async () => {
    await state().setPassagePreferences(ferryAndPass)
    const { done, leg } = await trial()
    await done()
    expect(state().routingLogs[0].title).toContain('3D 试算')
    expect(state().routingLogs[0].details).toContain('跨河 · 轮渡优先　穿山 · 翻垭口优先')
    expect(state().legs[0].coordinates).toBe(leg.coordinates)
    expect(state().corridorJobs).toEqual({})
    expect(state().legs[0].review?.alternatives?.find(a => a.id === 'provider')?.reviewOnly).toBe(true)
    state().selectRouteAlternative(leg.id, 'built')
    expect(state().legs[0].distanceM).toBe(1200)
    state().selectRouteAlternative(leg.id)
    expect(state().legs[0].coordinates).toEqual(leg.coordinates)
  })

  it.each(Object.keys(edits) as (keyof typeof edits)[])('aborts a corridor job and drops its stale result on %s', async key => {
    const job = await trial()
    await edits[key]()
    await settled()
    expect(cancel).toHaveBeenCalledWith(job.key)
    const before = state().legs
    await job.done()
    expect(state().legs).toBe(before)
    expect(state().corridorJobs).toEqual({})
  })
  it.each(Object.keys(edits) as (keyof typeof edits)[])('cancels and drops the old reply on %s', async key => {
    await plan(3)
    const old = replies[0]
    await edits[key]()
    await settled()
    const before = state().legs
    deliver(old)
    expect(state().legs).toBe(before)
    expect(cancel).toHaveBeenCalledWith(old.requestKey)
    expect(state().legs.every(l => l.reviewPending?.requestKey !== old.requestKey)).toBe(true)
    if (key === 'alternative') expect(state().legs[0].distanceM).toBe(1200)
  })

  it('rapidly places five pins, bends, switches all, undoes, redoes and clears without stale writes', async () => {
    await Promise.all([0,1,2,3,4].map(add))
    expect(state().legs.map(l => !!l.reviewPending)).toEqual([true,true,true,true])
    await state().reshapeLeg(state().legs[1],0,false,[114.215,30.501])
    expect(cancel).toHaveBeenCalledWith(replies[1].requestKey)
    expect(cancel).not.toHaveBeenCalledWith(replies[0].requestKey)
    await state().setCyclingStrategy('cycle-shortest')
    state().undoPlanner()
    await settled()
    state().redoPlanner()
    await settled()
    expect(state().legs.every(l => l.mode === 'cycle-shortest' && l.reviewPending)).toBe(true)
    const current = state().legs
    for (const packet of replies.slice(0,-4)) deliver(packet)
    expect(state().legs).toBe(current)
    state().clearRoute()
    for (const packet of replies) deliver(packet)
    expect(state().legs).toEqual([])
    expect(replies.length).toBeGreaterThanOrEqual(17)
  })
})
