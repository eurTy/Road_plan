import type { Map, GeoJSONSource } from 'maplibre-gl'
import type { PreviewRange } from '@shared/route-preview'
import type { RouteLeg, Coord } from '@shared/types'
import { computeDistanceAlongRouteMeters, fastHaversineMeters } from '@shared/geo'
import { transformGeoJSONForDisplay } from '@shared/coords'

/** Only the affected leg's prefix/suffix need drawing. The main sources are never rewritten on drag. */
export function retainedPaths(legs: RouteLeg[], roads: GeoJSON.Feature[], ranges: PreviewRange[]): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = []
  for (const { legIndex, startIndex, endIndex } of ranges) {
    const leg = legs[legIndex]
    if (!leg || startIndex === 0 && endIndex >= leg.coordinates.length - 1) continue
    for (const road of roads) {
      if (road.properties?.legIndex !== legIndex || road.geometry.type !== 'LineString') continue
      const offset = road.properties.startIndex
      const line = road.geometry.coordinates
      for (const coordinates of [line.slice(0, Math.max(0, startIndex + 1 - offset)), line.slice(Math.max(0, endIndex - offset))]) {
        if (coordinates.length > 1) features.push({ type: 'Feature', properties: { risk: false, color: road.properties.color },
          geometry: { type: 'LineString', coordinates } })
      }
    }
    if (!leg.risks?.length) continue
    const distance = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])
    let first = 0, last = 0
    for (let i = 1; i <= endIndex; i++) {
      last += distance(leg.coordinates[i - 1], leg.coordinates[i])
      if (i === startIndex) first = last
    }
    for (const risk of leg.risks) {
      const line = risk.coordinates
      if (line.length < 2) continue
      let along = risk.startOffsetM ?? computeDistanceAlongRouteMeters([leg], line[0][0], line[0][1]).distanceM
      let visible: number[][] | undefined
      for (let i = 1; i < line.length; i++) {
        const previous = along
        along += distance(line[i - 1], line[i])
        if (previous < last - 0.1 && along > first + 0.1) { visible = undefined; continue }
        if (!visible) {
          visible = [line[i - 1].slice(0, 2)]
          features.push({ type: 'Feature', properties: { risk: true, kind: risk.kind, access: risk.access ?? null },
            geometry: { type: 'LineString', coordinates: visible } })
        }
        visible.push(line[i].slice(0, 2))
      }
    }
  }
  return { type: 'FeatureCollection', features }
}

export class PreviewContext {
  private ranges: PreviewRange[] = []
  roads: GeoJSON.Feature[] = []

  update(map: Map, ranges: PreviewRange[], legs: RouteLeg[], crs: 'WGS84' | 'GCJ02') {
    const retained = map.getSource('planner-preview-retained') as GeoJSONSource | undefined
    if (ranges.length === this.ranges.length && ranges.every(({ legIndex, startIndex, endIndex }, i) =>
      legIndex === this.ranges[i].legIndex && startIndex === this.ranges[i].startIndex && endIndex === this.ranges[i].endIndex)) return
    const mark = (id: number, bending: boolean) => {
      for (const source of ['planner-route', 'planner-risks']) {
        if (map.getSource(source)) map.setFeatureState({ source, id }, { bending })
      }
    }
    for (const { legIndex } of this.ranges) if (!ranges.some(r => r.legIndex === legIndex)) mark(legIndex, false)
    for (const { legIndex } of ranges) if (!this.ranges.some(r => r.legIndex === legIndex)) mark(legIndex, true)
    this.ranges = ranges
    retained?.setData(transformGeoJSONForDisplay(retainedPaths(legs, this.roads, ranges), crs))
  }
}
