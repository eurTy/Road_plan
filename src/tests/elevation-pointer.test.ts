import { expect, it, vi } from 'vitest'

const component = '../renderer/src/components/ElevationChart.tsx'
const { elevationPointerControls } = await import(component)

const at = (x: number, buttons = 1) =>
  ({ clientX: x, clientY: 20, buttons, button: 0, isPrimary: true, pointerId: 1 })

function chart() {
  const locate = vi.fn()
  const focus = vi.fn()
  const samples = [10, 40].map(lon => ({ lon, lat: 1, distanceM: lon * 100, ele: 30, gradePct: 0 }))
  const sample = vi.fn(({ clientX }: { clientX: number }) => samples.find(p => p.lon === clientX))
  const { handlers, reset } = elevationPointerControls(sample, locate, focus)
  return { ...handlers, reset, locate, focus, sample }
}

it('reads the chart without moving the map until a primary press, and still focuses a clicked steep band', () => {
  const c = chart()
  c.onPointerMove(at(10, 0))
  c.onPointerMove(at(10))
  c.onPointerDown({ ...at(10), button: 2 })
  c.onPointerDown({ ...at(10), isPrimary: false })
  expect(c.sample).not.toHaveBeenCalled()
  c.onPointerDown(at(10))
  expect(c.locate).toHaveBeenCalledWith([10, 1])
  c.onPointerUp(at(10, 0))
  expect(c.focus).toHaveBeenCalledWith(1000)
  c.onPointerMove(at(40, 0))
  expect(c.locate).toHaveBeenCalledTimes(1)
})

it('follows the held pointer only, with no second jump to a steep band after a drag', () => {
  const c = chart()
  c.onPointerDown(at(10))
  c.onPointerMove({ ...at(40), pointerId: 2 })
  c.onPointerMove(at(10))
  expect(c.locate).toHaveBeenCalledTimes(1)
  c.onPointerMove(at(40))
  c.onPointerMove(at(10))
  c.onPointerUp(at(10, 0))
  c.onPointerMove(at(40))
  expect(c.locate.mock.calls).toEqual([[[10, 1]], [[40, 1]], [[10, 1]]])
  expect(c.focus).not.toHaveBeenCalled()
})

it.each(['onPointerCancel', 'onPointerLeave', 'onLostPointerCapture', 'onPointerMove', 'reset'])(
  'stops following after %s, even if the pointer returns while pressed', event => {
    const c = chart()
    c.onPointerDown(at(10))
    c[event](at(10, 0))
    c.onPointerMove(at(40))
    c.onPointerUp(at(40, 0))
    expect(c.locate.mock.calls).toEqual([[[10, 1]], [null]])
    expect(c.focus).not.toHaveBeenCalled()
  }
)
