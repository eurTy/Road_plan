import type { Map as RoadMap, Point, PointLike } from 'maplibre-gl'
import type { RouteHit } from '../store/useAppStore'

const reviewLayer = 'planner-route-review-line'
const selectedLayer = 'planner-route-line'
export const DRAG_THRESHOLD_PX = 5
export const draggedPastThreshold = (dx: number, dy: number) => Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX

function lineDistance(point: Point, line: number[][], map: RoadMap): number {
  let nearest = Infinity
  let a = map.project([line[0][0], line[0][1]])
  for (let i = 1; i < line.length; i++) {
    const b = map.project([line[i][0], line[i][1]])
    const dx = b.x - a.x, dy = b.y - a.y
    const t = Math.min(1, Math.max(0, ((point.x - a.x) * dx + (point.y - a.y) * dy) / (dx * dx + dy * dy || 1)))
    nearest = Math.min(nearest, Math.hypot(point.x - a.x - t * dx, point.y - a.y - t * dy))
    a = b
  }
  return nearest
}

/** Use the nearest stroke. Only offer a choice for visually indistinguishable hits. */
export function routeChoiceAt(map: RoadMap, point: Point): RouteHit[] | undefined {
  if (!map.getLayer(reviewLayer) || !map.getLayer(selectedLayer)) return
  const radius = 7
  const box: [PointLike, PointLike] = [[point.x - radius, point.y - radius], [point.x + radius, point.y + radius]]
  const features = map.queryRenderedFeatures(box, { layers: [reviewLayer, selectedLayer] })
  const hits = new Map<string, { hit: RouteHit; distance: number }>()
  for (const { layer, geometry, properties } of features) {
    const lines = geometry.type === 'MultiLineString' ? geometry.coordinates : geometry.type === 'LineString' ? [geometry.coordinates] : []
    const legId = String(properties.legId), choiceId = properties.choiceId || undefined
    const key = legId + '/' + (choiceId ?? '')
    for (const line of lines) {
      if (line.length < 2) continue
      const distance = lineDistance(point, line, map)
      if (distance <= radius && distance < (hits.get(key)?.distance ?? Infinity)) {
        hits.set(key, { distance, hit: { legId, choiceId, active: layer.id === selectedLayer } })
      }
    }
  }
  const sorted = [...hits.values()].sort((a, b) => a.distance - b.distance)
  const near = sorted.filter((item) => item.distance <= sorted[0].distance + 1.5).map(({ hit }) => hit)
  if (!near.some((hit) => !hit.active || hit.choiceId)) return
  // Clicking the selected alternative and clicking the original both restore the same leg.
  const restoring = new Set(near.filter(hit => hit.active && hit.choiceId).map(hit => hit.legId))
  return near.filter(hit => hit.choiceId || !restoring.has(hit.legId))
}
