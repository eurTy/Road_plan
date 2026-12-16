import type { GeoJSONSource, Map as RoadMap } from 'maplibre-gl'
import { transformGeoJSONForDisplay } from '@shared/coords'
import { createCirclePolygonFeature } from '@shared/geo'
import { passesToOpacity, SEGMENT_COLORS } from '@shared/opacity'
import type { ParsedTrack, ProjectStatePayload, RoadCandidate } from '@shared/types'
import { sourceNeedsUpdate } from './map-source-data'

interface Layers {
  project: ProjectStatePayload | null
  importedRawTracks: ParsedTrack[]
  roadCandidates: RoadCandidate[]
  selectedSegmentId?: string | null
  showOfficialFootprints: boolean
  showDraftLayer: boolean
  showRawTracks: boolean
  showPrivacyZones: boolean
}

export function syncFootprintLayers(map: RoadMap, crs: 'WGS84' | 'GCJ02', epoch: number, state: Layers) {
  const update = (id: string, inputs: unknown[], build: () => GeoJSON.Feature[]) => {
    const src = map.getSource(id) as GeoJSONSource | undefined
    if (!src || !sourceNeedsUpdate(src, [epoch, crs, ...inputs])) return
    src.setData(transformGeoJSONForDisplay({ type: 'FeatureCollection', features: build() }, crs))
  }
  const segments = state.project?.segments
  const accepted = state.showOfficialFootprints ? segments : undefined
  const drafts = state.showDraftLayer ? segments : undefined
  const tracks = state.showRawTracks ? state.importedRawTracks : undefined
  const zones = state.showPrivacyZones ? state.project?.privacyZones : undefined
  const lines = (items: typeof segments, status: 'accepted' | 'hold' | 'draft'): GeoJSON.Feature[] =>
    (items ?? []).filter(s => s.status === status && s.coordinates.length >= 2).map(s => ({
      type: 'Feature',
      properties: {
        segmentId: s.segmentId,
        ...(status === 'draft' && { selected: s.segmentId === state.selectedSegmentId }),
        ...(status === 'accepted' && { kind: s.kind, passes: s.passes,
          color: SEGMENT_COLORS[s.kind], opacity: passesToOpacity(s.passes) })
      },
      geometry: { type: 'LineString', coordinates: s.coordinates.map(([x, y]) => [x, y]) }
    }))
  update('official-footprints', [accepted], () => lines(accepted, 'accepted'))
  update('hold-segments', [drafts], () => lines(drafts, 'hold'))
  update('draft-segments', [drafts, drafts && state.selectedSegmentId], () => lines(drafts, 'draft'))
  update('raw-tracks', [tracks], () => (tracks ?? []).flatMap(tr =>
    tr.subTracks.filter(sub => sub.length >= 2).map((sub): GeoJSON.Feature => ({
      type: 'Feature', properties: { fileName: tr.fileName },
      geometry: { type: 'LineString', coordinates: sub.map(p => [p.lon, p.lat]) }
    }))))
  update('raw-pauses', [tracks], () => (tracks ?? []).flatMap(tr =>
    tr.anomalies.map((a): GeoJSON.Feature => ({
      type: 'Feature', properties: { message: a.message },
      geometry: { type: 'Point', coordinates: a.startCoord }
    }))))
  update('privacy-zones', [zones], () => {
    const features: GeoJSON.Feature[] = []
    for (const zone of zones ?? []) {
      if (!zone.enabled) continue
      if (zone.shapeType === 'circle' && zone.coordinates.length) {
        features.push(createCirclePolygonFeature(zone.coordinates[0], zone.radiusM, 36))
      } else if (zone.shapeType === 'polygon' && zone.coordinates.length >= 3) {
        const ring = [...zone.coordinates]
        const last = ring[ring.length - 1]
        if (ring[0][0] !== last[0] || ring[0][1] !== last[1]) ring.push(ring[0])
        features.push({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } })
      }
    }
    return features
  })
  update('road-candidates', [state.roadCandidates], () => state.roadCandidates.map(c => ({
    type: 'Feature', properties: { osmId: c.osmId, name: c.name,
      color: c.role === 'cycleway' || c.role === 'frontage' ? '#22c55e' : '#ef4444' },
    geometry: { type: 'LineString', coordinates: c.coordinates }
  })))
}
