import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { RouteLeg } from '../shared/types'

const state = vi.hoisted(() => ({ legs: [] as RouteLeg[] }))
vi.mock('../renderer/src/store/useAppStore', async (importOriginal) => {
  const { useAppStore, ...actions } = await importOriginal<typeof import('../renderer/src/store/useAppStore')>()
  const store = {
    ...useAppStore.getInitialState(),
    project: { privacyZones: [] },
    waypoints: [
      { id: 'a', lat: 35.064, lon: 118.334 },
      { id: 'b', lat: 35.065, lon: 118.335, place: { title: '客家圍 Hak Ka Wai', subtitle: '中国 · 香港 Hong Kong 北區 North District' } }
    ]
  }
  return { ...actions, useAppStore: Object.assign(
    (select: (s: unknown) => unknown) => select({ ...store, ...state }), { getState: () => store }) }
})

async function sidebar(patch: Partial<RouteLeg>) {
  const module = '../renderer/src/components/PlannerSidebar.tsx'
  const { PlannerSidebar } = await import(module)
  state.legs = [{
    id: 'leg', mode: 'cycle-main', fromIndex: 0, toIndex: 1, distanceM: 144, ascentM: 0, descentM: 0,
    coordinates: [[118.334, 35.064, 20], [118.335, 35.065, 20]], ...patch
  }]
  return renderToStaticMarkup(createElement(PlannerSidebar))
}

it('labels a failed route with only endpoint placeholders as unconnected', async () => {
  const html = await sidebar({ isDirectFallback: true, routingIssue: { code: 'no-route' },
    parts: [{ startIndex: 0, endIndex: 1, source: 'direct' }] })
  expect(html).toContain('无可骑路线')
  expect(html).toContain('未接通 1 段')
  expect(html).not.toContain('直连 1 段')
  expect(html).toContain('两点间推行 / 换乘')
})

it('shows a transfer as an informational break without a failed-route notice or auto retry', async () => {
  const html = await sidebar({ mode: 'transfer', coordinates: [], distanceM: 0 })
  expect(html).toContain('非骑行接续')
  expect(html).toContain('改回骑行')
  expect(html).not.toMatch(/未接通|无可骑路线|retry-leg-0/)
})

it('allows clearing editable bends but hides the action for absorbed stops alone', async () => {
  const { restoreMergedStops } = await vi.importActual<typeof import('../renderer/src/store/useAppStore')>(
    '../renderer/src/store/useAppStore')
  const viaCoords: [number, number][] = [[118.3345, 35.0645]]
  expect(await sidebar({ viaCoords })).toContain('clear-bends-0')
  restoreMergedStops(state.legs[0], [0])
  expect(await sidebar({ viaCoords })).not.toContain('clear-bends-0')
})

it('retains a direct-gap notice when an actual road section exists', async () => {
  const html = await sidebar({ isDirectFallback: true,
    coordinates: [[118.334, 35.064, 20], [118.3345, 35.0645, 20], [118.335, 35.065, 20]],
    parts: [{ startIndex: 0, endIndex: 1, source: 'local-brouter' }, { startIndex: 1, endIndex: 2, source: 'direct' }] })
  expect(html).toContain('直连 1 段')
})

it('shows current cycling labels, clean saved place names, six decimals and unsigned zero descent', async () => {
  const html = await sidebar({})
  expect(html).toContain('骑行 · 大路优先')
  expect(html).toContain('客家圍 · 香港 · 北區')
  expect(html).toContain('35.064000, 118.334000 · 右键复制坐标')
  expect(html).toContain('data-stop-coordinates="35.064, 118.334"')
  expect(html).toMatch(/data-testid="plan-descent"[^>]*>0 <span/)
})
