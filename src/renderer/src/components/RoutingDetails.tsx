import { useEffect, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { ferryStatus } from '@shared/route-ferry'
import type { BRouterOnlineCheck, BRouterProbe, BRouterTarget, LocalRoutingStatus, RouteLeg, RouteRiskSegment } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { resultLabels, time } from '../store/routing-log'
import { hasProviderReview } from './RouteReviewCard'

export function LegRouteSource({ leg, index, risks = leg.risks ?? [], children }: {
  leg: RouteLeg; index: number; risks?: RouteRiskSegment[]; children?: ReactNode
}) {
  if (leg.isPending) return null
  const options = (leg.review?.alternatives ?? []).filter(a => a.path.coordinates.length >= 2)
  const selected = options.find(c => c.id === leg.selectedAlternativeId)
  const ascent = !leg.isDirectFallback && leg.coordinates.length > 1 && !leg.auditIncomplete &&
    leg.coordinates.every(c => Number.isFinite(c[2])) ? '爬升 ' + Math.round(leg.ascentM) + ' m' : ''
  const summary = [selected?.source === 'amap' ? '高德骑行' : selected?.reconstructedFrom ? '3D 路网' : '',
    ascent, options.length && options.length + ' 条备选', ferryStatus(leg) && '轮渡', risks.length && '风险明细'].filter(Boolean).join(' · ')
  const canExpand = leg.viaCoords?.length || options.length || risks.length || ferryStatus(leg) || leg.review?.amapUrl ||
    leg.review?.otherSections?.some(s => s.amapUrl) || leg.parts?.some(p => p.roadRef)
  if (!canExpand && !summary) return null
  return <div data-testid={`leg-routing-details-${index}`} className="text-xs leading-5 text-muted tabular-nums">
    {canExpand ? <details data-testid={leg.review && hasProviderReview(leg.review) ? 'route-review' : undefined} className="group/leg">
      <summary className="relative flex min-h-6 cursor-pointer list-none items-center rounded pr-4 hover:text-ink" aria-label="本次算路详情">
        <span>{summary || '路线详情'}</span>
        <ChevronDown aria-hidden="true" className="absolute right-0 top-1/2 size-3.5 -translate-y-1/2 group-open/leg:rotate-180" />
      </summary>
      <div className="space-y-1.5 py-1.5">{children}</div>
    </details> : <span>{summary}</span>}
  </div>
}

export function RoutingPreference() {
  const preferLocal = useAppStore(s => s.preferLocal)
  return <label className="flex items-center justify-between gap-2 text-ink">
    <span>本次启动的算路偏好</span>
    <select aria-label="算路优先级" value={preferLocal ? 'local' : 'online'}
      className="rounded-md bg-hover px-2 py-1.5" onChange={e => useAppStore.setState({ preferLocal: e.target.value === 'local' })}>
      <option value="online">在线优先</option>
      <option value="local">本地优先</option>
    </select>
  </label>
}

export function RoutingLogs() {
  const logs = useAppStore(s => s.routingLogs)
  const clear = useAppStore(s => s.clearRoutingLogs)
  return <section data-testid="routing-logs" className="rounded-lg border border-line bg-panel p-3">
    <div className="flex items-center justify-between gap-2">
      <h3 className="font-medium text-ink">算路明细日志 <span className="ml-1 text-muted">{logs.length} / 30</span></h3>
      <button type="button" disabled={!logs.length} className="ui-key rounded-md px-2 py-1 text-ink disabled:opacity-50" onClick={clear}>清空日志</button>
    </div>
    <div className="mt-1 max-h-56 divide-y divide-line overflow-y-auto text-[11px] leading-5 text-muted tabular-nums">
      {!logs.length && <p>本次会话暂无记录</p>}
      {logs.map(entry => <details key={entry.id} data-testid="routing-log-entry" className="group/log py-1">
        <summary className="flex cursor-pointer list-none items-center gap-2">
          <time>{time(entry.at)}</time>
          <span className="min-w-0 flex-1"><span className="block font-medium text-ink">{entry.title}</span>{entry.source}</span>
          <ChevronDown aria-hidden="true" className="size-3.5 group-open/log:rotate-180" />
        </summary>
        <div className="mt-1 break-words rounded-md bg-hover px-2 py-1">
          {entry.details.map((detail, i) => <p key={i}>{detail}</p>)}
          {entry.review && <p>{entry.review}</p>}
        </div>
      </details>)}
    </div>
  </section>
}

function EndpointStatus({ check }: { check?: BRouterOnlineCheck }) {
  if (!check) return <span>暂无请求记录</span>
  return <span>{time(check.checkedAt)} · {resultLabels[check.outcome]} · {check.elapsedMs} ms
    {check.httpStatus && ' · HTTP ' + check.httpStatus}
    {check.retryAt && ' · 冷却至 ' + time(check.retryAt)}</span>
}

export function OnlineProbe({ online, disabled }: { online: NonNullable<LocalRoutingStatus['online']>; disabled: boolean }) {
  const [target, setTarget] = useState<BRouterTarget>('public')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<BRouterProbe>()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (target === 'backup' && !online.backupUrl) setTarget('public')
  }, [target, online.backupUrl])
  const address = target === 'public' ? online.publicUrl : online.backupUrl
  const check = target === 'public' ? online.publicCheck : online.backupCheck
  const seconds = Math.ceil((Math.max(result?.retryAt ?? 0, check?.retryAt ?? 0) - now) / 1000)
  useEffect(() => {
    if (seconds <= 0) return
    const timer = window.setTimeout(() => setNow(Date.now()), 1000)
    return () => window.clearTimeout(timer)
  }, [seconds, now])
  const test = async () => {
    if (!address || busy || seconds > 0) return
    setBusy(true)
    setResult(undefined)
    try {
      setResult(await window.roadplan.testOnlineRouting(target))
      const status = await window.roadplan.getLocalRoutingStatus().catch(() => undefined)
      if (status) useAppStore.getState().setLocalRoutingStatus(status)
    } catch {
      setResult({ target, address, error: '测试未完成，请稍后重试', retryAt: Date.now() + 5000 })
    } finally {
      setNow(Date.now())
      setBusy(false)
    }
  }
  return <div className="space-y-1.5 rounded-lg border border-line bg-panel p-3">
    <div className="flex items-center justify-between gap-2">
      <select aria-label="测试服务" value={target} disabled={busy || disabled}
        className="rounded-md bg-hover px-2 py-1.5 text-ink" onChange={(e) => { setTarget(e.target.value as BRouterTarget); setNow(Date.now()) }}>
        <option value="public">公网 BRouter</option>
        {online.backupUrl && <option value="backup">备用 BRouter</option>}
      </select>
      <button type="button" onClick={() => void test()} disabled={busy || disabled || seconds > 0 || !address}
        className="ui-key rounded-md bg-panel px-2.5 py-1.5 font-medium text-ink hover:bg-hover disabled:opacity-50">
        {busy ? '测试中…' : '测试在线 BRouter'}{!busy && seconds > 0 && ' (' + seconds + 's)'}</button>
    </div>
    <p className="break-all text-ink">{address}</p>
    <p className="text-muted">仅用固定短线检测服务，不提交当前路线。<br /><EndpointStatus check={check} /></p>
    {result?.address === address && result && <p role="status" data-testid="brouter-probe-result"
      className="text-ink tabular-nums">
      {result.error && <span aria-hidden="true" className="ui-dot is-warning mr-1.5" />}
      {result.uploadMs !== undefined && 'BRF 上传 ' + result.uploadMs + ' ms · '}
      {result.error ?? 'GET 算路 ' + result.routeMs + ' ms · 成功'}
    </p>}
  </div>
}
