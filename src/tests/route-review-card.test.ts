import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { RouteAlternative, RouteReview, RouteReviewSection } from '../shared/types'

const state = vi.hoisted(() => ({ busyLeg: '', showRouteAlternatives: true, retryLeg: vi.fn() }))
vi.mock('../renderer/src/store/useAppStore', () => ({
  useAppStore: (select: (store: unknown) => unknown) => select({
    ...state, isLegRouting: (id: string) => id === state.busyLeg
  })
}))

let card: (props: { legId: string; review: RouteReview }) => ReactElement
beforeAll(async () => {
  const module = '../renderer/src/components/RouteReviewCard.tsx'
  card = (await import(module)).RouteReviewCard
})
beforeEach(() => { state.busyLeg = ''; state.showRouteAlternatives = true; state.retryLeg.mockClear() })

function section(status?: string, detail = ''): RouteReviewSection {
  return { reason: 'structure', label: '桥隧', amapUrl: 'https://www.amap.com/ssr/embed/dir', options: [],
    amapCheck: status ? { status, detail } as RouteReviewSection['amapCheck'] : undefined }
}
function alternative(source: RouteAlternative['source'], reviewOnly = false): RouteAlternative {
  return { id: source + reviewOnly, section: 0, source, reviewOnly, anchor: [118, 24],
    path: { coordinates: [[118, 24], [118.01, 24.01]], distanceM: 1500, ascentM: 0, descentM: 0 } }
}
type ButtonProps = { children?: ReactNode; 'data-testid'?: string; disabled?: boolean; onClick?: () => void }
function retryButton(node: ReactNode): ButtonProps | undefined {
  if (!isValidElement<ButtonProps>(node)) return
  if (node.props['data-testid'] === 'retry-amap-review') return node.props
  return Children.toArray(node.props.children).map(retryButton).find(Boolean)
}

it('counts each local finding, including legacy limit codes, without presenting candidate evidence as route-wide access', () => {
  const review = { ...section('corroborated', '整句匹配说明'), otherSections: [
    section('detour', '整句绕行说明'), section('uncertain'), section('uncertain'),
    section('unavailable', '高德未完成算路（10021）'), section('rate-limited'), section('unavailable', 'HTTP 503'),
    section('missing-key'), section('national-road')
  ] }
  const html = renderToStaticMarkup(card({ legId: 'middle', review }))
  for (const text of ['本段及候选核查 9 项', '同向匹配 1', '高德绕行 1', '待核 2', '限流 2',
    '服务未完成 1', '未配置 Key 1', '国道匹配 1', '高德自行车']) expect(html).toContain(text)
  expect(html).not.toMatch(/整句匹配说明|整句绕行说明|高德方案已上图/)
  expect(html).toContain('aria-describedby="amap-detail-middle-unavailable"')
  expect(html).toMatch(/id="amap-detail-middle-unavailable" role="tooltip"[^>]*group-hover\/check:block group-focus\/check:block[^>]*>HTTP 503</)
  expect(html).toMatch(/id="amap-detail-middle-rate-limited" role="tooltip"[^>]*>高德未完成算路（10021）</)
})

it('announces only actual mapped AMap choices and distinguishes them from review-only and hidden lines', () => {
  const review: RouteReview = { ...section('uncertain'), options: [
    { id: 'amap-1', mode: 'cycle-main', coordinates: [[118, 24], [118.01, 24.01]], distanceM: 1500 }
  ], alternatives: [alternative('brouter')] }
  const render = () => renderToStaticMarkup(card({ legId: 'middle', review }))
  expect(render()).not.toContain('高德方案已上图')
  review.alternatives!.push(alternative('amap'), alternative('amap', true))
  expect(render()).toContain('高德方案已上图')
  expect(render()).toContain('1 条可选')
  expect(render()).toContain('1 条待核')
  expect(render()).toContain('待核 · 查看原因')
  expect(render()).toContain('切换路线')
  state.showRouteAlternatives = false
  expect(render()).toContain('高德备选图层已隐藏')
  expect(render()).not.toContain('高德方案已上图')
})

it('rechecks the displayed leg directly and disables its button only while that leg is working', () => {
  const render = () => retryButton(card({ legId: 'middle', review: section() }))!
  state.busyLeg = 'first'
  expect(render().disabled).toBe(false)
  render().onClick!()
  expect(state.retryLeg).toHaveBeenCalledExactlyOnceWith('middle')
  state.busyLeg = 'middle'
  expect(render().disabled).toBe(true)
})

it('uses the whole-trip link instead of the crossing link and labels both distances', async () => {
  const module = '../renderer/src/components/RouteChoicePrompt.tsx'
  const { PendingChoiceCard } = await import(module)
  const choice = alternative('amap', true)
  const amapUrl = 'https://www.amap.com/ssr/embed/dir?from=whole-trip'
  choice.providerTrip = { amapUrl, reportedDistanceM: 1450 }
  const pending = renderToStaticMarkup(PendingChoiceCard({choice, link: 'https://www.amap.com/local', busy: false, retry: vi.fn()}))
  expect(pending).toContain(amapUrl)
  expect(pending).not.toContain('/local')
  expect(pending).toContain('原报 1.45 km')
  expect(pending).toContain('接驳后里程尚未确定')
  choice.reviewOnly = false
  choice.providerTrip.connectedDistanceM = 1500
  const sidebar = renderToStaticMarkup(card({ legId:'middle', review:{...section(), alternatives:[choice]} }))
  for (const text of [amapUrl, '高德原报 1.45 km', '接驳后 1.50 km', '切换路线']) expect(sidebar).toContain(text)
})

it('renders a standalone pending card without a marker or a map slot', async () => {
  const module = '../renderer/src/components/RouteChoicePrompt.tsx'
  const { PendingChoiceCard } = await import(module)
  const choice = alternative('amap', true)
  choice.path.warning = '桥隧车道通行待核'
  const html = renderToStaticMarkup(PendingChoiceCard({ choice, link: section().amapUrl, busy: false, retry: vi.fn() }))
  for (const label of ['桥隧车道通行待核', '仅供对比', '重新核对', '在高德打开']) expect(html).toContain(label)
})

it('offers a manual graph solve on both pending and connected 2D cards but never for a blocked or over-limit offer', async () => {
  const module = '../renderer/src/components/RouteChoicePrompt.tsx'
  const { PendingChoiceCard } = await import(module)
  const choice = alternative('amap', true)
  const label = '按此走向试算 3D 路网'
  const popup = () => renderToStaticMarkup(PendingChoiceCard({ choice, legId: 'middle', busy: false, retry: vi.fn() }))
  const sidebar = () => renderToStaticMarkup(card({ legId: 'middle', review: { ...section(), alternatives: [choice] } }))
  expect(popup()).toContain(label)
  expect(sidebar()).toContain(label)
  choice.reviewOnly = false
  choice.path.auditIncomplete = true
  expect(sidebar()).toContain(label)
  choice.path.routingIssue = { code: 'blocked-crossing' }
  expect(popup()).not.toContain(label)
  expect(sidebar()).not.toContain(label)
  choice.path.routingIssue = undefined
  choice.providerTrip = { amapUrl: '', reportedDistanceM: 250001 }
  expect(sidebar()).not.toContain(label)
})
