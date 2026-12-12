import { canReconstructCorridor } from '@shared/route-choices'
import type { RouteAlternative } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

const signed = (value: number, digits = 0) => (value > 0 ? '+' : '') + value.toFixed(digits)

export function CorridorChoice({ legId, choice, popup }: { legId: string; choice: RouteAlternative; popup?: boolean }) {
  const leg = useAppStore(s => s.legs?.find(l => l.id === legId))
  const job = useAppStore(s => s.corridorJobs?.[legId])
  const start = useAppStore(s => s.reconstructCorridor)
  const select = useAppStore(s => s.selectRouteAlternative)
  const busy = useAppStore(s => s.isLegRouting(legId))
  if (!canReconstructCorridor(choice)) return null
  const built = leg?.review?.alternatives?.find(a => a.reconstructedFrom === choice.id)
  const color = popup ? 'text-sky-800' : 'text-sky-300'
  if (!built || !leg) return (
    <button type="button" className={`mt-1 rounded px-2 py-1 font-medium disabled:opacity-60 ${color}`}
      data-testid="reconstruct-corridor" disabled={!!job || busy || !!leg?.reviewPending}
      aria-busy={job?.choiceId === choice.id} onClick={() => void start(legId, choice.id)}>
      {job?.choiceId === choice.id ? '正在试算 3D 路网…' : '按此走向试算 3D 路网'}
    </button>
  )
  const selected = leg.selectedAlternativeId === built.id
  const current = selected ? leg.originalPath : leg
  const path = built.path
  const pending = path.risks?.filter(r => r.access === 'unverified') ?? []
  return <div data-testid="corridor-result" className="mt-1 space-y-1 rounded border border-emerald-600/50 px-2 py-1">
    <p className="font-medium">3D 路网 · {(path.distanceM / 1000).toFixed(2)} km · 爬升 {Math.round(path.ascentM)} m</p>
    {current && <p>比{selected ? '原线' : '主线'} {signed((path.distanceM - current.distanceM) / 1000, 2)} km ·
      {current.auditIncomplete ? ' 爬升不可比' : ' 爬升 ' + signed(path.ascentM - current.ascentM) + ' m'}</p>}
    {!!pending.length && <p className={popup ? 'text-amber-900' : 'text-amber-300'}>桥隧待核 {pending.length} 处，
      {pending.every(r => r.requiresExportReview) ? '导出前请核验' : '仅可保存草稿'}</p>}
    <button type="button" className={color} data-testid="switch-corridor" disabled={busy}
      onClick={() => select(legId, selected ? undefined : built.id)}>{selected ? '恢复原路线' : '切换为主线'}</button>
  </div>
}
