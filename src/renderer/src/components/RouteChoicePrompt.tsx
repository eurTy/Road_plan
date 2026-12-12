import { useEffect, useRef } from 'react'
import { X } from 'lucide-react'
import type { Map as RoadMap } from 'maplibre-gl'
import type { RouteAlternative } from '@shared/types'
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
    <div data-move-handle="" className="flex min-h-6 items-center gap-2 tabular-nums"><b className="font-semibold">{choice.source === 'amap' ? '高德骑行' : '路网备选'}</b>
      <span>{trip && '原报 '}{((trip?.reportedDistanceM ?? choice.path.distanceM) / 1000).toFixed(2)} km</span></div>
    {trip && <p className="text-ink/75 tabular-nums">{trip.connectedDistanceM == null
      ? '接驳后里程尚未确定' : '接驳后 ' + (trip.connectedDistanceM / 1000).toFixed(2) + ' km'}</p>}
    <p className="mt-2 flex items-baseline gap-1.5 leading-5"><ReviewDot choice={choice} />{choice.path.warning || '通行条件待核对'}</p>
    <p className="mb-1 text-[11px] text-ink/70">仅供对比，暂不能切换为主线。</p>
    {legId && <CorridorChoice legId={legId} choice={choice} popup />}
    <div className="mt-2 flex items-center gap-4 text-ink/85">
      <button type="button" disabled={busy} onClick={retry} className="min-h-6 hover:text-ink disabled:opacity-50">
        {busy ? '核对中…' : '重新核对'}
      </button>
      {href && <a href={href} className="hover:text-ink" target="_blank" rel="noopener noreferrer">在高德打开{trip ? '整段' : ''} ↗</a>}
    </div>
  </div>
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
  return <div ref={ref} role="dialog" aria-label="路线方案" data-testid="route-choice-prompt"
    className="ui-glass absolute z-30 w-64 max-w-[95%] overflow-auto px-3 py-2.5 text-xs"
    style={{ left: Math.max(8, Math.min(x + 12, clientWidth - 268)), top: Math.max(8, Math.min(y + 12, clientHeight - maxHeight - 8)), maxHeight }}
    onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
    <button type="button" className="ui-icon-btn float-right -mr-1 size-6" aria-label="关闭路线方案" onClick={close}><X aria-hidden="true" className="size-3.5" /></button>
    {prompt.hits.length === 1 && choice?.reviewOnly
      ? <PendingChoiceCard choice={choice} legId={leg.id} busy={busy}
          link={sections[choice.section]?.amapUrl}
          retry={() => { close(); void useAppStore.getState().retryLeg(leg.id) }} />
      : <><b data-move-handle="" className="block font-semibold leading-6">选择重叠路线</b>
        {items.map(({ leg, choice, active }) => <button type="button" key={leg.id + '/' + (choice?.id ?? '')}
          className="mt-1 flex w-full justify-between rounded-md px-1.5 py-2 text-left hover:bg-white/10"
          onClick={() => active ? close() : useAppStore.getState().selectRouteAlternative(leg.id, choice?.id, prompt.at)}>
          <span>{active ? '当前路线' : !choice ? '原路线' : choice.source === 'amap' ? '高德骑行' : '路网备选'}
            {choice?.reviewOnly && <span className="ml-1.5 inline-flex items-center gap-1 text-ink/80"><ReviewDot choice={choice} />待核</span>}</span>
          <span>{choice?.providerTrip && (choice.reviewOnly ? '原报 ' : '接驳后 ')}{((choice?.path ?? leg.originalPath ?? leg).distanceM / 1000).toFixed(2)} km</span>
        </button>)}</>}
  </div>
}
