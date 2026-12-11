import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { useAppStore } from '../renderer/src/store/useAppStore'
import { navigationExportIssue, navigationExportReviewCrossings } from '../shared/geo'
import { requiresEmergencyNavigationReview, routeGeometry } from '../shared/route-choices'
import type { Coord, RouteLeg, RouteRiskSegment, RouteWaypoint } from '../shared/types'

const waypoints: RouteWaypoint[] = [
  { id: 'west', lon: 118.00, lat: 24.50 },
  { id: 'middle', lon: 118.004, lat: 24.50 },
  { id: 'east', lon: 118.008, lat: 24.50 }
]
const coordinates: Coord[] = waypoints.map(({ lon, lat }) => [lon, lat])
const risk: RouteRiskSegment = { kind: 'bridge', access: 'unverified', label: '跨水桥梁通行待核实',
  distanceM: 400, coordinates: [coordinates[0], coordinates[1]] }

function leg(fromIndex: number, toIndex: number): RouteLeg {
  return {
    id: `${fromIndex}:${toIndex}`,
    fromIndex,
    toIndex,
    fromWaypointId: waypoints[fromIndex].id,
    toWaypointId: waypoints[toIndex].id,
    mode: 'cycle-main',
    coordinates: coordinates.slice(fromIndex, toIndex + 1),
    distanceM: 400 * (toIndex - fromIndex),
    ascentM: 0,
    descentM: 0
  }
}

afterEach(() => {
  useAppStore.setState({ waypoints: [], legs: [], cuePoints: [], undoStack: [], redoStack: [] })
})

describe('planner navigation review', () => {
  it('highlights a non-dismissable draft-only bridge and retains it after inserting a waypoint', async () => {
    const module = '../renderer/src/components/PlannerSidebar.tsx'
    const { LegNavigationHold } = await import(module)
    const whole = { ...leg(0, 2), toIndex: 1, risks: [risk],
      parts: [{ startIndex: 0, endIndex: 2, source: 'local-brouter' as const }] }
    useAppStore.setState({ waypoints: [waypoints[0], waypoints[2]], legs: [whole], cuePoints: [] })
    const banner = renderToStaticMarkup(createElement(LegNavigationHold, { leg: whole, index: 0 }))
    expect(banner).toContain('leg-bridge-tunnel-hold-0')
    expect(banner).toContain('仅可保存草稿')
    expect(renderToStaticMarkup(createElement(LegNavigationHold, { leg: leg(0, 1), index: 0 }))).toBe('')

    useAppStore.getState().dismissLegRisk(0, risk)
    expect(useAppStore.getState().legs[0].risks).toEqual([risk])
    await useAppStore.getState().insertWaypointAtLeg(0, waypoints[1].lon, waypoints[1].lat)
    const split = useAppStore.getState().legs
    expect(split).toHaveLength(2)
    expect(split[0].risks?.[0]?.access).toBe('unverified')
    expect(navigationExportIssue(split)).toContain('通行待核实')
  })

  it('keeps online source ranges after merging, including locally computed neighbor parts', () => {
    const local: RouteLeg = { ...leg(0, 1), parts: [{ startIndex: 0, endIndex: 1, source: 'local-brouter' }] }
    const online: RouteLeg = { ...leg(1, 2), parts: [{ startIndex: 0, endIndex: 1, source: 'online-osrm' }] }
    useAppStore.setState({ waypoints, legs: [local, online], cuePoints: [] })
    expect(useAppStore.getState().mergeLegs(0, 1)).toBe(true)
    const merged = useAppStore.getState().legs
    expect(merged[0].parts).toEqual([{ startIndex: 0, endIndex: 1, source: 'local-brouter' },
      { startIndex: 1, endIndex: 2, source: 'online-osrm' }])
    expect(requiresEmergencyNavigationReview(merged)).toBe(true)
  })

  it('keeps a missing-tag crossing highlighted and reviewable after splitting the geometry', async () => {
    const module = '../renderer/src/components/PlannerSidebar.tsx'
    const { LegNavigationHold } = await import(module)
    const reviewRisk = { ...risk, requiresExportReview: true as const }
    const whole = { ...leg(0, 2), toIndex: 1, risks: [reviewRisk],
      parts: [{ startIndex: 0, endIndex: 2, source: 'local-brouter' as const }] }
    expect(renderToStaticMarkup(createElement(LegNavigationHold, { leg: whole, index: 0 }))).toContain('导出导航时需逐项核验')
    useAppStore.setState({ waypoints: [waypoints[0], waypoints[2]], legs: [whole], cuePoints: [] })
    useAppStore.getState().dismissLegRisk(0, reviewRisk)
    await useAppStore.getState().insertWaypointAtLeg(0, waypoints[1].lon, waypoints[1].lat)
    const split = useAppStore.getState().legs
    expect(navigationExportReviewCrossings(split)).toEqual([{ legIndex: 0, risk: reviewRisk }])
    expect(navigationExportIssue(split)).toBeUndefined()
  })

  it('stores the hard hold with the exact route geometry when choosing and restoring an alternative', () => {
    const original = { ...leg(0, 1), routingIssue: { code: 'blocked-crossing' as const } }
    const alternative = routeGeometry({ ...leg(0, 1), coordinates: [coordinates[0], [118.002, 24.501], coordinates[1]] })
    useAppStore.setState({ waypoints: waypoints.slice(0, 2), cuePoints: [], legs: [{ ...original,
      review: { reason: 'structure', label: '跨水桥梁', amapUrl: '', options: [], alternatives: [
        { id: 'verified-detour', section: 0, source: 'brouter', anchor: [118.002, 24.501], path: alternative }
      ] }
    }] })
    const { selectRouteAlternative } = useAppStore.getState()
    selectRouteAlternative(original.id, 'verified-detour')
    expect(navigationExportIssue(useAppStore.getState().legs)).toBeUndefined()
    selectRouteAlternative(original.id, undefined)
    expect(navigationExportIssue(useAppStore.getState().legs)).toContain('禁骑')
  })
})
