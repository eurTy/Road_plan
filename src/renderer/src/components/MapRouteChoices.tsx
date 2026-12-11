import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Marker, type GeoJSONSource, type Map as RoadMap, type Point, type PointLike } from 'maplibre-gl'
import { transformGeoJSONForDisplay, transformLineCoordsForDisplay } from '@shared/coords'
import { CYCLING_ROUTE_PALETTE } from '@shared/opacity'
import { isCyclingMode } from '@shared/route-choices'
import { FERRY_LABELS, ferryStatus } from '@shared/route-ferry'
import type { Coord, RouteAlternative, RouteLeg } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { badgeDiameter, hitWidth, placeRouteBadges, type BadgeBranch, type BadgeSlot } from './route-badge-layout'

const reviewLayer = 'planner-route-review-line'
const selectedLayer = 'planner-route-line'
type Pixel = { x: number; y: number }

function lineDistance(point: Pixel, line: number[][], map: RoadMap): number {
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

/** Only pick the pale line when it is visible at the pointer. On identical road
 * segments the dark route is painted on top and retains its editing behaviour. */
export function routeChoiceAt(map: RoadMap, point: Point): { legId: string; choiceId?: string } | undefined {
  if (!map.getLayer(reviewLayer) || !map.getLayer(selectedLayer)) return
  const radius = 7
  const box: [PointLike, PointLike] = [[point.x - radius, point.y - radius], [point.x + radius, point.y + radius]]
  const hits = map.queryRenderedFeatures(box, { layers: [reviewLayer, selectedLayer] })
  if (!hits.some((hit) => hit.layer.id === reviewLayer)) return
  let distance = Infinity, choice: { legId: string; choiceId?: string } | undefined
  let activeDistance = Infinity
  for (const feature of hits) {
    const geometry = feature.geometry
    const lines = geometry.type === 'MultiLineString' ? geometry.coordinates : geometry.type === 'LineString' ? [geometry.coordinates] : []
    for (const line of lines) {
      if (line.length < 2) continue
      const d = lineDistance(point, line, map)
      if (feature.layer.id === selectedLayer) activeDistance = Math.min(activeDistance, d)
      else if (d <= radius) {
        const id = feature.properties.choiceId || undefined
        // Several pale alternatives can retrace the original outside a fork.
        // Clicking that visible shared road should restore the unnumbered original.
        if (d < distance - 0.5 || (Math.abs(d - distance) <= 0.5 && !id && choice?.choiceId)) {
          distance = d
          choice = { legId: String(feature.properties.legId), choiceId: id }
        }
      }
    }
  }
  return distance + 0.75 < activeDistance ? choice : undefined
}

type Palette = typeof CYCLING_ROUTE_PALETTE[keyof typeof CYCLING_ROUTE_PALETTE]
type Crs = 'WGS84' | 'GCJ02'
interface Badge extends BadgeBranch {
  choice: RouteAlternative
  leg: RouteLeg
  palette: Palette
}

const nodeKey = (c: Coord) => c[0].toFixed(6) + ',' + c[1].toFixed(6)
function edgeKeys(coords: Coord[]): string[] {
  const nodes = coords.map(nodeKey)
  return nodes.slice(1).map((b, i) => {
    const a = nodes[i]
    return a < b ? a + '/' + b : b + '/' + a
  })
}

type DetailAction = 'preview' | 'pin' | 'leave' | 'dismiss'

function ChoiceBadge({ map, badge, slot, opened, setDetail }: {
  map: RoadMap
  badge: Badge
  slot: BadgeSlot
  opened: boolean
  setDetail: (action: DetailAction) => void
}) {
  const { choice, leg, number, palette } = badge
  const { position, offset } = slot
  const [element] = useState(() => document.createElement('div'))
  const marker = useRef<Marker | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const selected = leg.selectedAlternativeId === choice.id
  const cancelTimer = () => { clearTimeout(timer.current) }
  useEffect(() => {
    const newMarker = new Marker({ element, anchor: 'center', subpixelPositioning: true, offset })
      .setLngLat(position).addTo(map)
    marker.current = newMarker
    return () => { cancelTimer(); newMarker.remove(); marker.current = null }
  }, [element, map])
  useEffect(() => { marker.current?.setLngLat(position).setOffset(offset) }, [position, offset])
  useEffect(() => { element.style.zIndex = opened ? '5' : '1' }, [element, opened])
  const refM = leg.originalPath?.distanceM ?? leg.distanceM
  const difference = leg.isDirectFallback || leg.originalPath?.parts?.some((part) => part.source === 'direct')
    ? 0 : Math.round(choice.path.distanceM - refM)
  const distanceChange = Math.abs(difference) < 100 ? Math.abs(difference) + ' m' : (Math.abs(difference) / 1000).toFixed(2) + ' km'
  const water = ferryStatus(choice.path)
  const details = [choice.reviewOnly && (choice.path.warning || '通行待核'), water && FERRY_LABELS[water],
    choice.roadRef && '沿 ' + choice.roadRef, choice.bypass && '绕开待核桥隧',
    Math.abs(difference) >= 10 && '比原路线' + (difference > 0 ? '多 ' : '少 ') + distanceChange].filter(Boolean).join(' · ')
  const diameter = badgeDiameter(number)
  const radius = diameter / 2
  const away = Math.abs(offset[0]) > Math.abs(offset[1])
    ? (offset[0] > 0 ? 'left-full top-1/2 ml-1 -translate-y-1/2' : 'right-full top-1/2 mr-1 -translate-y-1/2')
    : (offset[1] > 0 ? 'top-full left-1/2 mt-1 -translate-x-1/2' : 'bottom-full left-1/2 mb-1 -translate-x-1/2')
  return createPortal(
    <div className="relative" onPointerDown={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}
      onPointerLeave={() => { cancelTimer(); setDetail('leave') }}
      onKeyDown={(e) => { if (e.key === 'Escape') { cancelTimer(); setDetail('dismiss'); buttonRef.current?.focus(); e.stopPropagation() } }}>
      <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-1/2 h-px origin-left"
        style={{ width: Math.max(0, Math.hypot(...offset) - radius - 6), background: palette.outline,
          transform: 'rotate(' + Math.atan2(-offset[1], -offset[0]) + 'rad) translateX(' + (radius + 1) + 'px)' }} />
      <button type="button" ref={buttonRef} data-testid="route-choice-badge" data-choice-id={choice.id} data-leg-id={leg.id}
        data-choice-source={choice.source}
        data-review-only={choice.reviewOnly || undefined}
        aria-label={(choice.reviewOnly ? '待核路线 ' : '路线方案 ') + number} aria-pressed={selected} aria-expanded={opened}
        onPointerEnter={(e) => {
          if (e.pointerType === 'touch') return
          cancelTimer()
          timer.current = setTimeout(() => setDetail('preview'), 650)
        }}
        onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) setDetail('preview') }}
        onBlur={(e) => { if (!element.contains(e.relatedTarget as Node | null)) { cancelTimer(); setDetail('leave') } }}
        onClick={() => {
          cancelTimer()
          if (!choice.reviewOnly) useAppStore.getState().selectRouteAlternative(leg.id, choice.id)
          setDetail('pin')
        }}
        className="relative grid cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 focus-visible:outline-2"
        style={{ width: hitWidth(number), height: 24, color: palette.ink }}>
        <span data-route-choice-symbol="" aria-hidden="true" className="pointer-events-none grid place-items-center rounded-full border border-white text-[10px] font-semibold leading-none tabular-nums"
          style={{ width: diameter, height: 16, background: selected ? palette.active : palette.pale,
            boxShadow: '0 0 0 1px ' + palette.outline }}>{number}</span>
      </button>
      {opened && <div data-testid="route-choice-info" role="status"
        className={'pointer-events-none absolute z-10 w-max max-w-52 rounded-md bg-white px-2 py-1 text-left text-xs text-slate-800 shadow-md ring-1 ring-slate-900/15 ' + away}>
        <div className="flex items-baseline gap-2"><b>{choice.source === 'amap' ? '高德骑行' : '路网备选'}</b>
          <span className="tabular-nums">{(choice.path.distanceM / 1000).toFixed(2)} km</span></div>
        {details && <div className="mt-0.5 text-[11px] text-slate-600">{details}</div>}
      </div>}
    </div>, element)
}

export function MapRouteChoices({ map, legs, crs, enabled, interactive, styleEpoch }: {
  map: RoadMap | null; legs: RouteLeg[]; crs: Crs; enabled: boolean; interactive: boolean; styleEpoch: number
}) {
  const [open, setOpen] = useState<{ key: string; pinned: boolean } | null>(null)
  const [slots, setSlots] = useState<Map<string, BadgeSlot>>(() => new Map())
  useEffect(() => {
    if (!enabled || !interactive) { setOpen(null); setSlots(new Map()) }
  }, [enabled, interactive])
  const { data, badges } = useMemo(() => {
    const features: GeoJSON.Feature[] = [], badges: Badge[] = []
    if (enabled) for (const leg of legs) {
      const choices = leg.review?.alternatives
      if (leg.isPending || !choices?.length || !isCyclingMode(leg.mode)) continue
      const palette = CYCLING_ROUTE_PALETTE[leg.mode]
      const addLine = (choiceId: string, coordinates: Coord[], distanceM: number) => features.push({
        type: 'Feature', properties: { legId: leg.id, choiceId, color: palette.pale, outline: palette.outline, distanceM },
        geometry: { type: 'LineString', coordinates: coordinates.map(([x, y]) => [x, y]) }
      })
      const original = leg.originalPath ?? leg
      if (leg.originalPath && !leg.originalPath.parts?.some((part) => part.source === 'direct')) {
        addLine('', original.coordinates, original.distanceM)
      }
      const originalEdges = new Set(edgeKeys(original.coordinates))
      const edges = choices.map((choice) => edgeKeys(choice.path.coordinates))
      const frequency = new Map<string, number>()
      for (const keys of edges) for (const edge of new Set(keys)) frequency.set(edge, (frequency.get(edge) ?? 0) + 1)
      for (const [index, choice] of choices.entries()) {
        if (choice.id !== leg.selectedAlternativeId) addLine(choice.id, choice.path.coordinates, choice.path.distanceM)
        const [x, y] = transformLineCoordsForDisplay([choice.anchor], crs)[0]
        const branch = edges[index].flatMap((key, i) => originalEdges.has(key) ? [] : [{ key, i }])
        const unique = branch.filter(({ key }) => frequency.get(key) === 1)
        const candidates = unique.length ? unique : branch
        const display = transformLineCoordsForDisplay(choice.path.coordinates, crs)
        badges.push({ key: leg.id + '/' + choice.id, leg, choice, number: badges.length + 1, palette, position: [x, y],
          segments: candidates.map(({ i }) => [[display[i][0], display[i][1]], [display[i + 1][0], display[i + 1][1]]]) })
      }
    }
    return { data: transformGeoJSONForDisplay({ type: 'FeatureCollection', features }, crs), badges }
  }, [legs, enabled, crs])
  useEffect(() => {
    const source = map?.getSource('planner-route-review') as GeoJSONSource | undefined
    source?.setData(data)
  }, [data, map, styleEpoch])
  useEffect(() => {
    if (!map || !badges.length || !interactive) return
    let frame = 0, dirty = true
    const schedule = () => {
      if (frame || !dirty || map.isMoving()) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (map.isMoving() || !map.getLayer(reviewLayer) || !map.isSourceLoaded('planner-route-review') ||
            !map.isSourceLoaded('planner-route')) return
        dirty = false
        setSlots(placeRouteBadges(map, badges))
      })
    }
    const close = () => setOpen(null)
    const handleRouteClick = (event: { point: Point }) => {
      const hit = routeChoiceAt(map, event.point)
      const preview = hit && badges.find(({ leg, choice }) =>
        leg.id === hit.legId && choice.id === hit.choiceId && choice.reviewOnly)
      if (preview) setOpen({ key: preview.key, pinned: true })
      else close()
    }
    const moving = () => { dirty = true; close(); setSlots(new Map()) }
    const changed = () => { dirty = true; schedule() }
    const subscriptions = [map.on('click', handleRouteClick), map.on('movestart', moving), map.on('moveend', changed),
      map.on('resize', changed), map.on('idle', schedule), map.on('sourcedata', (event) => {
        if (['planner-route-review', 'planner-route', 'planner-risks'].includes(event.sourceId)) changed()
      })]
    schedule()
    return () => { cancelAnimationFrame(frame); subscriptions.forEach((s) => s.unsubscribe()) }
  }, [badges, map, interactive, styleEpoch])
  if (!map || !interactive) return null
  return <>{badges.map((badge) => {
    const key = badge.key, slot = slots.get(key)
    if (!slot) return null
    return <ChoiceBadge key={key} map={map} badge={badge} slot={slot} opened={open?.key === key}
      setDetail={(action) => setOpen((current) => {
        if (action === 'pin') return { key, pinned: true }
        if (action === 'preview') return current?.key === key ? current : { key, pinned: false }
        if (current?.key !== key || (action === 'leave' && current.pinned)) return current
        return null
      })} />
  })}</>
}
