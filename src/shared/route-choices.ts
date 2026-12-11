import type { RouteGeometry } from './types'

/** Copy all path-dependent fields together, including absent warnings and risks. */
export function routeGeometry(path: RouteGeometry): RouteGeometry {
  return {
    coordinates: path.coordinates, distanceM: path.distanceM, ascentM: path.ascentM,
    descentM: path.descentM, parts: path.parts, risks: path.risks, warning: path.warning,
    auditIncomplete: path.auditIncomplete, needsManualVerify: path.needsManualVerify
  }
}
