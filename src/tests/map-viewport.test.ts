import { expect, it, vi } from 'vitest'
import { syncFootprintLayers } from '../renderer/src/components/footprint-layers'
import { inProfileView, matchLevel, showRoadMatch } from '../renderer/src/components/map-viewport'
import type { ProjectStatePayload } from '../shared/types'

it('only rebuilds the chosen draft source when selection changes, and all seven after a style change', () => {
  const sources = new Map<string, { setData: ReturnType<typeof vi.fn> }>()
  const getSource = (name: string) => {
    if (!sources.has(name)) sources.set(name, { setData: vi.fn() })
    return sources.get(name)
  }
  const map = { getSource } as unknown as Parameters<typeof syncFootprintLayers>[0]
  const state = { project: { segments: [], privacyZones: [] } as unknown as ProjectStatePayload,
    importedRawTracks: [], roadCandidates: [], selectedSegmentId: 'a', showOfficialFootprints: true,
    showDraftLayer: true, showPrivacyZones: true, showRawTracks: true }
  syncFootprintLayers(map, 'WGS84', 0, state)
  state.selectedSegmentId = 'b'
  syncFootprintLayers(map, 'WGS84', 0, state)
  expect(sources.size).toBe(7)
  for (const [name, src] of sources) expect(src.setData).toHaveBeenCalledTimes(name === 'draft-segments' ? 2 : 1)
  syncFootprintLayers(map, 'GCJ02', 1, state)
  for (const [name, src] of sources) expect(src.setData).toHaveBeenCalledTimes(name === 'draft-segments' ? 3 : 2)
})

it('keeps the camera stationary inside the visible area and frames both road endpoints across the date line', () => {
  vi.stubGlobal('document', { querySelector: () => null })
  try {
    const fitBounds = vi.fn()
    const map = { fitBounds, project: ([x, y]: number[]) => ({ x, y }),
      getContainer: () => ({ getBoundingClientRect: () => ({ width: 800, height: 600 }) }) } as unknown as Parameters<typeof showRoadMatch>[0]
    expect(inProfileView(map, 400, 300)).toBe(true)
    expect(inProfileView(map, 10, 300)).toBe(false)
    showRoadMatch(map, 'WGS84', { lon: 179.999, lat: 5 }, { lon: -179.999, lat: 6 })
    const [a, b] = fitBounds.mock.calls[0][0]
    expect(b[0] - a[0]).toBeCloseTo(.002)
    expect([a[1], b[1]]).toEqual([5, 6])
    expect([51, 250, 3450].map(matchLevel)).toEqual(['near', 'warning', 'far'])
  } finally { vi.unstubAllGlobals() }
})
