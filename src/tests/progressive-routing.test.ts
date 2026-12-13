import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { mergeReviewedRoute, newTimings, REVIEW_TIMEOUT_MS } from '../main/routing/route-phases'
import { CyclingQueryCache, queryAmapCyclingPaths, sameReviewCorridor } from '../main/routing/amap-cycling-review'
import type { ReviewWindow } from '../main/routing/local-route-review'
import * as net from '../main/routing/net-fetch'
import type { Coord, RouteResult, RouteReviewUpdate } from '../shared/types'

const points: [number, number][] = [[114.21,30.53],[114.22,30.53]]
const line: Coord[] = [[...points[0],10],[114.215,30.53,11],[...points[1],12]]
const bypass: Coord[] = [line[0],[114.213,30.534,27],[114.217,30.534,28],line[2]]
const graph = (coordinates: Coord[], distanceM: number): RouteResult => ({
  source: 'local-brouter', distanceM, coordinates, ascentM: 18, descentM: 16, parts: [
    { startIndex:0, endIndex:coordinates.length-1, source:'local-brouter' }
  ]
})
const first = graph(line, 1000)
const options = { requestKey:'test', onlineFallback:'never' as const,
  reviewContext:{ projectRevision:2, legRevision:1, legId:'first', inputHash:'test-input' } }
const identity = { requestKey: options.requestKey, ...options.reviewContext }
let tags = 'highway=tertiary bicycle=yes'
const find = vi.fn(async () => ({ roads: [], toleranceM: 0 }))
const event = vi.fn<(e: RouteReviewUpdate) => void>()
function local() {
  const s = new BRouterService(tmpdir(), 'resources/profiles', { find })
  Object.assign(s, { localRunning:true })
  return s
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('AMAP_WEB_SERVICE_KEY','')
  tags = 'highway=tertiary bicycle=yes'
  vi.spyOn(net,'onlineNetworkAvailable').mockReturnValue(true)
  vi.spyOn(net,'fetchWithProxy').mockImplementation(async url => {
    if (new URL(url).hostname !== '127.0.0.1') return new Response('',{status:503})
    const messages = [[],...line.slice(1).map(([x,y,z]) => [Math.round(x*1e6),Math.round(y*1e6),z,480,1000,0,0,0,0,tags])]
    return Response.json({features:[{properties:{messages}, geometry:{type:'LineString',coordinates:line}}]})
  })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('first line and independent review', () => {
  it('performs the strategy locally, reuses it after the reply, sends one complete identity and releases both leases', async () => {
    const s = local()
    const releases: ReturnType<typeof vi.fn>[] = []
    Object.assign(s,{tiles:{
      has:async () => true, touch:async () => {}, beginSolve:async () => () => {},
      reserve: () => {
        const release = vi.fn(async () => {})
        releases.push(release)
        return { add:() => {}, release }
      }
    }})
    const result = await s.route(points,'cycle-main',options,undefined,[],undefined,event)
    expect(result).toMatchObject({ source:'local-brouter', reviewPending:identity, coordinates:line })
    expect(find).not.toHaveBeenCalled()
    expect(releases).toHaveLength(2)
    expect(releases[0]).toHaveBeenCalledOnce()
    expect(releases[1]).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(event).toHaveBeenCalledOnce())
    expect(event.mock.calls[0][0]).toMatchObject({ ...identity, status:'reviewed', result:{coordinates:line, reviewPending:undefined} })
    expect(find).toHaveBeenCalledOnce()
    expect(releases[1]).toHaveBeenCalledOnce()
    expect(net.fetchWithProxy).toHaveBeenCalledTimes(2)
    expect(event.mock.calls[0][0].result.diagnostics?.timings?.localReuses).toBeGreaterThan(0)
  })

  it.each(['unreadable','inside','offline','no-key'] as const)('does not dispatch review traffic for %s',async scenario => {
    if (scenario !== 'no-key') vi.stubEnv('AMAP_WEB_SERVICE_KEY','not-exported')
    if (scenario === 'offline') vi.mocked(net.onlineNetworkAvailable).mockReturnValue(false)
    const zones = scenario === 'unreadable' ? null : scenario === 'inside' ? [{
      enabled:true, zoneId:'p', name:'private', shapeType:'circle' as const, coordinates:[points[0]],
      radiusM:50, exitGates:[], createdAt:'2026-01-01'
    }] : []
    tags = 'highway=secondary bridge=yes estimated_river_class=6'
    const result = await local().route(points, scenario === 'no-key' ? 'cycle-shortest' : 'cycle-main',
      options,undefined,zones,undefined,event)
    expect(result.reviewPending).toBeUndefined()
    expect(result.coordinates.length).toBeGreaterThan(0)
    expect(vi.mocked(net.fetchWithProxy).mock.calls.every(([url]) => new URL(url).hostname === '127.0.0.1')).toBe(true)
    expect(event).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
  })

  it.each([['highway=primary bridge=yes bicycle=no','blocked-crossing'],
    ['route=ferry bicycle=no','blocked-ferry']])('blocks %s before exposing geometry', async (way,code) => {
    tags = way
    const r = await local().route(points,'cycle-main',options,undefined,[],undefined,event)
    expect(r).toMatchObject({ source:'direct', blockedByProhibition:true, routingIssue:{code}, coordinates:[] })
    expect(r.reviewPending).toBeUndefined()
    expect(event).not.toHaveBeenCalled()
  })

  it('invalidates negative local solves when missing corridor coverage is acquired', async () => {
    const s = local()
    const ensure = vi.fn(async () => {})
    Object.assign(s, { tiles:{
      has:vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(true), ensure,
      reserve:() => ({add:() => {}, release:async () => {}}), touch:async () => {}, beginSolve:async () => () => {}
    } })
    vi.mocked(net.fetchWithProxy).mockResolvedValueOnce(new Response('no route',{status:400}))
    const r = await s.route(points,'cycle-shortest',options,undefined,[],undefined,event)
    expect(ensure).toHaveBeenCalledOnce()
    expect(r).toMatchObject({ source:'local-brouter', diagnostics:{downloaded:true,timings:{localSolves:2}} })
  })

  it('checks the main-road profile for a shorter bike-permitted ferry when distance routing leaves boarding unknown', async () => {
    const direct: Coord[] = [line[0], [114.213,30.53,10], [114.217,30.53,11], line[2]]
    vi.mocked(net.fetchWithProxy).mockImplementation(async url => {
      const main = new URL(url).searchParams.get('profile') === 'cycling-main-road'
      const coordinates = main ? direct : bypass
      const messages = [[],...coordinates.slice(1).map(([x,y,z], i) => [
        Math.round(x*1e6),Math.round(y*1e6),z,360,1000,0,0,0,0,
        i === 1 ? (main ? 'route=ferry bicycle=yes' : 'route=ferry') : 'highway=primary bicycle=yes'
      ])]
      return Response.json({features:[{properties:{messages}, geometry:{type:'LineString',coordinates}}]})
    })
    const result = await local().route(points,'cycle-shortest',options,undefined,[],undefined,event)
    expect(result.coordinates).toEqual(direct)
    expect(result.parts?.find(part => part.ferry)?.ferry?.bicycle).toBe('allowed')
    const queries = vi.mocked(net.fetchWithProxy).mock.calls.map(([url]) => new URL(url).searchParams)
    expect(queries.map(q => q.get('profile:roadplan_strategy') ?? q.get('profile')).sort())
      .toEqual(['0','2','cycling-main-road'])
  })

  it('does no graph or provider work beyond 250 km',async () => {
    const r = await local().route([points[0],[117.5,34]],'cycle-main',options,undefined,[],undefined,event)
    expect(r.limitExceededM).toBeGreaterThan(250000)
    expect(net.fetchWithProxy).not.toHaveBeenCalled()
    expect(event).not.toHaveBeenCalled()
  })

  it.each([true,false])('frees the independent lease even if a source ignores cancellation (explicit %s)', async cancel => {
    vi.useFakeTimers()
    const s = local()
    const release = vi.fn(async () => {})
    Object.assign(s, { tiles:{reserve: () => ({release})} })
    let signal!: AbortSignal
    const ignored = (token: AbortSignal) => { signal = token; return new Promise<RouteResult>(() => {}) }
    s['scheduleReview'](identity,{...first,diagnostics:{policy:'covered',attempts:[]}},newTimings(),0,[],ignored,event)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(false)
    if (cancel) s.cancelRoute(identity.requestKey)
    await vi.advanceTimersByTimeAsync(cancel ? 1 : REVIEW_TIMEOUT_MS)
    expect(signal.aborted).toBe(true)
    expect(release).toHaveBeenCalledOnce()
    expect(s['backgroundReviews'].size).toBe(0)
    if (cancel) expect(event).not.toHaveBeenCalled()
    else expect(event).toHaveBeenCalledWith(expect.objectContaining({status:'timeout', result:expect.objectContaining({coordinates:line})}))
  })

  it('reserves the second slot for new first lines and serves them before an older queued review', async () => {
    const s = local()
    const order: string[] = []
    let open!: () => void, openOther!: () => void
    const hold = new Promise<void>(r => {open = r})
    const other = new Promise<void>(r => {openOther = r})
    const job = (name: string, review: boolean, gate?: Promise<void>) =>
      s['runWithRoutingSlot'](undefined,async () => { order.push(name); await gate },review,review)
    const jobs = [job('review',true,hold),job('optional',true),job('first',false,other),job('new',false)]
    expect(order).toEqual(['review','first'])
    open()
    await jobs[0]
    expect(order[2]).toBe('new')
    openOther()
    await Promise.all(jobs)
    expect(s['routingInFlight']).toBe(0)
  })
})

describe('safety upgrades and shared queries', () => {
  it.each([[200_000,208_000,true], [200_000,208_001,false], [244_000,250_001,false],
    [20_000,25_001,false], [1_000,2_501,false]] as const)('uses the same safety ceiling for %i to %i', (from,to,accepted) => {
    const risk: RouteResult = { ...first, distanceM:from, risks:[{ kind:'tunnel', highMotorExposure:true,
      access:'unverified', label:'待核',distanceM:800,coordinates:line }] }
    expect(mergeReviewedRoute(risk,graph(bypass,to)).coordinates).toEqual(accepted ? bypass : line)
  })

  it('keeps a preference change optional, prioritises 3D safety and never promotes a comparison', () => {
    const detour = graph(bypass,1600)
    const stable = mergeReviewedRoute(first,detour)
    expect(stable.coordinates).toEqual(line)
    expect(stable.review?.alternatives?.[0].path.coordinates).toEqual(bypass)
    const risk: RouteResult = { ...first,risks:[{ kind:'bridge', highMotorExposure:true, access:'unverified',
      label:'待核',distanceM:800,coordinates:line }] }
    const provider: RouteResult = { ...graph(bypass.map(([x,y]) => [x,y]),1450), source:'amap-cycling',
      parts:[{source:'amap-cycling',startIndex:0,endIndex:3}],auditIncomplete:true }
    const review = { reason:'carriageway' as const,label:'复核',amapUrl:'',options:[],
      alternatives:[{id:'road',section:0,source:'brouter' as const,anchor:points[0],path:detour}] }
    expect(mergeReviewedRoute(risk,{ ...provider,review }).coordinates).toEqual(bypass)
    expect(mergeReviewedRoute(risk,{ ...first,review:{...review,alternatives:[
      {...review.alternatives[0],reviewOnly:true}]}}).coordinates).toEqual(line)
    const blocked: RouteResult = { ...first, source:'direct', coordinates:[],blockedByProhibition:true }
    expect(mergeReviewedRoute(first,blocked)).toBe(blocked)
  })

  it('paces optional requests behind new critical crossing checks', async () => {
    const window: ReviewWindow = { kind:'bridge', reason:'carriageway', label:'bridge', coordinates:line, crossing:line }
    const sent: number[] = []
    vi.mocked(net.fetchWithProxy).mockImplementation(async () => {
      sent.push(performance.now())
      return new Response('', {status:503})
    })
    const completed: string[] = []
    const run = (name: string, optional: boolean) => queryAmapCyclingPaths([points[0], points[1]],
      'cycle-main','fixture',new AbortController().signal,{window,optional}).then(() => completed.push(name))
    await Promise.all([run('first',false),run('optional',true),run('critical',false)])
    expect(completed).toEqual(['first','critical','optional'])
    expect(sent[2]-sent[1]).toBeGreaterThanOrEqual(1030)
  }, 8000)

  it('shares a pending provider reply only on the same directed structure with matching intent', async () => {
    const window: ReviewWindow = { kind:'bridge', reason:'carriageway', label:'bridge', coordinates:line,
      crossing:line, roadEvidence:'primary bridge layer=1' }
    const near: ReviewWindow = { ...window,crossing:line.map(([x,y]) => [x+.000005,y]) }
    expect(sameReviewCorridor(window,near)).toBe(true)
    for (const other of [{...near,kind:'tunnel' as const},{...near,roadEvidence:'primary bridge layer=2'},
      {...near,reason:'structure' as const},{...near,crossing:line.slice().reverse()},
      {...near,crossing:line.map(([x,y]):Coord => [x,y+.00003])}]) expect(sameReviewCorridor(window,other)).toBe(false)
    const timings = newTimings(), cache = new CyclingQueryCache(timings)
    const query = (shift: number, w: ReviewWindow) => queryAmapCyclingPaths(
      [[114.21+shift,30.53],[114.22+shift,30.53]],'cycle-main','fixture',new AbortController().signal,{cache,window:w})
    await Promise.all([query(0,window),query(.00008,near)])
    await query(.00005,window)
    expect(timings).toMatchObject({amapRequests:1,amapReuses:2})
  })
})
