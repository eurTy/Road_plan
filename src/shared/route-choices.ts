import type { CyclingMode, RouteAlternative, RouteGeometry, RouteLeg, RoutingIssue, RoutingMode } from './types'

export const ROUTE_LEG_LIMIT_M = 250_000
export const AMAP_BICYCLING_PROFILE = 'amap-bicycling'

export function canReconstructCorridor(choice: RouteAlternative): boolean {
  const { path } = choice
  const distance = choice.providerTrip?.reportedDistanceM ?? path.distanceM
  return choice.source === 'amap' && !!(choice.reviewOnly || path.auditIncomplete) &&
    distance > 0 && distance <= ROUTE_LEG_LIMIT_M && path.coordinates.length >= 2 &&
    path.routingIssue?.code !== 'blocked-crossing' && path.routingIssue?.code !== 'blocked-ferry' &&
    !path.risks?.some(r => r.access === 'prohibited')
}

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

/** Copy all path-dependent fields together, including absent warnings and risks. */
export function routeGeometry(path: RouteGeometry): RouteGeometry {
  return {
    coordinates: path.coordinates, distanceM: path.distanceM, ascentM: path.ascentM,
    descentM: path.descentM, parts: path.parts, risks: path.risks, warning: path.warning, routingIssue: path.routingIssue,
    auditIncomplete: path.auditIncomplete, needsManualVerify: path.needsManualVerify
  }
}
