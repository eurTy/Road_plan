import { useEffect, useState } from 'react'
import type { BRouterAttempt, BRouterOnlineCheck, BRouterProbe, BRouterTarget, LocalRoutingStatus, RouteLeg } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { checkStatus, CHECK_LABELS } from './RouteReviewCard'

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

export function LegRouteSource({ leg, index }: { leg: RouteLeg; index: number }) {
  if (leg.isPending) return null
  const sources = new Set(leg.parts?.map(({ source }) => source))
  const local = sources.has('local-brouter'), online = sources.has('online-brouter')
  const d = leg.diagnostics
  const coverage = local && d ? [d.bundled && '内置路网', d.cached && '已缓存'].filter(Boolean).join(' + ') : ''
  const fallback = d?.attempts.find((a) => a.result !== 'route')
  const reviews = leg.review ? [leg.review, ...leg.review.otherSections ?? []].filter((r) => r.reason !== 'strategy' && r.amapCheck) : []
  const checkLabels = reviews.map((r) => {
    const status = checkStatus(r)
    if (status === 'not-requested') return '未请求'
    return status === 'detour' ? '建议绕行' : CHECK_LABELS[status]
  })
  const checks = [...new Set(checkLabels)]
  if (!online && !local && !sources.has('amap-cycling') && !d) return null
  return <details data-testid={`leg-routing-details-${index}`} className="text-[11px] leading-5 text-neutral-300">
    <summary className="cursor-pointer" aria-label="本次算路详情">
      {online && <span data-testid={`leg-online-brouter-${index}`} className="mr-1 rounded bg-sky-950 px-1.5 py-0.5 text-sky-200">在线 BRouter</span>}
      {local && <span data-testid={`leg-local-brouter-${index}`} className="mr-1 rounded bg-emerald-950 px-1.5 py-0.5 text-emerald-200">
        本地离线 BRouter{coverage && ' · ' + coverage}</span>}
      {sources.has('amap-cycling') && <span className="mr-1 text-sky-300">高德骑行</span>}
      {d?.policy === 'privacy' && <span className="mr-1 text-violet-300">隐私保护</span>}
      {fallback && <span className="mr-1 text-amber-300">{resultLabel(fallback)}{local && ' → 本地'}</span>}
      {d?.reused && <span className="mr-1">路线复用</span>}
      {leg.reviewPending && <span data-testid={`review-pending-${index}`} className="text-sky-300">已出线，复核中</span>}
      {d?.reviewStatus === 'timeout' && <span className="text-amber-300">复核超时 · 可重算</span>}
      {d?.reviewStatus === 'unavailable' && <span className="text-amber-300">复核未完成 · 可重算</span>}
      {!leg.reviewPending && checks.length > 0 && <span className="text-sky-300">高德 · {checks.join(' / ')}</span>}
      {!online && !local && !sources.has('amap-cycling') && '算路详情'}
    </summary>
    <div className="mt-1 border-l border-neutral-600 pl-2">
      {d?.reused && <p>本次复用已算路线，以下为原求解记录</p>}
      {leg.selectedAlternativeId && d && <p>已切换备选，以下为原算路记录</p>}
      {d && <p>{policies[d.policy]}{d.downloaded && ' · 已补图'}</p>}
      {d?.timings && <p>首线 {d.timings.firstRouteVisibleMs} ms{!leg.reviewPending && ' · 全程 ' + d.timings.finalReviewMs + ' ms'}
        {' · 高德 ' + d.timings.amapRequests + ' 次 · 复用 ' + d.timings.amapReuses + ' 次'}</p>}
      {d?.attempts.map((a) => <p key={a.target}>{a.target === 'public' ? '公网' : '备用'} · {resultLabel(a)}
        {a.retryAt && ' · 冷却至 ' + time(a.retryAt)}</p>)}
      {!!leg.parts?.length && <p>当前路线 · {[...new Set(leg.parts.map((part) => part.profile || part.source))].join(' / ')}</p>}
      {reviews.map((r, i) => <p key={i}>{r.label} · {checkLabels[i]}</p>)}
    </div>
  </details>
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
  return <div className="space-y-1.5 rounded border border-neutral-700 bg-neutral-900/70 p-3">
    <div className="flex items-center justify-between gap-2">
      <select aria-label="测试服务" value={target} disabled={busy || disabled}
        className="rounded bg-neutral-800 px-2 py-1.5" onChange={(e) => { setTarget(e.target.value as BRouterTarget); setNow(Date.now()) }}>
        <option value="public">公网 BRouter</option>
        {online.backupUrl && <option value="backup">备用 BRouter</option>}
      </select>
      <button type="button" onClick={() => void test()} disabled={busy || disabled || seconds > 0 || !address}
        className="rounded bg-sky-800 px-2.5 py-1.5 font-medium text-sky-50 disabled:opacity-50">
        {busy ? '测试中…' : '测试在线 BRouter'}{!busy && seconds > 0 && ' (' + seconds + 's)'}</button>
    </div>
    <p className="break-all text-sky-200">{address}</p>
    <p className="text-neutral-400">仅发送固定测试点与距离策略，不提交当前路线。<br /><EndpointStatus check={check} /></p>
    {result?.address === address && result && <p role="status" data-testid="brouter-probe-result"
      className={result.error ? 'text-amber-300' : 'text-emerald-300'}>
      {result.uploadMs !== undefined && 'BRF 上传 ' + result.uploadMs + ' ms · '}
      {result.error ?? 'GET 算路 ' + result.routeMs + ' ms · 成功'}
    </p>}
  </div>
}
