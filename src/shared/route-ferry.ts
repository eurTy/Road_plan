import type { RouteLeg, RoutePart, RoutingMode } from './types'

export type FerryStatus = 'manual' | NonNullable<RoutePart['ferry']>['bicycle']
export const FERRY_LABELS: Record<FerryStatus, string> = {
  manual: '手绘水上 · 渡线待核', unknown: '轮渡 · 携车待核', allowed: '轮渡 · 可携车', dismount: '轮渡 · 推车登船'
}
type Path = Pick<RouteLeg, 'parts' | 'coordinates' | 'warning'> & { mode?: RoutingMode }

/** A carrier's bicycle policy applies to a mapped crossing, never to a drawn water line. */
export function ferryStatus(path: Path): FerryStatus | undefined {
  if (path.mode === 'ferry') return 'manual'
  let status: FerryStatus | undefined
  for (const part of path.parts ?? []) {
    if (!part.ferry) continue
    const { startIndex, endIndex } = part
    if (part.source === 'direct' || !Number.isInteger(startIndex) || !Number.isInteger(endIndex) ||
        startIndex < 0 || endIndex <= startIndex || endIndex >= path.coordinates.length) return 'unknown'
    if (part.ferry.bicycle !== 'allowed' && part.ferry.bicycle !== 'dismount') return 'unknown'
    if (!status || part.ferry.bicycle === 'dismount') status = part.ferry.bicycle
  }
  // Earlier saved routes kept only the ferry notice and no boarding evidence or indices.
  if (!status && path.warning?.includes('路线含轮渡')) return 'unknown'
  return status
}
