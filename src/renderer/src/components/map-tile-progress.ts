import type { ErrorEvent, Map as MapLibreMap, MapSourceDataEvent } from 'maplibre-gl'

/** The same tile can be cancelled and requested again while the camera moves. */
export function tileProgress() {
  const pending = new Set<object>()
  let done = 0
  return {
    start(tile: object) { pending.add(tile) },
    finish(tile: object, completed: boolean) {
      if (!pending.delete(tile)) return false
      if (completed) done++
      return true
    },
    get percent() { return Math.floor(100 * done / Math.max(1, done + pending.size)) },
    get busy() { return pending.size > 0 },
    reset() { pending.clear(); done = 0 }
  }
}

export function attachMapProgress(map: MapLibreMap, group: HTMLDivElement) {
  const bar = document.createElement('div')
  bar.className = 'map-load-progress'
  bar.dataset.testid = 'terrain-progress'
  bar.setAttribute('role', 'progressbar')
  bar.hidden = true
  // Start in the middle of the lower-left corner. A quarter turn follows each side.
  bar.innerHTML = `<svg viewBox="0 0 38 38" fill="none" aria-hidden="true">
    <rect x="1.5" y="1.5" width="35" height="35" rx="8.5" />
    <path pathLength="100" d="M4 34 A8.5 8.5 0 0 1 1.5 28 V10 A8.5 8.5 0 0 1 10 1.5
      H28 A8.5 8.5 0 0 1 36.5 10 V28 A8.5 8.5 0 0 1 28 36.5 H10 A8.5 8.5 0 0 1 4 34 Z" />
  </svg>`
  group.append(bar)
  const tiles = tileProgress()
  let show: ReturnType<typeof setTimeout> | undefined
  let hide: ReturnType<typeof setTimeout> | undefined
  let settledFrames = 0
  let displayed = -1
  const reset = () => {
    clearTimeout(show)
    clearTimeout(hide)
    show = hide = undefined
    settledFrames = 0
    displayed = -1
    bar.hidden = true
    tiles.reset()
  }
  const draw = () => {
    // A new batch can expand the denominator. Resume when the actual ratio catches up.
    const percent = tiles.percent
    if (percent <= displayed) return
    displayed = percent
    bar.setAttribute('aria-valuenow', String(percent))
    bar.style.setProperty('--loaded', String(percent))
  }
  const update = () => {
    if (!tiles.busy && (bar.hidden || !tiles.percent)) reset()
    else if (!bar.hidden && tiles.busy) draw()
  }
  const complete = () => {
    if (bar.hidden || hide || tiles.busy) return
    draw()
    hide = setTimeout(reset, 450)
  }
  const rendered = () => {
    if (bar.hidden || hide || tiles.busy || map.isMoving()) return
    // The first mesh changes the visible footprint and can request more tiles.
    // Wait for a painted view, without blocking on unrelated map sources.
    if (map.loaded() || ++settledFrames >= 2) complete()
  }
  const start = (event: MapSourceDataEvent) => {
    if (!event.tile || !['raster-dem', 'raster', 'vector'].includes(event.source?.type)) return
    const terrain = !!map.getTerrain()
    if (terrain && !event.sourceId.startsWith('terrain-')) return
    if (hide) reset()
    if (terrain) bar.setAttribute('aria-label', event.sourceId === 'terrain-contours' ? '载入等高线' : '载入地形')
    settledFrames = 0
    tiles.start(event.tile)
    if (!show && bar.hidden) {
      show = setTimeout(() => {
        show = undefined
        if (!terrain) bar.setAttribute('aria-label', '载入地图')
        bar.hidden = false
        draw()
      }, 180)
    } else update()
  }
  const finish = (event: MapSourceDataEvent) => {
    if (tiles.finish(event.tile, event.type === 'sourcedata' && event.tile?.state !== 'errored')) update()
  }
  const failed = (event: ErrorEvent & { tile?: object }) => {
    if (event.tile && tiles.finish(event.tile, false)) update()
  }
  map.on('sourcedataloading', start)
  map.on('sourcedata', finish)
  map.on('sourcedataabort', finish)
  map.on('error', failed)
  const idle = () => { if (tiles.busy) reset(); else complete() }
  map.on('render', rendered)
  map.on('idle', idle)
  return {
    reset,
    destroy() {
      reset()
      map.off('sourcedataloading', start)
      map.off('sourcedata', finish)
      map.off('sourcedataabort', finish)
      map.off('error', failed)
      map.off('render', rendered)
      map.off('idle', idle)
      bar.remove()
    }
  }
}
