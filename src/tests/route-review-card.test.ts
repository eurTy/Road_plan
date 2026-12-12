import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { RouteAlternative, RouteLeg, RouteReview, RouteReviewSection } from '../shared/types'

const state = vi.hoisted(() => ({ busyLeg: '', showRouteAlternatives: true, selectRouteAlternative: vi.fn() }))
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
beforeEach(() => { state.busyLeg = ''; state.showRouteAlternatives = true; state.selectRouteAlternative.mockClear() })

function section(status?: string, detail = ''): RouteReviewSection {
  return { reason: 'structure', label: '桥隧', amapUrl: 'https://www.amap.com/ssr/embed/dir', options: [],
    amapCheck: status ? { status, detail } as RouteReviewSection['amapCheck'] : undefined }
}
function alternative(source: RouteAlternative['source'], reviewOnly = false): RouteAlternative {
  return { id: source + reviewOnly, section: 0, source, reviewOnly, anchor: [118, 24],
    path: { coordinates: [[118, 24], [118.01, 24.01]], distanceM: 1500, ascentM: 0, descentM: 0 } }
}
type ButtonProps = { children?: ReactNode; 'data-testid'?: string; disabled?: boolean; onClick?: () => void }
function choiceButton(node: ReactNode): ButtonProps | undefined {
  if (!isValidElement<ButtonProps>(node)) return
  if (node.props['data-testid'] === 'sidebar-amap-choice') return node.props
  return Children.toArray(node.props.children).map(choiceButton).find(Boolean)
}

it('omits review process labels, statuses and provider errors from the route controls', () => {
  const review = { ...section('uncertain'), providerWarning: '接驳待核', otherSections: [
    section('corroborated'), section('unavailable','HTTP 503'), section('rate-limited','限流')] }
  const html = renderToStaticMarkup(card({ legId: 'middle', review }))
  expect(html).not.toMatch(/重新核对|待核|同向匹配|HTTP 503|限流|算路记录/)
  expect(html).toContain('在高德打开')
})

it('treats both AMap traces as clickable choices even if their layer is hidden', () => {
  const review: RouteReview = { ...section('uncertain'), options: [
    { id: 'amap-1', mode: 'cycle-main', coordinates: [[118, 24], [118.01, 24.01]], distanceM: 1500 }
  ], alternatives: [alternative('brouter')] }
  const render = () => renderToStaticMarkup(card({ legId: 'middle', review }))
  expect(render()).not.toContain('amap-map-status')
  expect(render()).toContain('sidebar-network-choice')
  review.alternatives!.push(alternative('amap'), alternative('amap', true))
  const html = render()
  expect(html).toContain('amap-map-status')
  expect(html).not.toMatch(/高德方案已上图|1 条可选|1 条待核/)
  expect(html.match(/data-testid="sidebar-amap-choice"/g)).toHaveLength(2)
  expect(html).not.toMatch(/待核|data-review-only|仅供对比/)
  for (const label of ['切换路线', '>切换<', '高德骑行 · 1.50 km']) expect(html).toContain(label)
  state.showRouteAlternatives = false
  expect(render()).toContain('高德备选图层已隐藏')
  expect(render()).not.toContain('高德方案已上图')
})

it('keeps a single disclosure with a short alternative summary and separate local or AMap hooks', async () => {
  const module = '../renderer/src/components/RoutingDetails.tsx'
  const { LegRouteSource } = await import(module)
  const leg: RouteLeg = { ...alternative('brouter').path, id: 'middle', mode: 'cycle-main', fromIndex: 0, toIndex: 1,
    parts: [{ source: 'online-brouter', startIndex: 0, endIndex: 1 }],
    risks: [{ kind: 'bridge', label: '桥梁', coordinates: [], distanceM: 200, access: 'unverified' }] }
  const render = (review: RouteReview) => renderToStaticMarkup(createElement(LegRouteSource,
    { leg: { ...leg, review }, index: 2 }, card({ legId: leg.id, review })))
  const review = { ...section('uncertain'), alternatives: [alternative('amap', true), alternative('brouter')] }
  const html = render(review)
  expect(html).toContain('data-testid="leg-routing-details-2"')
  expect(html).toContain('<details data-testid="route-review"')
  expect(html.match(/<summary/g)).toHaveLength(1)
  const summary = html.split('</summary>')[0]
  expect(summary).not.toContain('BRouter')
  expect(summary).toContain('2 条备选')
  expect(summary).not.toContain('通行待核')
  expect(summary).not.toMatch(/重新核对|sidebar-amap-choice|在高德打开/)
  const local = render({ ...section(), reason: 'strategy', alternatives: [alternative('brouter')] })
  expect(local).toContain('data-testid="local-route-review"')
  expect(local).not.toMatch(/data-testid="route-review"|retry-amap-review|sidebar-amap-choice/)
})

it('selects the original 2D alternative with one click', () => {
  const choice = alternative('amap', true)
  const button = choiceButton(card({ legId: 'middle', review: { ...section(), alternatives: [choice] } }))
  expect(button?.disabled).not.toBe(true)
  button!.onClick!()
  expect(state.selectRouteAlternative).toHaveBeenCalledExactlyOnceWith('middle', choice.id)
})

it('uses the whole-trip link and offers both reported and joined distance', () => {
  const choice = alternative('amap', true)
  const amapUrl = 'https://www.amap.com/ssr/embed/dir?from=whole-trip'
  choice.providerTrip = { amapUrl, reportedDistanceM: 1450 }
  const pending = renderToStaticMarkup(card({ legId: 'middle', review: { ...section(), alternatives: [choice] } }))
  expect(pending).toContain(amapUrl)
  expect(pending).not.toContain('/local')
  expect(pending).toContain('原报 1.45 km')
  expect(pending).not.toContain('接驳后')
  choice.reviewOnly = false
  choice.providerTrip.connectedDistanceM = 1500
  const sidebar = renderToStaticMarkup(card({ legId:'middle', review:{...section(), alternatives:[choice]} }))
  for (const text of [amapUrl, '高德原报 1.45 km', '接驳后 1.50 km', '切换路线']) expect(sidebar).toContain(text)
})

it('does not print raw warnings or provider messages inside a route button', () => {
  const choice = alternative('amap', true)
  choice.path.warning = '待核原因'
  const html = renderToStaticMarkup(card({ legId: 'middle', review: { ...section(), alternatives: [choice] } }))
  expect(html).not.toMatch(/待核原因|仅供对比|重新核对/)
  expect(html).toContain('切换路线')
})

it('offers a manual graph solve on both pending and connected 2D cards but never for a blocked or over-limit offer', async () => {
  const choice = alternative('amap', true)
  const label = '按此走向试算 3D 路网'
  const sidebar = () => renderToStaticMarkup(card({ legId: 'middle', review: { ...section(), alternatives: [choice] } }))
  expect(sidebar()).toContain(label)
  choice.reviewOnly = false
  choice.path.auditIncomplete = true
  expect(sidebar()).toContain(label)
  choice.path.routingIssue = { code: 'blocked-crossing' }
  expect(sidebar()).not.toContain(label)
  choice.path.routingIssue = undefined
  choice.providerTrip = { amapUrl: '', reportedDistanceM: 250001 }
  expect(sidebar()).not.toContain(label)
})
