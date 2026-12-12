import { Route } from 'lucide-react'
import { canReconstructCorridor } from '@shared/route-choices'
import type { RouteAlternative } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

const signed = (value: number, digits = 0) => (value > 0 ? '+' : '') + value.toFixed(digits)

export function ReviewDot({ choice, className = '' }: { choice: RouteAlternative; className?: string }) {
  const { routingIssue, risks } = choice.path
  const blocked = routingIssue?.code === 'blocked-crossing' || routingIssue?.code === 'blocked-ferry' ||
    risks?.some(r => r.access === 'prohibited')
  return <span aria-hidden="true" className={'ui-dot ' + (blocked ? 'is-danger ' : 'is-warning ') + className} />
}

export function CorridorChoice({ legId, choice, popup }: { legId: string; choice: RouteAlternative; popup?: boolean }) {
  const leg = useAppStore(s => s.legs?.find(l => l.id === legId))
  const job = useAppStore(s => s.corridorJobs?.[legId])
  const start = useAppStore(s => s.reconstructCorridor)
  const select = useAppStore(s => s.selectRouteAlternative)
  const busy = useAppStore(s => s.isLegRouting(legId))
  if (!canReconstructCorridor(choice)) return null
  const built = leg?.review?.alternatives?.find(a => a.reconstructedFrom === choice.id)
  const color = popup ? 'text-ink/80' : 'text-muted'
  if (!built || !leg) return (
    <button type="button" className={`inline-flex min-h-6 items-center gap-1.5 rounded text-[11px] hover:text-ink disabled:opacity-60 ${color}`}
      data-testid="reconstruct-corridor" disabled={!!job || busy || !!leg?.reviewPending}
      aria-busy={job?.choiceId === choice.id} onClick={() => void start(legId, choice.id)}>
      <Route aria-hidden="true" className="size-3" />
      {job?.choiceId === choice.id ? '正在试算 3D 路网…' : '按此走向试算 3D 路网'}
    </button>
  )
  const selected = leg.selectedAlternativeId === built.id
  const current = selected ? leg.originalPath : leg
  const path = built.path
  const pending = path.risks?.filter(r => r.access === 'unverified') ?? []
  return <div data-testid="corridor-result" className="mt-1.5 space-y-0.5 rounded-md bg-white/[0.04] px-2 py-1.5 text-[11px] leading-4 tabular-nums">
    <p className="font-medium text-ink">3D 路网 · {(path.distanceM / 1000).toFixed(2)} km · 爬升 {Math.round(path.ascentM)} m</p>
    {current && <p>比{selected ? '原线' : '主线'} {signed((path.distanceM - current.distanceM) / 1000, 2)} km ·
      {current.auditIncomplete ? ' 爬升不可比' : ' 爬升 ' + signed(path.ascentM - current.ascentM) + ' m'}</p>}
    {!!pending.length && <p><span aria-hidden="true" className="ui-dot is-warning mr-1.5" />桥隧待核 {pending.length} 处，
      {pending.every(r => r.requiresExportReview) ? '导出前请核验' : '仅可保存草稿'}</p>}
    <button type="button" className="min-h-6 text-ink hover:underline disabled:opacity-50" data-testid="switch-corridor" disabled={busy}
      onClick={() => select(legId, selected ? undefined : built.id)}>{selected ? '恢复原路线' : '切换为主线'}</button>
  </div>
}
