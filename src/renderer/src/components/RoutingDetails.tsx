import { useEffect, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { AMAP_BICYCLING_PROFILE } from '@shared/route-choices'
import { ferryStatus } from '@shared/route-ferry'
import type { BRouterAttempt, BRouterOnlineCheck, BRouterProbe, BRouterTarget, LocalRoutingStatus, RouteLeg, RouteRiskSegment } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { checkStatus, CHECK_LABELS, hasProviderReview } from './RouteReviewCard'

const resultLabels = {
  route: '已接通', 'no-route': '未找到路线', 'network-error': '网络故障', 'http-error': '请求失败',
  timeout: '超时', 'invalid-response': '响应无效', cooldown: '冷却中', audit: '需本地核验',
  limit: '已达查询上限', upload: 'BRF 上传失败'
}
const policies = {
  covered: '路网完整，跳过在线 BRouter', privacy: '隐私保护，未发送路线坐标',
  offline: '离线状态', 'local-only': '仅使用本地 BRouter', online: '本段缺图，优先尝试在线 BRouter'
}
const time = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
const resultLabel = (item: BRouterAttempt) => {
  const status = item.httpStatus && item.httpStatus >= 400 ? 'HTTP ' + item.httpStatus : ''
  return [status, resultLabels[item.result]].filter(Boolean).join(' · ')
}

const riskNames = { bridge: '桥梁', tunnel: '隧道', steep: '陡坡', contraflow: '逆行', 'road-access': '通行' }

function legNotice(leg: RouteLeg, risks: RouteRiskSegment[]) {
  const blocked = leg.routingIssue?.code
  if (blocked === 'blocked-ferry') return { label: '轮渡受限', danger: true }
  if (blocked === 'blocked-crossing' || risks.some(r => r.access === 'prohibited')) return { label: '禁骑', danger: true }
  if (leg.reviewPending) return { label: '已出线，复核中' }
  if (ferryStatus(leg) === 'unknown') return { label: '轮渡待核' }
  if (leg.diagnostics?.reviewStatus === 'timeout') return { label: '复核超时' }
  if (leg.diagnostics?.reviewStatus === 'unavailable') return { label: '复核未完成' }
  if (risks.some(r => r.access === 'unverified')) return { label: '通行待核' }
  if (risks.length) {
    const sameKind = risks.every(r => r.kind === risks[0].kind)
    return { label: (sameKind ? riskNames[risks[0].kind] : '风险') + ' ' + risks.length }
  }
}

export function LegRouteSource({ leg, index, risks = leg.risks ?? [], children }: {
  leg: RouteLeg; index: number; risks?: RouteRiskSegment[]; children?: ReactNode
}) {
  const [showLog, setShowLog] = useState(false)
  if (leg.isPending) return children
  const sources = new Set(leg.parts?.map(({ source }) => source))
  const local = sources.has('local-brouter'), online = sources.has('online-brouter')
  const amap = !leg.isDirectFallback && sources.has('amap-cycling')
  const go = !leg.isDirectFallback && sources.has('local-go')
  const fallback = amap && leg.parts?.some(p => p.source === 'amap-cycling' && p.profile === AMAP_BICYCLING_PROFILE)
  const d = leg.diagnostics
  if (!online && !local && !amap && !go && !d && !leg.review && !leg.reviewPending) return children
  const coverage = local && d ? [d.bundled && '内置路网', d.cached && '已缓存'].filter(Boolean).join(' + ') : ''
  const reviews = leg.review ? [leg.review, ...leg.review.otherSections ?? []].filter((r) => r.reason !== 'strategy' && r.amapCheck) : []
  const checkLabels = reviews.map((r) => {
    const status = checkStatus(r)
    if (status === 'not-requested') return '未请求'
    return status === 'detour' ? '建议绕行' : CHECK_LABELS[status]
  })
  const checks = [...new Set(checkLabels)]
  const alternatives = leg.review?.alternatives?.filter(a => a.path.coordinates.length >= 2).length ?? 0
  const notice = legNotice(leg, risks)
  const detailId = `leg-diagnostics-${index}`
  return <div data-testid={`leg-routing-details-${index}`} className="text-xs leading-5 text-muted">
    <details data-testid={leg.review && hasProviderReview(leg.review) ? 'route-review' : undefined} className="group/leg">
      <summary className="relative flex min-h-6 cursor-pointer list-none items-center gap-x-1.5 whitespace-nowrap rounded pr-4 text-xs hover:text-ink"
        aria-label="本次算路详情">
        <span className="min-w-0 truncate">
          {online && <span data-testid={`leg-online-brouter-${index}`}>在线 BRouter</span>}
          {local && <span data-testid={`leg-local-brouter-${index}`} title={coverage ? '本地离线 BRouter · ' + coverage : '本地离线 BRouter'}>
            {online && ' + '}本地 BRouter{coverage && !notice && !alternatives && ' · ' + coverage}</span>}
          {go && <span data-testid={`leg-local-go-${index}`}>{(online || local) && ' + '}本地 Go</span>}
          {amap && <span data-testid={fallback ? `leg-amap-fallback-${index}` : undefined}
            title={fallback ? '高德普通自行车算路，采用高德的骑行策略' : undefined}>
            {(local || online || go) && ' + '}{fallback ? '高德兜底' : local || online || go ? '高德' : '高德骑行'}</span>}
          {!online && !local && !amap && !go && '算路详情'}
        </span>
        {alternatives > 0 && <span className="shrink-0">· {alternatives} 条备选</span>}
        {notice && <span className="inline-flex shrink-0 items-center gap-1.5"
          data-testid={leg.reviewPending ? `review-pending-${index}` : undefined}>
          <span aria-hidden="true" className={notice.danger ? 'ui-dot is-danger' : 'ui-dot is-warning'} />
          {notice.label}
        </span>}
        <ChevronDown aria-hidden="true" className="absolute right-0 top-1/2 size-3.5 -translate-y-1/2 group-open/leg:rotate-180" />
      </summary>
      <div className="space-y-1.5 py-1.5">
        {children}
        {(d || leg.parts?.length || reviews.length > 0) && <div>
          <button type="button" aria-expanded={showLog} aria-controls={detailId}
            onClick={() => setShowLog(!showLog)} className="flex min-h-6 items-center gap-1 text-[11px] hover:text-ink">
            <ChevronRight aria-hidden="true" className={`h-3 w-3 ${showLog ? 'rotate-90' : ''}`} />
            算路记录{d?.policy === 'privacy' && ' · 隐私保护'}{d?.reused && ' · 路线复用'}
          </button>
          <div id={detailId} hidden={!showLog} className="mt-1 break-words rounded-md bg-workspace px-2.5 py-2 text-[11px] tabular-nums">
            {leg.selectedAlternativeId && d && <p>已切换备选，以下为原算路记录</p>}
            {coverage && <p>本地离线 BRouter · {coverage}</p>}
            {d && <p>{policies[d.policy]}{d.downloaded && ' · 已补图'}</p>}
            {d?.timings && <p>首线 {d.timings.firstRouteVisibleMs} ms{!leg.reviewPending && ' · 全程 ' + d.timings.finalReviewMs + ' ms'}
              {' · 高德 ' + d.timings.amapRequests + ' 次 · 复用 ' + d.timings.amapReuses + ' 次'}</p>}
            {d?.attempts.map((a) => <p key={a.target}>{a.target === 'public' ? '公网' : '备用'} · {resultLabel(a)}
              {a.retryAt && ' · 冷却至 ' + time(a.retryAt)}</p>)}
            {!!leg.parts?.length && <p>当前路线 · {[...new Set(leg.parts.map((part) => part.profile || part.source))].join(' / ')}</p>}
            {!leg.reviewPending && checks.length > 0 && <p>高德 · {checks.join(' / ')}</p>}
            {reviews.length > 1 && reviews.map((r, i) => <p key={i}>{r.label} · {checkLabels[i]}</p>)}
          </div>
        </div>}
      </div>
    </details>
  </div>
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
    <p className="text-muted">仅发送固定测试点与距离策略，不提交当前路线。<br /><EndpointStatus check={check} /></p>
    {result?.address === address && result && <p role="status" data-testid="brouter-probe-result"
      className="text-ink tabular-nums">
      {result.error && <span aria-hidden="true" className="ui-dot is-warning mr-1.5" />}
      {result.uploadMs !== undefined && 'BRF 上传 ' + result.uploadMs + ' ms · '}
      {result.error ?? 'GET 算路 ' + result.routeMs + ' ms · 成功'}
    </p>}
  </div>
}
