import type { ElevationSample, RouteRiskSegment } from '@shared/types'

export function steepRiskDetails(risk: Pick<RouteRiskSegment, 'maxGradePct' | 'elevationChangeM'>): string {
  const { maxGradePct, elevationChangeM } = risk
  const details: string[] = []
  if (maxGradePct != null && Number.isFinite(maxGradePct)) details.push(`最大窗口坡度 ${maxGradePct.toFixed(1)}%`)
  if (elevationChangeM != null && Number.isFinite(elevationChangeM)) {
    details.push(`${elevationChangeM < 0 ? '下降' : '爬升'} ${Math.round(Math.abs(elevationChangeM))} m`)
  }
  return details.join(' · ')
}

export function elevationDomain(profiles: ElevationSample[][]) {
  let low = Infinity, high = -Infinity, endM = 0
  for (const profile of profiles) {
    for (const { ele, distanceM } of profile) {
      if (!Number.isFinite(ele)) continue
      low = Math.min(low, ele)
      high = Math.max(high, ele)
      endM = Math.max(endM, distanceM)
    }
  }
  if (!Number.isFinite(low)) return
  const padding = Math.max((high - low) * 0.05, (10 - (high - low)) / 2)
  const min = low - padding, max = high + padding
  const unit = 10 ** Math.floor(Math.log10((max - min) / 5))
  const step = [1, 2, 2.5, 5, 10].map(n => n * unit).find(n =>
    Number.isInteger(n) && Math.floor(max / n) - Math.ceil(min / n) < 5) ?? 10 * unit
  const ticks: number[] = []
  for (let v = Math.ceil(min / step) * step; v <= max; v += step) ticks.push(v || 0)
  return { min, max, ticks, endM }
}

export function sampleElevationBuckets(
  profiles: ElevationSample[][], width: number, distanceM: number, boundaries: number[]
): (ElevationSample | null)[] {
  const perMeter = Math.max(1, Math.floor(width)) / Math.max(1, distanceM)
  const edges = boundaries.slice().sort((a, b) => a - b)
  const result: (ElevationSample | null)[] = []
  let edge = 0
  for (const profile of profiles) {
    if (!profile.length) continue
    if (result.length) result.push(null)
    const keep = new Set([0, profile.length - 1])
    let bucket = -1, low = 0, high = 0
    for (let i = 0; i < profile.length; i++) {
      const point = profile[i]
      const next = Math.floor(point.distanceM * perMeter)
      if (bucket !== next) {
        keep.add(low).add(high)
        low = high = i
        bucket = next
      }
      if (point.ele < profile[low].ele) low = i
      if (point.ele > profile[high].ele) high = i
      while (edge < edges.length && edges[edge] <= point.distanceM) {
        keep.add(i)
        if (i && edges[edge] < point.distanceM) keep.add(i - 1)
        edge++
      }
    }
    keep.add(low).add(high)
    for (const i of [...keep].sort((a, b) => a - b)) result.push(profile[i])
  }
  return result
}
