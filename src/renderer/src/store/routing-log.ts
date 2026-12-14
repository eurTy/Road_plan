import { DEFAULT_PASSAGE_PREFERENCES, plannerMode, type BRouterAttempt, type PassagePreferences, type RouteLeg, type StartupRoutingCheck } from '@shared/types'

export interface RoutingLog {
  id: string
  at: number
  title: string
  source: string
  details: string[]
  review?: '后台补齐中' | '后台已取消'
}

const strategies = { 'cycle-main': '大路优先', 'cycle-shortest': '最近距离', 'cycle-low-climb': '最小爬坡',
  ferry: '轮渡', freehand: '手绘', transfer: '非骑行接续' }
export const passageLabels = {
  river: { bridge: '桥梁优先', balanced: '均衡', ferry: '轮渡优先' },
  mountain: { tunnel: '走隧道优先', balanced: '均衡', pass: '翻垭口优先' }
}
export const resultLabels = {
  route: '已接通', 'no-route': '未找到路线', 'network-error': '网络故障', 'http-error': '请求失败',
  timeout: '超时', 'invalid-response': '响应无效', cooldown: '冷却中', audit: '需本地核验',
  limit: '已达查询上限', upload: 'BRF 上传失败', privacy: '隐私保护，跳过检测', offline: '离线，跳过检测'
}
const checks = { corroborated: '同向匹配', detour: '建议绕行', 'national-road': '国道匹配', uncertain: '未确定',
  'rate-limited': '限流', unavailable: '未完成', 'missing-key': '未配置' }
const sources = { 'local-brouter': '本地 BRouter', 'online-brouter': '在线 BRouter', 'amap-cycling': '高德骑行',
  'local-go': '本地 Go', direct: '未接通' }
const profiles = new Set(['cycling-distance', 'cycling-main-road', 'cycling-frontage-first'])
export const time = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
const endpoint = (target: BRouterAttempt['target']) => target === 'public' ? '公网' : '备用'
const duration = (ms: number) => Math.round(ms) + ' ms'
const http = (status?: number) => status ? ' · HTTP ' + status : ''

export function startupLog(check: StartupRoutingCheck): RoutingLog {
  const { checkedAt, target, outcome, httpStatus, elapsedMs, uploadMs, routeMs } = check
  return {
    id: 'startup:' + target, at: checkedAt, title: '启动检测 · ' + endpoint(target) + ' BRouter',
    source: resultLabels[outcome] + http(httpStatus) + ' · ' + duration(elapsedMs),
    details: [
      ...(uploadMs == null ? [] : ['BRF 上传 ' + duration(uploadMs)]),
      ...(routeMs == null ? [] : ['GET 算路 ' + duration(routeMs)]),
      outcome === 'route' ? '已预热 cycling-distance.brf / cycling-main-road.brf' :
        outcome === 'privacy' || outcome === 'offline' ? '未发送测试请求' : '服务暂不可用，优先使用其他可用引擎'
    ]
  }
}

// Project only known labels, counts and timings. Never copy geometry, URLs, server text or a request payload.
export function routeLog(id: string, leg: RouteLeg, elapsed: number,
  preferences: PassagePreferences = DEFAULT_PASSAGE_PREFERENCES, corridor = false): RoutingLog {
  const d = leg.diagnostics
  const { river, mountain } = d?.passagePreferences ?? preferences
  const timings = d?.timings
  const parts = leg.parts ?? []
  const engines = new Set(parts.map(p => p.source))
  const coverage = [d?.bundled && '内置', d?.cached && '已缓存', d?.downloaded && '已补图'].filter(Boolean).join(' + ')
  const local = engines.has('local-brouter')
  const engine = leg.isDirectFallback || !engines.size ? '未接通' : [...engines].map(s => sources[s]).join(' + ')
  const reason = d?.reused ? '路线复用' : d?.policy === 'privacy' ? '隐私保护' : d?.policy === 'offline' ? '离线' :
    d?.policy === 'local-only' ? '仅本地' : d?.policy === 'covered' ? '本地优先' :
    local && d?.attempts.length && !engines.has('online-brouter') ? '在线回退' : ''
  const first = !d?.reused && timings ? timings.firstRouteVisibleMs : elapsed
  const total = !d?.reused && timings ? timings.finalReviewMs : elapsed
  const details = ['首线 ' + duration(first) + (leg.reviewPending ? '' : ' · 全程 ' + duration(total)),
    '跨河 · ' + passageLabels.river[river] + '　穿山 · ' + passageLabels.mountain[mountain],
    '高德请求 ' + (d?.reused ? 0 : timings?.amapRequests ?? 0) + ' 次 · 复用 ' + (d?.reused ? 0 : timings?.amapReuses ?? 0) + ' 次']
  if (leg.limitExceededM) details.push('单段超过 250 km')
  for (const a of d?.reused ? [] : d?.attempts ?? []) details.push(endpoint(a.target) + ' · ' + resultLabels[a.result] + http(a.httpStatus) +
    (a.retryAt ? ' · 冷却至 ' + time(a.retryAt) : ''))
  const files = [...new Set(parts.map(p => p.profile).filter((p): p is string => !!p && profiles.has(p)))]
  if (files.length) details.push(files.map(p => p + '.brf').join(' / '))
  const crossings = leg.risks?.filter(r => r.kind === 'bridge' || r.kind === 'tunnel') ?? []
  const sections = leg.review ? [leg.review, ...leg.review.otherSections ?? []] : []
  const matches = new Set(sections.flatMap(s => s.amapCheck ? [checks[s.amapCheck.status]] : []))
  if (crossings.length || sections.length) details.push('桥隧 ' + crossings.length + ' 处 · 备选 ' + (leg.review?.alternatives?.length ?? 0) + ' 条')
  if (matches.size) details.push('高德 · ' + [...matches].join(' / '))
  if (!d?.reused && d?.reviewStatus) details.push(({ reviewed: '后台补齐完成', timeout: '后台超时', unavailable: '后台未完成' })[d.reviewStatus])
  return {
    id, at: Date.now(), title: '第 ' + (leg.fromIndex + 1) + ' 段 · ' + (corridor ? '3D 试算 · ' : '') + strategies[plannerMode(leg.mode)] +
      ' · ' + (leg.distanceM / 1000).toFixed(2) + ' km',
    source: [reason, engine, local && coverage].filter(Boolean).join(' · '), details,
    review: leg.reviewPending ? '后台补齐中' : undefined
  }
}

export function appendLog(logs: RoutingLog[], item: RoutingLog, updateOnly = false) {
  if (updateOnly && !logs.some(l => l.id === item.id)) return logs
  return [item, ...logs.filter(l => l.id !== item.id)].slice(0, 30)
}
