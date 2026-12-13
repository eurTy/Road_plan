import type { Map as MapLibreMap, MapSourceDataEvent } from 'maplibre-gl'
import { useAppStore } from '../store/useAppStore'

export function watchMapActivity(map: MapLibreMap, bar: HTMLDivElement) {
  const loading = new Set<string>()
  let styleLoading = !map.isStyleLoaded()
  const routing = (s: ReturnType<typeof useAppStore.getState>) => s.isRouting || Object.keys(s.corridorJobs).length > 0
  let solving = routing(useAppStore.getState())
  let delay: ReturnType<typeof setTimeout> | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  let label = ''

  function update() {
    const mapping = styleLoading || loading.size > 0
    const next = mapping && solving ? '加载地图与算路' : solving ? '算路' : mapping ? '加载地图' : ''
    if (label === next) return
    label = next
    if (label) bar.setAttribute('aria-label', label)
    const show = mapping || solving
    if (show === !bar.hidden) {
      clearTimeout(delay)
      delay = undefined
    } else if (!delay) {
      delay = setTimeout(() => {
        bar.hidden = !show
        delay = undefined
      }, show ? 150 : 200)
    }
  }

  const idle = () => {
    clearTimeout(expiry)
    loading.clear()
    styleLoading = false
    update()
  }
  const loadingMap = () => {
    clearTimeout(expiry)
    expiry = setTimeout(idle, 12000)
    update()
  }
  const settled = (e: MapSourceDataEvent) => {
    if (loading.has(e.sourceId) && (e.isSourceLoaded || !map.getSource(e.sourceId))) {
      loading.delete(e.sourceId)
      update()
    }
  }
  const subscriptions = [
    map.on('styledataloading', () => {
      loading.clear()
      styleLoading = true
      loadingMap()
    }),
    map.on('style.load', () => { styleLoading = false; update() }),
    map.on('sourcedataloading', (e) => {
      if (!e.sourceId || e.source?.type === 'geojson') return
      loading.add(e.sourceId)
      loadingMap()
    }),
    map.on('sourcedata', settled),
    map.on('sourcedataabort', settled),
    map.on('error', (e) => {
      if ('sourceId' in e && typeof e.sourceId === 'string') loading.delete(e.sourceId)
      else styleLoading = false
      update()
    }),
    map.on('idle', idle)
  ]
  const unsubscribe = useAppStore.subscribe((state, last) => {
    if (state.isRouting === last.isRouting && state.corridorJobs === last.corridorJobs) return
    solving = routing(state)
    update()
  })
  if (styleLoading) loadingMap()
  else update()

  return () => {
    subscriptions.forEach(s => s.unsubscribe())
    unsubscribe()
    clearTimeout(expiry)
    clearTimeout(delay)
    bar.hidden = true
  }
}
