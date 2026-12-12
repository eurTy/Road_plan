import { useEffect, useRef } from 'react'
import type { Map as RoadMap } from 'maplibre-gl'
import type { RouteAlternative } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

const close = () => {
  if (useAppStore.getState().choicePrompt) useAppStore.setState({ choicePrompt: null })
}

export function PendingChoiceCard({ choice, link, busy, retry }: {
  choice: RouteAlternative; link?: string; busy: boolean; retry: () => void
}) {
  return <div data-testid="route-choice-info">
    <div className="flex items-center gap-2"><b>{choice.source === 'amap' ? '高德骑行' : '路网备选'}</b>
      <span>{(choice.path.distanceM / 1000).toFixed(2)} km</span></div>
    <p className="mt-2 font-medium text-amber-900">{choice.path.warning || '通行条件待核对'}</p>
    <p className="mt-1 text-slate-600">仅供对比，暂不能切换为主线。</p>
    <div className="mt-3 flex items-center gap-4 text-sky-800">
      <button type="button" disabled={busy} onClick={retry} className="font-semibold disabled:opacity-50">
        {busy ? '核对中…' : '重新核对'}
      </button>
      {link && <a href={link} target="_blank" rel="noopener noreferrer">在高德打开 ↗</a>}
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
      zoom.unsubscribe()
      drag.unsubscribe()
      document.removeEventListener('keydown', key, true)
      document.removeEventListener('pointerdown', outside, true)
    }
  }, [map, prompt])
  useEffect(() => close, [map, show, legs])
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
  return <div ref={ref} role="dialog" aria-label="路线方案" data-testid="route-choice-prompt"
    className="absolute z-30 w-64 max-w-[95%] overflow-auto rounded-lg bg-white p-3 text-xs text-slate-800 shadow-lg ring-1 ring-black/15"
    style={{ left: Math.max(8, Math.min(x + 12, clientWidth - 268)), top: Math.max(8, Math.min(y + 12, clientHeight - 210)), maxHeight: 198 }}
    onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
    <button type="button" className="float-right px-1 text-sm" aria-label="关闭路线方案" onClick={close}>×</button>
    {prompt.hits.length === 1 && choice?.reviewOnly
      ? <PendingChoiceCard choice={choice} busy={busy}
          link={sections[choice.section]?.amapUrl || sections.find((s) => s.amapUrl)?.amapUrl}
          retry={() => { close(); void useAppStore.getState().retryLeg(leg.id) }} />
      : <><b>选择重叠路线</b>
        {items.map(({ leg, choice, active }) => <button type="button" key={leg.id + '/' + (choice?.id ?? '')}
          className="mt-1 flex w-full justify-between rounded px-1 py-2 text-left hover:bg-sky-50"
          onClick={() => active ? close() : useAppStore.getState().selectRouteAlternative(leg.id, choice?.id, prompt.at)}>
          <span>{active ? '当前路线' : !choice ? '原路线' : choice.source === 'amap' ? '高德骑行' : '路网备选'}
            {choice?.reviewOnly && <span className="text-amber-800"> · 待核</span>}</span>
          <span>{((choice?.path ?? leg.originalPath ?? leg).distanceM / 1000).toFixed(2)} km</span>
        </button>)}</>}
  </div>
}
