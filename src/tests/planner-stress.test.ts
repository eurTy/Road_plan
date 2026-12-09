import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { clearLegCacheForTests, useAppStore } from '../renderer/src/store/useAppStore'
import type { Coord, RoutingMode } from '../shared/types'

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
        coordinatesList: legs.map((l) => buildCurvedLegCoords(l.waypoints[0], l.waypoints[l.waypoints.length - 1], 80))
      }),
      cancelPreviewRoute: async () => {},
      cancelRoute: async () => {}
    }
    ;(globalThis as unknown as { window: { roadplan: typeof mockApi } }).window = {
      roadplan: mockApi
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('handles 30 waypoints + 15-leg merge + O(1) start/end/middle deletions without O(N) re-routing or straight-line collapse', async () => {
    const store = useAppStore.getState()

    // 1. Add 30 waypoints (~14,500+ coordinates total across 29 legs)
    for (let i = 0; i < 30; i++) {
      await store.addWaypoint(110.5 + i * 0.15, 25.0 + Math.sin(i * 0.4) * 0.5, `WP-${i}`)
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

  it('aborts superseded rapid previewLegs requests and resolves only the latest road preview', async () => {
    const svc = new BRouterService('C:/tmp/rp-test-ud', 'C:/Work/Projects/Road_plan/resources/profiles')
    let callSeq = 0
    let profileCalls = 0
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.includes('/profile/')) {
        profileCalls++
        return Promise.resolve(
          new Response(JSON.stringify({ profileid: 'custom_rp_mock' }), { status: 200 })
        )
      }
      const mySeq = ++callSeq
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
                properties: {},
                geometry: {
                  type: 'LineString',
                  coordinates: [
                    [116.39, 39.9, 40],
                    [116.395 + mySeq * 0.001, 39.905, 42],
                    [116.4, 39.91, 45]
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
    expect(completed[0].coordinatesList[0].length).toBe(3)
    expect(profileCalls).toBe(0)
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
        coordinatesList: legs.map((l) => buildCurvedLegCoords(l.waypoints[0], l.waypoints[l.waypoints.length - 1], 20))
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
      computeRoute: (waypoints: [number, number][], _mode: RoutingMode, requestKey?: string) => {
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
        coordinatesList: legs.map((l) => buildCurvedLegCoords(l.waypoints[0], l.waypoints[l.waypoints.length - 1], 30))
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

  it('enforces BRouterService remote concurrency<=2, >60km preview cutoff, requestKey abort, and watchdog diagnostics', async () => {
    const svc = new BRouterService('C:/tmp/rp-test-conc', 'C:/Work/Projects/Road_plan/resources/profiles')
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

    // A) >60 km drag preview skips remote fetch immediately
    const widePreview = await svc.previewLegs([
      { waypoints: [[116.3, 39.9], [118.5, 40.5]], mode: 'cycle-frontage' }
    ])
    expect(widePreview.aborted).toBe(false)
    expect(widePreview.coordinatesList[0]).toEqual([])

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
    const wd = await svc.route([[115.0, 26.5], [120.7, 28.0]], 'cycle-frontage')
    expect(wd.source).toBe('direct')
    expect(wd.warning).toMatch(/熔断/)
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

  it('maintains leg-waypoint invariants across merge, split, move, reverse, undo, redo, climb pref, and nogos', async () => {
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

    await useAppStore.getState().setClimbPreference('flat')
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
      previewRoute: async () => ({ aborted: false, coordinatesList: [] }),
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
    await useAppStore.getState().setLegMode(0, 'cycle-main')
    expect(useAppStore.getState().legs[0].isDirectFallback).toBeUndefined()
    expect(useAppStore.getState().legs[0].risks?.length).toBe(1)

    // Dismiss risk -> saved to localStorage and survives climb preference re-route
    useAppStore.getState().dismissLegRisk(0, mockBridgeRisk)
    expect(useAppStore.getState().legs[0].risks?.length).toBe(0)
    expect(useAppStore.getState().dismissedRiskKeys.length).toBe(1)
    expect(storeMem.get('roadplan_dismissed_risks')).toBeTruthy()

    await useAppStore.getState().setClimbPreference('flat')
    expect(useAppStore.getState().legs[0].risks?.length).toBe(0)

    // Restore dismissed risks -> re-appears
    await useAppStore.getState().restoreDismissedRisks()
    expect(useAppStore.getState().dismissedRiskKeys.length).toBe(0)
    expect(useAppStore.getState().legs[0].risks?.length).toBe(1)

    delete (globalThis as unknown as { localStorage?: unknown }).localStorage
  })

  it('never drops same-leg recompute when an aborted addWaypoint request finishes late after setClimbPreference', async () => {
    const pendingControllers = new Map<string, (aborted: boolean) => void>()

    const mockApi = {
      computeRoute: (
        waypoints: [number, number][],
        _mode: RoutingMode,
        reqOrOpts?: string | { requestKey?: string; climbPreference?: string }
      ) => {
        const requestKey = typeof reqOrOpts === 'string' ? reqOrOpts : reqOrOpts?.requestKey
        const climbPref = typeof reqOrOpts === 'object' ? reqOrOpts.climbPreference : 'balanced'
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
          const delay = climbPref === 'flat' ? 60 : 200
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
      previewRoute: async () => ({ aborted: false, coordinatesList: [] }),
      cancelPreviewRoute: async () => {},
      cancelRoute: async () => {}
    }
    ;(globalThis as unknown as { window: { roadplan: typeof mockApi } }).window = {
      roadplan: mockApi
    }

    await useAppStore.getState().addWaypoint(121.46006, 31.14098, '上海')
    // Start Leg 0 without awaiting (simulating 189km leg still routing while user clicks climb pref)
    const addPromise = useAppStore.getState().addWaypoint(119.84672, 30.15671, '富阳')
    await new Promise((r) => setTimeout(r, 15))
    expect(useAppStore.getState().legs[0].isPending).toBe(true)

    const climbPromise = useAppStore.getState().setClimbPreference('flat')
    await Promise.all([addPromise, climbPromise])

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
        reqOrOpts?: string | { requestKey?: string; climbPreference?: string; nogos?: unknown[] }
      ) => {
        const climbPref = typeof reqOrOpts === 'object' ? reqOrOpts.climbPreference : 'balanced'
        const isLeg0 = Math.abs(waypoints[0][0] - 121.46) < 0.05
        // Leg 0 takes much longer when recomputing under climbPref=flat
        const delay = climbPref === 'flat' ? (isLeg0 ? 140 : 15) : 10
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
      previewRoute: async () => ({ aborted: false, coordinatesList: [] }),
      cancelPreviewRoute: async () => {},
      cancelRoute: async () => {}
    }
    ;(globalThis as unknown as { window: { roadplan: typeof mockApi } }).window = {
      roadplan: mockApi
    }

    await useAppStore.getState().addWaypoint(121.46, 31.14, 'Start')
    await useAppStore.getState().addWaypoint(119.84, 30.15, 'Mid')
    await useAppStore.getState().addWaypoint(118.63, 29.41, 'End')

    // Start climb preference batch (recomputes Leg 0 slow + Leg 1 fast)
    const climbPromise = useAppStore.getState().setClimbPreference('flat')
    await new Promise((r) => setTimeout(r, 40))

    // Leg 1 already finished while Leg 0 is still in flight; click "绕开" on Leg 1!
    const leg1Mid = useAppStore.getState().legs[1].coordinates[30]
    const nogoPromise = useAppStore.getState().addNogoPoint(leg1Mid[0], leg1Mid[1], '绕开隧道', 150)

    await Promise.all([climbPromise, nogoPromise])

    const finalState = useAppStore.getState()
    expect(finalState.isRouting).toBe(false)
    expect(finalState.legs[0].isPending).toBeUndefined()
    expect(finalState.legs[0].coordinates.length).toBe(60)
    expect(finalState.legs[1].coordinates.length).toBe(60)
  })
})
