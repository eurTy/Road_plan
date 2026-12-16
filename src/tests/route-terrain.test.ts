import { describe, expect, it, vi } from 'vitest'
import { terrainProfile } from '../renderer/src/components/route-terrain'
import { sampleRouteElevation } from '../renderer/src/components/elevation-profile'
import { selectTerrainLegs } from '../renderer/src/store/useAppStore'
import { measureCompletedRoutes, normalizeRouteElevations } from '../shared/route-measurements'
import type { Coord, PrivacyZone, ProjectStatePayload, RouteLeg } from '../shared/types'

const signal = new AbortController().signal
const tile = (z: number) => new Float32Array(256 * 256).fill(z)
function mixed(): RouteLeg {
  const coordinates: Coord[] = [[.001, -.005, 7], [.002, -.005, 10], [.003, -.005], [.004, -.005], [.005, -.005, 9]]
  return { id: 'test', fromIndex: 0, toIndex: 1, mode: 'cycle-main', coordinates, distanceM: 445,
    ascentM: 3, descentM: 0, parts: [
      { source: 'local-brouter', startIndex: 0, endIndex: 1 },
      { source: 'amap-cycling', startIndex: 1, endIndex: 4 }
    ] }
}

describe('terrain profile after road edits', () => {
  it('samples a mixed provider section once per tile, without overwriting elevations, road risks or exports', async () => {
    const legs = [mixed()], original = structuredClone(legs)
    const read = vi.fn(async () => tile(14))
    const view = (await terrainProfile(legs, [], [], read, signal))!
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith('dem-shared://12/2048/2048', signal)
    const z = view[0].coordinates.map(c => c[2])
    expect(z.slice(0, 2)).toEqual([7, 10])
    expect(z.slice(2, -1).every(h => h === 14)).toBe(true)
    expect(z.at(-1)).toBe(9)
    expect(view[0].parts?.at(-1)?.endIndex).toBe(z.length - 1)
    expect(measureCompletedRoutes(view)).toMatchObject({ ascentM: 7, descentM: 5, partialElevation: false })
    const chart = sampleRouteElevation(view, 600, 445, [], normalizeRouteElevations(legs))
    expect(chart.filter(s => s?.terrain)).toHaveLength(z.length - 3)
    expect(chart.filter(s => s?.terrain).every(s => s?.ele === 14 && s.gradePct === null)).toBe(true)
    expect(measureCompletedRoutes(legs)).toMatchObject({ ascentM: 3, descentM: 0, partialElevation: true })
    expect(legs).toEqual(original)
  })

  it('supports all-2D legs and interpolates valid negative DEM heights at pixel centres', async () => {
    const step = 360 / (4096 * 256)
    const l = mixed()
    l.coordinates = [[step, 0], [step * 2, 0]]
    l.parts = [{ source: 'amap-cycling', startIndex: 0, endIndex: 1 }]
    const data = tile(-12)
    data[0] = data[255 * 256] = -10
    const view = await terrainProfile([l], [], [], async () => data, signal)
    expect(view![0].coordinates.map(c => c[2])).toEqual([-11, -12])
  })

  it('blends four neighbouring tiles at a seam and refuses incomplete samples', async () => {
    const l = mixed()
    l.coordinates = [[0, 0], [0.0001, 0, 20]]
    l.parts = [{ source: 'amap-cycling', startIndex: 0, endIndex: 1 }]
    const read = vi.fn(async (url: string) => {
      const [x, y] = url.split('/').slice(-2).map(Number)
      return tile((x - 2047) * 8 + (y - 2047) * 4)
    })
    const view = await terrainProfile([l], [], [], read, signal)
    expect(read).toHaveBeenCalledTimes(4)
    expect(view![0].coordinates[0][2]).toBeCloseTo(6)
    read.mockRejectedValueOnce(new Error('tile unavailable'))
    expect(await terrainProfile([l], [], [], read, signal)).toBeUndefined()
  })

  it('skips ferries, flagged structures, previews, incomplete legs and graph-only gaps', async () => {
    const read = vi.fn(async () => tile(15))
    const variants = [{ ferry: { bicycle: 'allowed' as const } }, { gradeUnknown: true as const },
      { gradeCorrected: true as const }, { source: 'local-brouter' as const }]
    const legs = variants.map(flags => {
      const leg = mixed()
      Object.assign(leg.parts![1], flags)
      return leg
    })
    legs.push({ ...mixed(), isPending: true }, { ...mixed(), mode: 'transfer' })
    expect(await terrainProfile(legs, [], [], read, signal)).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
  })

  it('fails closed on unreadable privacy settings, private stops and tiles touching protected zones', async () => {
    const read = vi.fn(async () => tile(15))
    const zone = { enabled: true, shapeType: 'circle', coordinates: [[.05, -.05]], radiusM: 10 } as PrivacyZone
    await terrainProfile([mixed()], [], undefined, read, signal)
    await terrainProfile([mixed()], [], [zone], read, signal)
    await terrainProfile([{ ...mixed(), viaCoords: [[.05, -.05]] }], [], [zone], read, signal)
    expect(read).not.toHaveBeenCalled()
  })

  it('limits a private waypoint to affected legs without requesting the protected tile', async () => {
    const zone = { enabled: true, shapeType: 'circle', coordinates: [[.5, -.05]], radiusM: 10 } as PrivacyZone
    const read = vi.fn(async () => tile(15))
    const privateLeg: RouteLeg = { ...mixed(), viaCoords: [[.5, -.05]] }
    const view = await terrainProfile([privateLeg, mixed()], [], [zone], read, signal)
    expect(view![0]).toBe(privateLeg)
    expect(view![1].coordinates[2][2]).toBeCloseTo(15)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith('dem-shared://12/2048/2048', signal)
  })

  it('keeps the original gap on errors or no-data and ignores stale results after a new drag', async () => {
    const legs = [mixed()], c = new AbortController()
    expect(await terrainProfile(legs, [], [], async () => { throw Error() }, signal)).toBeUndefined()
    expect(await terrainProfile(legs, [], [], async () => tile(-8192), signal)).toBeUndefined()
    expect(await terrainProfile(legs, [], [], async () => { c.abort(); return tile(20) }, c.signal)).toBeUndefined()
    const zones: PrivacyZone[] = []
    const result = { source: legs, zones, legs: [mixed()] }
    const state = { legs, project: { privacyZones: zones } as ProjectStatePayload, terrainProfile: result }
    expect(selectTerrainLegs(state)).toBe(result.legs)
    expect(selectTerrainLegs({ ...state, legs: [mixed()] })).toBeUndefined()
    expect(selectTerrainLegs({ ...state, project: null })).toBeUndefined()
  })
})
