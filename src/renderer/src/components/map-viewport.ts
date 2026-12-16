import type { Map as RoadMap } from 'maplibre-gl'
import { transformLineCoordsForDisplay } from '@shared/coords'

type Point = { lon: number; lat: number }
export const matchDetailsId = (stop: number, leg: number) => 'road-match-' + stop + '-' + leg
export const matchLevel = (m: number) => m >= 1000 ? 'far' : m >= 250 ? 'warning' : 'near'

function viewport(map: RoadMap) {
  const rect = map.getContainer().getBoundingClientRect()
  const side = document.querySelector('#workbench:not([inert])')
  const chart = document.querySelector('.elevation-island[data-open=true]')
  const visible = (el: Element | null) => el && getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length
  const left = visible(side) ? Math.max(0, side!.getBoundingClientRect().right - rect.left) : 0
  const bottom = visible(chart) ? Math.max(0, rect.bottom - chart!.getBoundingClientRect().top) : 0
  return { width: rect.width, height: rect.height, left: Math.min(left, rect.width * .55),
    bottom: Math.min(bottom, rect.height * .4) }
}

export function showRoadMatch(map: RoadMap, crs: 'GCJ02' | 'WGS84', requested: Point, road: Point) {
  const [a, b] = transformLineCoordsForDisplay([[requested.lon, requested.lat], [road.lon, road.lat]], crs)
  const lon = b[0] + 360 * Math.round((a[0] - b[0]) / 360)
  const { left, bottom, width, height } = viewport(map)
  const margin = Math.min(70, (width - left) / 5, (height - bottom) / 5)
  map.fitBounds([[Math.min(a[0], lon), Math.min(a[1], b[1])], [Math.max(a[0], lon), Math.max(a[1], b[1])]],
    { maxZoom: 18, duration: 400, padding: { left: left + margin, right: margin, top: margin, bottom: bottom + margin } })
}

export function inProfileView(map: RoadMap, lon: number, lat: number) {
  const { width, height, left, bottom } = viewport(map)
  const { x, y } = map.project([lon, lat])
  const dx = .15 * (width - left), dy = .15 * (height - bottom)
  return x >= left + dx && x <= width - dx && y >= dy && y <= height - bottom - dy
}
