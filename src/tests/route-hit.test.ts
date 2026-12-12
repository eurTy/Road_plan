import { expect, it } from 'vitest'
import { draggedPastThreshold, routeChoiceAt } from '../renderer/src/components/route-hit'

function pick(lines: [string, number, boolean?][]) {
  const map = {
    getLayer: () => true,
    project: ([x, y]: number[]) => ({ x, y }),
    queryRenderedFeatures: () => lines.map(([choiceId, y, active]) => ({
      properties: { legId: 'leg', choiceId },
      layer: { id: active ? 'planner-route-line' : 'planner-route-review-line' },
      geometry: { type: 'LineString', coordinates: [[0, y], [100, y]] }
    }))
  }
  return routeChoiceAt(map as unknown as Parameters<typeof routeChoiceAt>[0], { x: 50, y: 0 } as Parameters<typeof routeChoiceAt>[1])
}

it('consumes a drag only after five screen pixels and preserves close clicks', () => {
  expect(draggedPastThreshold(3, 3)).toBe(false)
  expect(draggedPastThreshold(3, 4)).toBe(true)
  expect(pick([['', 0, true], ['a', 0.5]])?.map((h) => h.active)).toEqual([true, false])
})
it('deduplicates clipped features, offers tied alternatives and honors an unambiguous hit', () => {
  expect(pick([['a', 0], ['a', 0], ['b', 1]])?.map((h) => h.choiceId)).toEqual(['a', 'b'])
  expect(pick([['', 4, true], ['a', 0]])?.map((h) => h.choiceId)).toEqual(['a'])
  expect(pick([['', 0, true], ['a', 4]])).toBeUndefined()
  expect(pick([['a', 0, true]])).toMatchObject([{ active: true, choiceId: 'a' }])
  expect(pick([['a', 8]])).toBeUndefined()
})
