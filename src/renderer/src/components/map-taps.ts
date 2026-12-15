type Tap = { x: number; y: number; time: number; type: string; id: number }
const position = (e: PointerEvent): Tap => ({
  x: e.clientX, y: e.clientY, time: e.timeStamp, type: e.pointerType, id: e.pointerId
})
const distance = (a: Tap, e: PointerEvent) => Math.hypot(a.x - e.clientX, a.y - e.clientY)

// Touch input can synthesize two individual clicks without a DOM dblclick.
export function watchDoubleTap(canvas: HTMLElement, onDouble: (event: PointerEvent) => void) {
  let first: Tap | undefined, down: Tap | undefined
  const reset = () => { first = down = undefined }
  const start = (e: PointerEvent) => {
    if (!e.isPrimary || e.button !== 0 || (e.pointerType !== 'touch' && e.pointerType !== 'pen')) return reset()
    down = position(e)
  }
  const move = (e: PointerEvent) => {
    if (down && (e.pointerId !== down.id || distance(down, e) > 10)) reset()
  }
  const end = (e: PointerEvent) => {
    if (!down || e.pointerId !== down.id || e.timeStamp - down.time > 300 || distance(down, e) > 10) return reset()
    down = undefined
    if (first && first.type === e.pointerType && e.timeStamp - first.time <= 350 && distance(first, e) <= 24) {
      reset()
      onDouble(e)
    } else first = position(e)
  }
  canvas.addEventListener('pointerdown', start)
  canvas.addEventListener('pointermove', move)
  canvas.addEventListener('pointerup', end)
  canvas.addEventListener('pointercancel', reset)
  return () => {
    canvas.removeEventListener('pointerdown', start)
    canvas.removeEventListener('pointermove', move)
    canvas.removeEventListener('pointerup', end)
    canvas.removeEventListener('pointercancel', reset)
  }
}
