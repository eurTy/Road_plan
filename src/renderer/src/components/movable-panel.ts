import { draggedPastThreshold } from './route-hit'

type Offset = { x: number; y: number }
const origin = { x: 0, y: 0 }
// Only named tools keep a position while this window is open. A new question
// or context menu always starts at its own anchor.
const positions = new Map<string, Offset>()
export const controlsMoved = 'map-controls-moved'

export function resetMapTools(trigger: HTMLElement) {
  const surface = trigger.closest<HTMLElement>('[data-map-surface]')
  if (!surface) return
  positions.clear()
  surface.dispatchEvent(new Event('reset-map-tools'))
  surface.dispatchEvent(new Event(controlsMoved))
}

/** Bind a React ref or MapLibre control. Translate the UI only, never its map coordinates. */
export function movablePanel(panel: HTMLElement | null, onShift?: (offset: Offset) => void) {
  if (!panel) return
  const surface = panel.closest<HTMLElement>('[data-map-surface]') ?? document.documentElement
  const name = panel.dataset.mapWidget
  const events = new AbortController()
  const { signal } = events
  let preferred = (name && positions.get(name)) || origin
  let offset = origin
  let drag: { id: number; x: number; y: number; start: Offset; grip: HTMLElement } | undefined
  let moved = false

  // Keep the preferred position when the dropdown temporarily grows near an edge.
  const place = (wanted: Offset) => {
    const frame = surface.getBoundingClientRect()
    const box = panel.getBoundingClientRect()
    const titleHeight = surface.querySelector<HTMLElement>('.window-grip')?.offsetHeight ?? 0
    const clamp = (v: number, start: number, size: number, limit: number) =>
      Math.max(6 - start, Math.min(v, limit - size - 6 - start))
    offset = {
      x: clamp(wanted.x, box.left - frame.left - offset.x, box.width, frame.width),
      y: clamp(wanted.y, box.top - frame.top - offset.y - titleHeight, box.height, frame.height - titleHeight)
    }
    panel.style.translate = offset.x || offset.y ? offset.x + 'px ' + offset.y + 'px' : ''
    onShift?.(offset)
  }

  // Route numbers are already placed by MapLibre's collision layout on resize/pan.
  const observer = onShift ? undefined : new ResizeObserver(() => { if (!drag) place(preferred) })
  observer?.observe(surface)
  observer?.observe(panel)
  if (observer) place(preferred)
  surface.addEventListener('reset-map-tools', () => {
    if (!name && !onShift) return
    preferred = origin
    place(preferred)
  }, { signal })

  panel.addEventListener('pointerdown', (e) => {
    if (drag || e.button !== 0 || !e.isPrimary || !(e.target instanceof Element)) return
    moved = false
    const grip = e.target.closest<HTMLElement>('[data-move-handle]')
    if (!grip || !panel.contains(grip)) return
    const field = e.target.closest('input, textarea, select, button, a, label, [contenteditable]')
    if (field && field !== grip) return
    if (!field) e.preventDefault() // Moving a title must not take focus from an editor.
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, start: offset, grip }
    grip.setPointerCapture(e.pointerId)
  }, { signal })

  panel.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y
    if (!moved && !draggedPastThreshold(dx, dy)) return
    if (!moved) panel.dataset.moving = ''
    moved = true
    place({ x: drag.start.x + dx, y: drag.start.y + dy })
  }, { signal })

  const finish = (commit: boolean) => {
    if (!drag) return
    const { id, grip } = drag
    drag = undefined
    if (grip.hasPointerCapture(id)) grip.releasePointerCapture(id)
    delete panel.dataset.moving
    if (!moved) return
    if (commit) {
      preferred = offset
      if (name) {
        positions.set(name, preferred)
        surface.dispatchEvent(new Event(controlsMoved))
      }
    } else place(preferred)
  }
  panel.addEventListener('pointerup', e => { if (drag?.id === e.pointerId) finish(true) }, { signal })
  panel.addEventListener('lostpointercapture', e => { if (drag?.id === e.pointerId) finish(false) }, { signal })
  window.addEventListener('blur', () => finish(false), { signal })
  // Intercept only the physical click following a drag, before native controls or React handle it.
  panel.addEventListener('click', e => {
    if (moved && e.detail > 0) {
      e.preventDefault()
      e.stopImmediatePropagation()
      moved = false
    }
  }, { capture: true, signal })

  return () => {
    finish(false)
    events.abort()
    observer?.disconnect()
    panel.style.translate = ''
  }
}
