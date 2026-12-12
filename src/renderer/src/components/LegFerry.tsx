import { LngLatBounds, type Map as RoadMap } from 'maplibre-gl'
import { Ship } from 'lucide-react'
import { transformLineCoordsForDisplay } from '@shared/coords'
import { completedRouteParts } from '@shared/geo'
import { ferryStatus, FERRY_LABELS } from '@shared/route-ferry'
import type { RouteGeometry, RouteLeg } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

function showCrossing(path: RouteGeometry, parts: ReturnType<typeof completedRouteParts>) {
  const map = (window as Window & { __roadplanMap?: RoadMap }).__roadplanMap
  if (!map) return
  const crs = useAppStore.getState().getActiveBasemap().crs
  const bounds = new LngLatBounds()
  for (const part of parts) {
    const coords = path.coordinates.slice(part.startIndex, part.endIndex + 1)
    for (const [x, y] of transformLineCoordsForDisplay(coords, crs)) {
      const longitude = bounds.isEmpty() ? x : x + 360 * Math.round((bounds.getCenter().lng - x) / 360)
      bounds.extend([longitude, y])
    }
  }
  if (!bounds.isEmpty()) map.fitBounds(bounds, { padding: 60, maxZoom: 16, duration: 450 })
}

export function LegFerry({ leg, index }: { leg: RouteLeg; index: number }) {
  const select = useAppStore((s) => s.selectRouteAlternative)
  if (leg.isPending || leg.isDirectFallback) return null
  const current = ferryStatus(leg)
  const original = leg.originalPath
  const candidates: { id?: string; path: RouteGeometry }[] = [...(leg.review?.alternatives ?? [])]
  if (original) candidates.push({ path: original })
  const option = candidates.filter(({ id }) => id !== leg.selectedAlternativeId).flatMap(({ id, path }) => {
    const status = ferryStatus(path)
    return status && status !== 'manual' ? [{ id, path, status }] : []
  }).sort((a, b) => Number(a.status === 'unknown') - Number(b.status === 'unknown') || a.path.distanceM - b.path.distanceM)[0]
  if (!current && !option) return null
  const parts = current && current !== 'manual' ? completedRouteParts(leg).filter((part) => part.ferry?.bicycle === current && part.source !== 'direct') : []
  const names = [...new Set(parts.map((part) => part.ferry?.name).filter(Boolean))]
  const sources = [...new Set(parts.map((part) => part.source === 'amap-cycling' ? '高德普通自行车' : '骑行路网'))]
  const detail = [...names, ...sources, '班次请向渡口核实'].join(' · ')
  const mapped = current !== 'manual' && parts.length > 0
  const choose = option && (!current || (current === 'unknown' && option.status !== 'unknown'))
  const label = current && FERRY_LABELS[current]
  return <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-6 text-muted">
    {current && <span data-testid={`ferry-status-${index}`} className="inline-flex items-center gap-1.5">
      {(current === 'manual' || current === 'unknown') && <span aria-hidden="true" className="ui-dot is-warning" />}
      <Ship className="h-3 w-3" aria-hidden="true" />
      {mapped ? <button type="button" title={detail + ' · 定位渡线'} className="text-ink hover:underline"
        onClick={() => showCrossing(leg, parts)}>{label}</button> : label}
    </span>}
    {choose && <button type="button" data-testid={`choose-ferry-${index}`} onClick={() => select(leg.id, option.id)}
      className="inline-flex items-center gap-1 rounded bg-hover px-1.5 text-ink hover:text-accent" title={`两点间 ${(option.path.distanceM / 1000).toFixed(2)} km`}>
      <Ship className="h-3 w-3" aria-hidden="true" />选{FERRY_LABELS[option.status]}</button>}
    {current && original && !ferryStatus(original) && <button type="button" className="hover:text-ink hover:underline"
      onClick={() => select(leg.id, undefined)}>恢复原路线</button>}
  </div>
}
