import { Route } from 'lucide-react'
import { canReconstructCorridor } from '@shared/route-choices'
import type { RouteAlternative } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

const signed = (value: number, digits = 0) => (value > 0 ? '+' : '') + value.toFixed(digits)

export function CorridorChoice({ legId, choice }: { legId: string; choice: RouteAlternative }) {
  const leg = useAppStore(s => s.legs?.find(l => l.id === legId))
  const job = useAppStore(s => s.corridorJobs?.[legId])
  const start = useAppStore(s => s.reconstructCorridor)
  const select = useAppStore(s => s.selectRouteAlternative)
  const busy = useAppStore(s => s.isLegRouting(legId))
  if (!canReconstructCorridor(choice)) return null
  const built = leg?.review?.alternatives?.find(a => a.reconstructedFrom === choice.id)
  if (!built || !leg) return (
    <button type="button" className={`inline-flex min-h-6 items-center gap-1.5 rounded text-[11px] hover:text-ink disabled:opacity-60 text-muted`}
      data-testid="reconstruct-corridor" disabled={!!job || busy || !!leg?.reviewPending}
      aria-busy={job?.choiceId === choice.id} onClick={() => void start(legId, choice.id)}>
      <Route aria-hidden="true" className="size-3" />
      {job?.choiceId === choice.id ? '正在试算 3D 路网…' : '按此走向试算 3D 路网'}
    </button>
  )
  const selected = leg.selectedAlternativeId === built.id
  const current = selected ? leg.originalPath : leg
  const path = built.path
  return <div data-testid="corridor-result" className="mt-1.5 space-y-0.5 rounded-md bg-panel px-2 py-1.5 text-[11px] leading-4 tabular-nums">
    <p className="font-medium text-ink">3D 路网 · {(path.distanceM / 1000).toFixed(2)} km · 爬升 {Math.round(path.ascentM)} m</p>
    {current && <p>比{selected ? '原线' : '主线'} {signed((path.distanceM - current.distanceM) / 1000, 2)} km ·
      {current.auditIncomplete ? ' 爬升不可比' : ' 爬升 ' + signed(path.ascentM - current.ascentM) + ' m'}</p>}
    <button type="button" className="min-h-6 text-ink hover:underline disabled:opacity-50" data-testid="switch-corridor" disabled={busy}
      onClick={() => select(legId, selected ? undefined : built.id)}>{selected ? '恢复原路线' : '切换为主线'}</button>
  </div>
}
