import { gcj02ToWgs84Coord, wgs84ToGcj02Coord } from '../../shared/coords'
import { computeGeodesicLengthMeters, fastHaversineMeters, isPointInPolygonRing, ROUTE_LEG_LIMIT_M } from '../../shared/geo'
import { routeGeometry } from '../../shared/route-choices'
import type { Coord, CyclingMode, NogoPoint, PrivacyZone, RouteResult, RouteReviewOption, RouteReviewSection } from '../../shared/types'
import { hasContinuousProviderSteps, usesRestrictedCarriageway, verifyAmapCycling, type CyclingQueryCache } from './amap-cycling-review'
import { amapCyclingReviewUrl, distanceSamples, isMainlandPoint, reviewEndpoints, structureReviewWindow } from './local-route-review'
import type { NativeRouting } from './native-routing'
import { addRouteAlternative } from './route-alternatives'
import {
  carriagewayReviewCrossings, parseTags, structureKind, taggedAccess, type ReviewCrossing, type StructureAuditRow
} from './structure-access'

function unknownCrossings(rows: readonly StructureAuditRow[]): ReviewCrossing[] {
  const crossings = carriagewayReviewCrossings(rows)
  let run: ReviewCrossing | undefined
  const add = () => {
    if (run && computeGeodesicLengthMeters(run.coordinates) >= 50 &&
        !crossings.some((crossing) => usesRestrictedCarriageway(run!.coordinates, crossing.coordinates))) {
      crossings.push(run)
    }
    run = undefined
  }
  for (const row of rows) {
    const tags = parseTags(row.tags)
    const kind = structureKind(tags)
    const direction = tags.get('reversedirection') === 'yes' ? 'backward' : 'forward'
    const permission = tags.get('bicycle:' + direction) ?? tags.get('bicycle') ?? ''
    const lane = tags.get('cycleway:both') ?? tags.get(direction === 'forward' ? 'cycleway:right' : 'cycleway:left') ??
      tags.get('cycleway') ?? ''
    const allowed = !taggedAccess(tags) && (/^(yes|designated|permissive|official|public)$/.test(permission) ||
      tags.get('highway') === 'cycleway' || /^(lane|track|shared_lane|shoulder)$/.test(lane))
    if (!kind || allowed || taggedAccess(tags) === 'prohibited' || tags.get('route') === 'ferry') {
      add()
      continue
    }
    const shared = run?.coordinates.at(-1)
    if (run?.kind !== kind || shared?.[0] !== row.slice[0][0] || shared?.[1] !== row.slice[0][1]) add()
    if (run) run.coordinates.push(...row.slice.slice(1))
    else run = { kind, label: kind === 'bridge' ? '桥梁骑行通行待核对' : '隧道骑行通行待核对', coordinates: [...row.slice] }
  }
  add()
  return crossings
}

function publicReviewPoint(point: [number, number], zones: PrivacyZone[]): boolean {
  if (!isMainlandPoint(point)) return false
  const [x, y] = wgs84ToGcj02Coord(point)
  const transmitted = gcj02ToWgs84Coord([Number(x.toFixed(6)), Number(y.toFixed(6))])
  return !zones.some((zone) => zone.enabled && [point, transmitted].some(([lon, lat]) => {
    if (zone.shapeType === 'polygon') return isPointInPolygonRing([lon, lat], zone.coordinates)
    const centre = zone.coordinates[0]
    return centre && fastHaversineMeters(lon, lat, ...centre) <= zone.radiusM + 2
  }))
}

type ReviewedRoad = RouteResult & { auditRows: StructureAuditRow[] }

export async function reviewLocalCrossings<T extends ReviewedRoad>(
  base: T, mode: CyclingMode, key: string | undefined, zones: PrivacyZone[] | null | undefined,
  native: NativeRouting, signal: AbortSignal,
  reroute: (nogos: NogoPoint[], signal: AbortSignal) => Promise<T | undefined>
): Promise<T> {
  if (!zones) return base
  const windows = unknownCrossings(base.auditRows).flatMap((crossing) => {
    const window = structureReviewWindow(base.coordinates, crossing, 'carriageway')
    if (!window?.crossingPoint || !isMainlandPoint(window.crossingPoint) ||
        computeGeodesicLengthMeters(window.coordinates) > 12000) return []
    const points = reviewEndpoints(window.coordinates)
    return points.every((point) => publicReviewPoint(point, zones)) ? [{ window, crossing, points }] : []
  })
  if (!windows.length) return base
  const limit = AbortSignal.any([signal, AbortSignal.timeout(8500)])
  const cache: CyclingQueryCache = new Map()
  const sections: RouteReviewSection[] = []
  let selected = base
  let avoided: NogoPoint[] = []
  const bypassed: Coord[][] = []
  for (const { window, crossing, points } of windows.slice(0, 3)) {
    if (limit.aborted || !usesRestrictedCarriageway(crossing.coordinates, selected.coordinates)) continue
    const local: RouteReviewOption = { id: 'current', mode, coordinates: window.coordinates,
      distanceM: Math.round(computeGeodesicLengthMeters(window.coordinates)) }
    const provider: RouteReviewOption[] = []
    const check = await verifyAmapCycling(window, mode, [local], key, limit, provider, undefined, points, native, cache)
    const section: RouteReviewSection = { reason: 'carriageway', label: window.label, amapUrl: amapCyclingReviewUrl(points) ?? '',
      options: [local], amapCheck: check }
    sections.push(section)
    if (check.status !== 'detour' || limit.aborted ||
        !provider.some((path) => !path.requiresWalking && !path.hasFerry && hasContinuousProviderSteps(path))) continue
    const blocked = distanceSamples(crossing.coordinates, 5).slice(1, -1).map(([lon, lat], i) => ({
      id: `amap-crossing-${sections.length}-${i}`, lon, lat, radiusM: 5
    }))
    const candidate = await reroute([...avoided, ...blocked], limit).catch(() => undefined)
    const mustAvoid = [...bypassed, crossing.coordinates]
    const avoidsCrossings = (line: Coord[]) => !mustAvoid.some((crossing) => usesRestrictedCarriageway(crossing, line))
    if (!candidate || candidate.distanceM > ROUTE_LEG_LIMIT_M || candidate.risks?.some((risk) => risk.access === 'prohibited') ||
        !avoidsCrossings(candidate.coordinates)) {
      section.amapCheck = { ...check, detail: check.detail + '。本地路网未找到可连通的绕行' }
      continue
    }
    const pending = unknownCrossings(candidate.auditRows).some((other) =>
      !usesRestrictedCarriageway(other.coordinates, selected.coordinates))
    section.options.push({ id: 'bypass', mode, ...routeGeometry(candidate) })
    if (pending) {
      const alternatives = [...(selected.review?.alternatives ?? [])]
      const bypass = addRouteAlternative(alternatives, selected, candidate,
        { id: `go-crossing-detour-${sections.length}`, section: sections.length - 1, source: 'local-go', bypass: true }, crossing.coordinates)
      if (bypass) bypass.reviewOnly = true
      section.amapCheck = { ...check, detail: check.detail + '。本地绕行仍有待核桥隧' }
      selected = { ...selected, review: { ...section, alternatives } }
    } else {
      avoided = [...avoided, ...blocked]
      bypassed.push(crossing.coordinates)
      section.amapCheck = { ...check, detail: check.detail + '。已改用本地 Go 绕行' }
      selected = { ...candidate, accessRerouted: 'amap',
        review: candidate.review && { ...candidate.review,
          alternatives: candidate.review.alternatives?.filter((route) => avoidsCrossings(route.path.coordinates)) },
        warning: [candidate.warning, '已参考高德桥隧复核结果采用本地绕行'].filter(Boolean).join('。') }
    }
  }
  if (!sections.length) return base
  const [first, ...otherSections] = sections
  return { ...selected, review: { ...first, otherSections, alternatives: selected.review?.alternatives } }
}
