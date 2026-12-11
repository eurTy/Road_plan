import type { CyclingMode, RouteGeometry, RouteLeg, RoutingIssue, RoutingMode } from './types'

export const AMAP_BICYCLING_PROFILE = 'amap-bicycling'

export function isCyclingMode(mode: RoutingMode): mode is CyclingMode {
  return mode === 'cycle-main' || mode === 'cycle-low-climb' || mode === 'cycle-shortest' || mode === 'cycle-frontage'
}

export function lacksRoutingCoverage(issue: RoutingIssue | undefined): boolean {
  return issue?.code === 'missing-map' || issue?.code === 'outside-coverage'
}

export function canPrepareRoutingCoverage(leg: RouteLeg): boolean {
  return !leg.isPending && isCyclingMode(leg.mode) &&
    (lacksRoutingCoverage(leg.routingIssue) || leg.routingIssue?.code === 'disconnected')
}

export function requiresEmergencyNavigationReview(legs: readonly Pick<RouteLeg, 'parts'>[]): boolean {
  return legs.some((leg) => leg.parts?.some((part) => part.source === 'online-valhalla' || part.source === 'online-osrm'))
}

/** Copy all path-dependent fields together, including absent warnings and risks. */
export function routeGeometry(path: RouteGeometry): RouteGeometry {
  return {
    coordinates: path.coordinates, distanceM: path.distanceM, ascentM: path.ascentM,
    descentM: path.descentM, parts: path.parts, risks: path.risks, warning: path.warning, routingIssue: path.routingIssue,
    auditIncomplete: path.auditIncomplete, needsManualVerify: path.needsManualVerify
  }
}
