import type { Map as RoadMap, PointLike } from 'maplibre-gl'

type XY = [number, number]
export interface BadgeBranch {
  key: string
  number: number
  position: XY
  segments: [XY, XY][]
}
export interface BadgeSlot {
  position: XY
  offset: XY
}

export const badgeDiameter = (number: number) => Math.max(16, 4 + String(number).length * 6)
export const hitWidth = (number: number) => Math.max(24, badgeDiameter(number) + 6)
const roadLayers = ['planner-route-line', 'planner-route-casing', 'planner-route-review-outline', 'planner-risks-line']
const halfHeight = 12
type Box = { left: number; top: number; right: number; bottom: number }

function visibleAnchors(map: RoadMap, branch: BadgeBranch, width: number, height: number) {
  const preferred = map.project(branch.position)
  const anchors = []
  for (const [start, end] of branch.segments) {
    const a = map.project(start), b = map.project(end)
    const dx = b.x - a.x, dy = b.y - a.y
    const length = Math.hypot(dx, dy)
    if (length < 0.1) continue
    let x = (a.x + b.x) / 2, y = (a.y + b.y) / 2
    if (x < 0 || x > width || y < 0 || y > height) {
      // A long bridge can cross the viewport with both graph nodes offscreen.
      const t = Math.max(0, Math.min(1, ((width / 2 - a.x) * dx + (height / 2 - a.y) * dy) / (length * length)))
      x = a.x + t * dx
      y = a.y + t * dy
    }
    if (x < 0 || x > width || y < 0 || y > height) continue
    anchors.push({ x, y, nx: -dy / length, ny: dx / length, rank: Math.hypot(x - preferred.x, y - preferred.y) })
  }
  return anchors.sort((a, b) => a.rank - b.rank)
}

/** Collision tests use MapLibre's rendered road strokes at the current zoom,
 * bearing and pitch. The whole hit target and a strip beside the road stay clear. */
export function placeRouteBadges(map: RoadMap, branches: BadgeBranch[]): Map<string, BadgeSlot> {
  const placed = new Map<string, BadgeSlot>()
  const layers = roadLayers.filter((id) => map.getLayer(id))
  if (!branches.length || !layers.length) return placed
  const container = map.getContainer()
  const rect = container.getBoundingClientRect()
  const width = container.clientWidth, height = container.clientHeight
  const controls = Array.from(container.querySelectorAll('[data-waypoint-index], .maplibregl-ctrl'))
  controls.push(...Array.from(container.parentElement?.querySelectorAll('[data-map-toolbar]') ?? []))
  const occupied: Box[] = controls.map((el) => {
    const r = el.getBoundingClientRect()
    return { left: r.left - rect.left, right: r.right - rect.left, top: r.top - rect.top, bottom: r.bottom - rect.top }
  })
  for (const branch of branches) {
    const halfWidth = hitWidth(branch.number) / 2
    const tested = new Set<string>()
    for (const { x, y, nx, ny } of visibleAnchors(map, branch, width, height)) {
      const cell = Math.floor(x / 8) + '/' + Math.floor(y / 8) + '/' + Math.round(Math.atan2(ny, nx) * 2)
      if (tested.has(cell)) continue
      tested.add(cell)
      const clearance = Math.abs(nx) * halfWidth + Math.abs(ny) * halfHeight + 10
      const side = ny < 0 || (ny === 0 && nx > 0) ? 1 : -1
      for (const displacement of [clearance * side, -clearance * side, (clearance + 8) * side, -(clearance + 8) * side]) {
        const offset: XY = [nx * displacement, ny * displacement]
        const cx = x + offset[0], cy = y + offset[1]
        const box = { left: cx - halfWidth, right: cx + halfWidth, top: cy - halfHeight, bottom: cy + halfHeight }
        if (box.left < 3 || box.top < 3 || box.right > width - 3 || box.bottom > height - 3) continue
        if (occupied.some((r) => box.left < r.right + 3 && box.right > r.left - 3 && box.top < r.bottom + 3 && box.bottom > r.top - 3)) continue
        const padding = 6
        const around: [PointLike, PointLike] = [[box.left - padding, box.top - padding], [box.right + padding, box.bottom + padding]]
        if (map.queryRenderedFeatures(around, { layers }).length) continue
        const leaderMid: XY = [x + offset[0] * 0.40, y + offset[1] * 0.40]
        if (map.queryRenderedFeatures(leaderMid, { layers }).length) continue
        const anchor = map.unproject([x, y])
        placed.set(branch.key, { position: [anchor.lng, anchor.lat], offset })
        occupied.push(box)
        break
      }
      if (placed.has(branch.key)) break
    }
  }
  return placed
}
