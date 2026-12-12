import { useEffect, useRef } from 'react'
import { X } from 'lucide-react'
import type { Map as RoadMap } from 'maplibre-gl'
import type { RouteAlternative, RouteGeometry, RouteLeg } from '@shared/types'
import { crossingRequiresExportReview, routeAccessHold } from '@shared/geo'
import { ferryStatus, FERRY_LABELS } from '@shared/route-ferry'
import { useAppStore } from '../store/useAppStore'
import { CorridorChoice, ReviewDot } from './CorridorChoice'
import { movablePanel } from './movable-panel'

const close = () => {
  if (useAppStore.getState().choicePrompt) useAppStore.setState({ choicePrompt: null })
}

export function PendingChoiceCard({ choice, link, busy, retry, legId }: {
  choice: RouteAlternative; link?: string; busy: boolean; retry: () => void; legId?: string
}) {
  const trip = choice.providerTrip
  const href = trip?.amapUrl ?? link
  return <div data-testid="route-choice-info">
    <div data-move-handle="" className="flex min-h-6 flex-wrap items-center gap-x-2 tabular-nums"><b className="font-semibold">待核 · {choice.source === 'amap' ? '高德骑行' : '路网备选'}</b>
      <span>{trip && '原报 '}{((trip?.reportedDistanceM ?? choice.path.distanceM) / 1000).toFixed(2)} km</span></div>
    {trip && <p className="text-ink/75 tabular-nums">{trip.connectedDistanceM == null
      ? '接驳后里程尚未确定' : '接驳后 ' + (trip.connectedDistanceM / 1000).toFixed(2) + ' km'}</p>}
    <p className="mt-1 flex items-baseline gap-1.5 leading-5"><ReviewDot choice={choice} />{choice.path.warning || '通行条件待核对'}</p>
    <p className="text-[11px] text-muted">仅供对比，暂不可切换</p>
    {legId && <CorridorChoice legId={legId} choice={choice} popup />}
    <div className="mt-1 flex items-center gap-4 text-ink/85">
      <button type="button" disabled={busy} onClick={retry} className="min-h-6 hover:text-ink disabled:opacity-50">
        {busy ? '核对中…' : '重新核对'}
      </button>
      {href && <a href={href} className="hover:text-ink" target="_blank" rel="noopener noreferrer">在高德打开{trip ? '整段' : ''} ↗</a>}
    </div>
  </div>
}

function ChoicePreview({ leg, choice, busy, select }: {
  leg: RouteLeg; choice?: RouteAlternative; busy: boolean; select: () => void
}) {
  const path = choice?.path ?? leg.originalPath
  if (!path) return null
  const elevation = (p: RouteGeometry) => !p.auditIncomplete && p.coordinates.length > 1 &&
    p.coordinates.every(coord => Number.isFinite(coord[2]))
  const climb = Math.round(path.ascentM - leg.ascentM)
  const water = ferryStatus(path)
  const crossings = new Set(path.risks?.filter(crossingRequiresExportReview).map(r => r.kind))
  const review = crossings.size && !path.routingIssue && !routeAccessHold(path)
    ? (crossings.size > 1 ? '桥隧' : crossings.has('tunnel') ? '隧道' : '桥梁') + '待核' : ''
  const hint = [water && FERRY_LABELS[water], review || path.warning,
    !review && choice?.roadRef && '沿 ' + choice.roadRef, !review && choice?.bypass && '绕开待核桥隧']
    .filter(Boolean).join(' · ')
  return <>
    <b data-move-handle="" className="block font-semibold leading-[22px]">
      {!choice ? '原路线' : choice.source === 'amap' ? '高德骑行' : '路网备选'}
    </b>
    <p className="clear-right text-muted tabular-nums">
      {(path.distanceM / 1000).toFixed(2)} km
      {elevation(path) && <> · 爬升 {Math.round(path.ascentM)} m
        {elevation(leg) && climb !== 0 && <span className="whitespace-nowrap"> ({climb > 0 ? '+' : ''}{climb} m)</span>}</>}
    </p>
    <div className="mt-1 flow-root">
      <button type="button" className="ui-key float-right ml-1 h-6 rounded-md bg-panel px-2 font-medium hover:bg-hover disabled:opacity-50"
        disabled={busy} onClick={select}>切换路线</button>
      {hint && <p className="text-muted leading-6">{hint}</p>}
    </div>
  </>
}

export function RouteChoicePrompt({ map }: { map: RoadMap | null }) {
  const prompt = useAppStore((s) => s.choicePrompt)
  const legs = useAppStore((s) => s.legs)
  const ref = useRef<HTMLDivElement>(null)
  const busy = useAppStore((s) => !!prompt && s.isLegRouting(prompt.hits[0].legId))
  const show = useAppStore((s) => s.showRouteAlternatives)
  useEffect(() => {
    if (!prompt || !map) return
    const release = movablePanel(ref.current)
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    const outside = (e: PointerEvent) => {
      // MapCanvas handles its own clicks so dismissal doesn't add a waypoint.
      if (e.target !== map.getCanvas() && !ref.current?.contains(e.target as Node)) close()
    }
    const zoom = map.on('zoomstart', close)
    const drag = map.on('dragstart', close)
    document.addEventListener('keydown', key, true)
    document.addEventListener('pointerdown', outside, true)
    return () => {
      release?.()
      zoom.unsubscribe()
      drag.unsubscribe()
      document.removeEventListener('keydown', key, true)
      document.removeEventListener('pointerdown', outside, true)
    }
  }, [map, prompt])
  useEffect(() => close, [map, show])
  const previous = useRef(legs)
  useEffect(() => {
    const prior = previous.current
    previous.current = legs
    if (prior === legs || !prompt) return
    // Appending a 3D choice keeps the original provider object and its card alive.
    const { legId, choiceId } = prompt.hits[0]
    const offered = prior.find(l => l.id === legId)?.review?.alternatives?.find(c => c.id === choiceId)
    if (!offered || !legs.find(l => l.id === legId)?.review?.alternatives?.includes(offered)) close()
  }, [legs, prompt])
  if (!map || !prompt) return null
  const items = prompt.hits.flatMap(({ legId, choiceId, active }) => {
    const leg = legs.find((l) => l.id === legId)
    const choice = leg?.review?.alternatives?.find((c) => c.id === choiceId)
    if (!leg || leg.isPending || (choiceId && !choice)) return []
    return [{ leg, choice, active }]
  })
  if (!items.length) return null
  const { leg, choice } = items[0]
  const sections = leg.review ? [leg.review, ...leg.review.otherSections ?? []] : []
  const { clientWidth, clientHeight } = map.getCanvas()
  const { x, y } = prompt.at ?? { x: 0, y: clientHeight / 3 }
  const maxHeight = Math.min(280, clientHeight - 16)
  const preview = items.length === 1 && !items[0].active && !choice?.reviewOnly
  const width = preview ? 196 : 244
  return <div ref={ref} role="dialog" aria-label="路线方案" data-testid="route-choice-prompt"
    className="ui-glass route-prompt absolute z-30 max-w-[95%] overflow-auto px-2.5 py-1.5 leading-[18px]"
    style={{ width, left: `clamp(var(--map-left), ${x + 12}px, ${clientWidth - width - 12}px)`,
      top: Math.max(8, y + 10), maxHeight }}
    onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
    <button type="button" className="ui-icon-btn float-right -mr-1 size-[22px]" aria-label="关闭路线方案" onClick={close}><X aria-hidden="true" className="size-3.5" /></button>
    {preview
      ? <ChoicePreview leg={leg} choice={choice} busy={busy}
          select={() => useAppStore.getState().selectRouteAlternative(leg.id, choice?.id, prompt.at)} />
      : items.length === 1 && choice?.reviewOnly
      ? <PendingChoiceCard choice={choice} legId={leg.id} busy={busy}
          link={sections[choice.section]?.amapUrl}
          retry={() => { close(); void useAppStore.getState().retryLeg(leg.id) }} />
      : <><b data-move-handle="" className="block font-semibold leading-6">选择重叠路线</b>
        {items.map(({ leg, choice, active }) => <button type="button" key={leg.id + '/' + (choice?.id ?? '')}
          className="mt-1 flex w-full justify-between rounded-md px-1.5 py-2 text-left hover:bg-hover"
          onClick={() => active ? close() : useAppStore.getState().selectRouteAlternative(leg.id, choice?.id, prompt.at)}>
          <span>{active ? '当前路线' : !choice ? '原路线' : choice.source === 'amap' ? '高德骑行' : '路网备选'}
            {choice?.reviewOnly && <span className="ml-1.5 inline-flex items-center gap-1 text-ink/80"><ReviewDot choice={choice} />待核</span>}</span>
          <span>{choice?.providerTrip && (choice.reviewOnly ? '原报 ' : '接驳后 ')}{((choice?.path ?? leg.originalPath ?? leg).distanceM / 1000).toFixed(2)} km</span>
        </button>)}</>}
  </div>
}
