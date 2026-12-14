import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { watchMapActivity } from '../renderer/src/components/map-activity'
import { useAppStore } from '../renderer/src/store/useAppStore'

function setup(styleLoaded = true) {
  const events = new Map<string, (e: unknown) => void>()
  const map = {
    on(name: string, run: (event: unknown) => void) {
      events.set(name, run)
      return { unsubscribe: () => events.delete(name) }
    },
    isStyleLoaded: () => styleLoaded, getSource: () => ({}), isSourceLoaded: () => false
  }
  const bar = { hidden: true, setAttribute: vi.fn() }
  const dispose = watchMapActivity(map as unknown as Parameters<typeof watchMapActivity>[0],
    bar as unknown as HTMLDivElement)
  const emit = (name: string, event: object = {}) => events.get(name)?.(event)
  return { emit, bar, dispose }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  useAppStore.setState({ isRouting: false })
  vi.useRealTimers()
})

it('ignores preview GeoJSON and leaves ordinary routing progress to the individual sidebar legs', () => {
  const { emit, bar, dispose } = setup()
  emit('sourcedataloading', { sourceId: 'planner-preview', source: { type: 'geojson' } })
  vi.advanceTimersByTime(250)
  expect(bar.hidden).toBe(true)
  useAppStore.setState({ isRouting: true })
  vi.advanceTimersByTime(250)
  expect(bar.hidden).toBe(true)
  useAppStore.setState({ isRouting: false })
  vi.advanceTimersByTime(120)
  expect(bar.hidden).toBe(true)
  emit('sourcedataloading', { sourceId: 'terrain', source: { type: 'raster-dem' } })
  vi.advanceTimersByTime(100)
  useAppStore.setState({ isRouting: true })
  vi.advanceTimersByTime(60)
  expect(bar.hidden).toBe(false)
  expect(bar.setAttribute).toHaveBeenLastCalledWith('aria-label', '加载地图')
  emit('idle')
  vi.advanceTimersByTime(300)
  expect(bar.hidden).toBe(true)
  useAppStore.setState({ isRouting: false })
  vi.advanceTimersByTime(210)
  expect(bar.hidden).toBe(true)
  dispose()
})

it('handles style changes, source errors and aborts without hiding the other pending sources', () => {
  const { emit, bar, dispose } = setup(false)
  vi.advanceTimersByTime(160)
  expect(bar.hidden).toBe(false)
  emit('style.load')
  emit('sourcedataloading', { sourceId: 'osm' })
  emit('sourcedataloading', { sourceId: 'dem' })
  emit('error', { sourceId: 'osm' })
  vi.advanceTimersByTime(230)
  expect(bar.hidden).toBe(false)
  emit('sourcedataabort', { sourceId: 'dem', isSourceLoaded: true })
  vi.advanceTimersByTime(230)
  expect(bar.hidden).toBe(true)
  emit('styledataloading')
  vi.advanceTimersByTime(13000)
  expect(bar.hidden).toBe(true)
  dispose()
  emit('styledataloading')
  useAppStore.setState({ isRouting: true })
  expect(vi.getTimerCount()).toBe(0)
})
