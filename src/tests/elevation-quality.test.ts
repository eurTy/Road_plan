import { describe, expect, it } from 'vitest'
import { cleanElevations, isValidElevation } from '../shared/elevation-quality'
import { computeElevationStats, computeGeodesicLengthMeters, detectSteepGradeRisks, sampleElevationProfile, unknownGradeEdges } from '../shared/geo'
import { measureCompletedRoutes, measuredRiskSpan, normalizeRouteElevations } from '../shared/route-measurements'
import type { Coord, RouteLeg } from '../shared/types'

const at = (m: number, z: number): Coord => [m * 180 / (6371008.8 * Math.PI), 0, z]
const series = (values: number[], step = 50) => values.map((z, i) => at(i * step, z))

it('clips an extreme window at the crossing without losing the adjacent sustained slope in either direction', () => {
  const line = [at(0, 0), at(185, 16.65), at(285, 56.65), at(385, 96.65)]
  const up = detectSteepGradeRisks(line), down = detectSteepGradeRisks([...line].reverse())
  expect(up).toHaveLength(1)
  expect(up[0].distanceM).toBeGreaterThan(200)
  expect(up[0].maxGradePct).toBe(35)
  expect(down[0].distanceM).toBe(up[0].distanceM)
  expect(down[0].averageGradePct).toBe(up[0].averageGradePct)
  expect(detectSteepGradeRisks(series([0, 20, 40, 60, 80, 100]))).toEqual([])
})
const leg = (coordinates: Coord[], index = 0): RouteLeg => ({
  id: String(index), mode: 'cycle-main', fromIndex: index, toIndex: index + 1, coordinates,
  distanceM: Math.round(computeGeodesicLengthMeters(coordinates)), ascentM: 999, descentM: 999
})

describe('elevation observations and quality boundaries', () => {
  it('leaves 2D heights absent and breaks the profile at all no-data values', () => {
    for (const value of [undefined, null, NaN, Infinity, -Infinity, -32768, -12345, -8192, -451, 9001]) {
      expect(isValidElevation(value)).toBe(false)
      const coords = series([20, value as number, 50])
      expect(cleanElevations(coords)[1]).toHaveLength(2)
      const { ascentM, descentM, samples } = computeElevationStats(coords)
      expect([ascentM, descentM]).toEqual([0, 0])
      expect(samples[1].ele).toBeNaN()
      expect(samples[2].gradePct).toBeNull()
    }
    expect(measureCompletedRoutes([leg([[10, 10], [10.01, 10]])])).toMatchObject({ profiles: [], partialElevation: true })
  })

  it('retains sea level, the Turpan basin, and high passes', () => {
    const line = series([-450, -154, -6, -1, 0, 7800, 9000], 3000)
    expect(cleanElevations(line)).toEqual(line)
    expect(sampleElevationProfile(line).map(p => p.ele)).toEqual([-450, -154, -6, -1, 0, 7800, 9000])
  })

  it('interpolates a single spike by distance, including a repeated position, without editing the input', () => {
    const line = [at(0, 10), at(25, 60), at(100, 14)]
    expect(cleanElevations(line)[1][2]).toBeCloseTo(11)
    expect(line[1][2]).toBe(60)
    expect(cleanElevations([at(0, 9), at(0, 20), at(40, 10)])[1][2]).toBe(9)
    expect(cleanElevations(line, new Set([1]))).toEqual(line)
  })

  it.each([1, -1])('leaves a gap at a fast excursion of sign %i and preserves its shoulders', sign => {
    const line = series([0, 0, 15, 34, 40, 25, 2, 2].map(x => 10 + x * sign))
    const cleaned = cleanElevations(line)
    expect(cleaned.map(p => p[2])).toEqual([10, 10, undefined, undefined, undefined, undefined, 10 + 2 * sign, 10 + 2 * sign])
    expect(cleanElevations(cleaned)).toEqual(cleaned)
    expect(measureCompletedRoutes([leg(line)])).toMatchObject({ partialElevation: true, ascentM: 0, descentM: 0 })
    const protectedEdges = unknownGradeEdges([{ startIndex: 2, endIndex: 5, gradeCorrected: true, source: 'local-brouter' }])
    expect(cleanElevations(line, protectedEdges)).toEqual(line)
  })

  it('keeps sustained climbs, smooth rolling hills and switchbacks with distinct heights', () => {
    for (const pct of [8, 10, 15]) {
      const line = series(Array.from({ length: 21 }, (_, i) => i * pct / 2))
      expect(computeElevationStats(line)).toMatchObject({ ascentM: pct * 10, descentM: 0 })
      expect(detectSteepGradeRisks(line)[0]).toMatchObject({ distanceM: 1000, averageGradePct: pct })
      const hill = line.map((c, i) => at(i * 50, i <= 10 ? c[2]! : line[20 - i][2]!))
      expect(cleanElevations(hill)).toEqual(hill)
      expect(computeElevationStats(hill)).toMatchObject({ ascentM: pct * 5, descentM: pct * 5 })
      const bend = line.map((c, i) => i <= 10 ? c : [line[20 - i][0], 0.00004, c[2]!] as Coord)
      expect(cleanElevations(bend)).toEqual(bend)
      expect(computeElevationStats(bend).ascentM).toBe(pct * 10)
    }
    const noReturn = series([0, 15, 35, 48, 45, 45, 45])
    expect(cleanElevations(noReturn)).toEqual(noReturn)
  })

  // Only distances and heights from the regression, translated to a synthetic line.
  const ridge = [at(0, 511.5), at(83.8, 526), at(605.2, 598.5), at(882, 611.75),
    at(1223.9, 513.25), at(1260.5, 506), at(1450.2, 488.75)]

  it.each([1, -1])('rejects the unsupported 568 m anomaly in both travel directions, sign %i', sign => {
    const line = ridge.map(([x, y, z]) => [x, y, 500 + (z! - 500) * sign] as Coord)
    for (const input of [line, line.slice().reverse()]) {
      const cleaned = cleanElevations(input)
      expect(cleaned.map(p => p.slice(0, 2))).toEqual(input.map(p => p.slice(0, 2)))
      expect(cleaned.slice(1, -1).every(p => p.length === 2)).toBe(true)
      expect(cleanElevations(cleaned)).toEqual(cleaned)
      expect(detectSteepGradeRisks(input)).toEqual([])
      expect(measureCompletedRoutes([leg(input.slice(0, 4)), leg(input.slice(3), 1)]))
        .toMatchObject({ partialElevation: true, ascentM: 0, descentM: 0 })
    }
  })

  it('keeps elevation endpoints but does not multiply a single edge into independent steep windows', () => {
    const line = ridge.slice(3)
    const stats = computeElevationStats(line)
    expect(stats.descentM).toBe(123)
    expect(stats.samples[1]).toMatchObject({ gradePct: null, ele: 513.25 })
    expect(detectSteepGradeRisks(line)).toMatchObject([{ averageGradePct: 10.8, distanceM: 226 }])
    expect(measureCompletedRoutes([leg(line)]).profiles.map(part => part.length)).toEqual([1, 3])
    expect(cleanElevations(line)).toEqual(line)
    const corrected = unknownGradeEdges([{ startIndex: 3, endIndex: 4, gradeCorrected: true, source: 'local-brouter' }])
    expect(cleanElevations(ridge, corrected)).toEqual(ridge)
    expect(sampleElevationProfile(ridge, corrected)[4].gradePct).toBeCloseTo(-28.81, 1)
    expect(cleanElevations(ridge, new Set([4]))).toEqual(ridge)
  })

  it('preserves an independently supported ramp when the other side is sparse', () => {
    for (const span of [199.9, 200.1]) {
      const lone = [at(0, 0), at(span, span * .216)]
      expect(detectSteepGradeRisks(lone)).toEqual([])
      expect(detectSteepGradeRisks([...lone, at(span + 40, (span + 40) * .216)]))
        .toMatchObject([{ averageGradePct: 21.6, distanceM: 240 }])
    }
    const hill = [at(0, 0), at(150, 32.4), at(300, 64.8), at(600, 0)]
    expect(cleanElevations(hill)).toEqual(hill)
    expect(detectSteepGradeRisks(hill)).toMatchObject([{ averageGradePct: 21.6, distanceM: 300 }])
  })

  it('retains switchbacks, dense 21.6% ramps, and sparse steep ramps with supporting observations', () => {
    const bend = ridge.map(([x, y, z], i) => i <= 3 ? ridge[i] : [2 * ridge[3][0] - x, y + .00015, z] as Coord)
    expect(cleanElevations(bend)).toEqual(bend)
    const dense = series(Array.from({ length: 13 }, (_, i) => i * 10.8))
    const corroborated = [at(0, 0), at(300, 64.8), at(400, 86.4), at(600, 129.6)]
    for (const line of [dense, corroborated]) {
      expect(detectSteepGradeRisks(line)[0]).toMatchObject({ averageGradePct: 21.6, distanceM: 600 })
      expect(detectSteepGradeRisks(line.slice().reverse())[0].label).toBe('陡下坡 21.6% · 600 m')
    }
  })

  it('removes the short urban DEM crest in the 15-point Beichen Road regression without flattening the road', () => {
    const line: Coord[] = [
      [113.575523,22.567438,8.25],[113.576005,22.567995,9.75],[113.576503,22.568019,18.25],
      [113.576673,22.567999,21.5],[113.576831,22.567957,27.25],[113.577207,22.567814,42],
      [113.577608,22.56764,57.5],[113.578237,22.567336,59.5],[113.578543,22.567148,43.5],
      [113.578952,22.566856,18.25],[113.578624,22.56658,17],[113.578283,22.566275,17],
      [113.577632,22.56556,14],[113.577513,22.565419,13.25],[113.575469,22.563081,3]
    ]
    expect(cleanElevations(line).slice(2, 9).every(p => p.length === 2)).toBe(true)
    expect(detectSteepGradeRisks(line)).toEqual([])
    expect(computeElevationStats(line)).toMatchObject({ ascentM: 0, descentM: 15 })
    const stale = { ...leg(line), risks: [{ kind: 'steep' as const, coordinates: line.slice(6, 12), distanceM: 258, label: '18%' }] }
    expect(normalizeRouteElevations([stale])[0].risks).toEqual([])
    expect(stale.coordinates[7][2]).toBe(59.5)
  })
})

describe('distance based grade and cross-leg measurement', () => {
  it('uses the actual trailing 50 m, not the last short edge', () => {
    const samples = sampleElevationProfile([at(0, 0), at(48, 0), at(50, 1)])
    expect(samples[2].gradePct).toBeCloseTo(2)
  })

  it('keeps the threshold independent of the origin, vertex density and heading', () => {
    const slope = [at(0, 50), at(100, 35), at(200, 25), at(300, 15)]
    for (const offset of [0, 3, 49, 91, 238]) {
      const line = [at(-offset, 50), ...slope, at(310, 15), at(457, 15)]
      const risks = detectSteepGradeRisks(line)
      expect(risks).toHaveLength(1)
      expect(risks[0]).toMatchObject({ label: '陡下坡 11.7% · 300 m', maxGradePct: 15, elevationChangeM: -35 })
      expect(detectSteepGradeRisks(line.slice().reverse())[0].label).toBe('陡上坡 11.7% · 300 m')
    }
    expect(detectSteepGradeRisks([slope[0], at(45, 43.25), ...slope.slice(1)])[0].averageGradePct).toBe(11.7)
  })

  it('de-duplicates a continuous risk split by a waypoint and never crosses a marked grade gap', () => {
    const line = series([0, 6, 12, 18, 24, 30, 36])
    const split = [leg(line.slice(0, 4)), leg(line.slice(3), 1)]
    const clean = normalizeRouteElevations(split)
    expect(clean.flatMap(l => l.risks)).toEqual(detectSteepGradeRisks(line))
    const focus = { legIndex: 0, startDistM: 0, endDistM: 300 }
    expect(measuredRiskSpan(focus, measureCompletedRoutes(split))).toEqual(focus)
    split[1] = { ...split[1], parts: [{ startIndex: 0, endIndex: 1, gradeUnknown: true, source: 'local-brouter' },
      { startIndex: 1, endIndex: 3, source: 'local-brouter' }] }
    const gap = split.slice()
    expect(normalizeRouteElevations(gap).flatMap(l => l.risks)).toEqual([])
    expect(measureCompletedRoutes(gap)).toMatchObject({ ascentM: 30, partialElevation: true })
  })

  it('applies the 1.5 m threshold before allocating ascent across a >250 km merge', () => {
    const line = series([0, 1, 2, 3, 2, 1], 70000)
    const split = [leg(line.slice(0, 2)), leg(line.slice(1, 4), 1), leg(line.slice(3), 2)]
    const merged = [{ ...leg(line), mergedBreaks: [1, 3], viaCoords: [line[1].slice(0, 2), line[3].slice(0, 2)] as [number, number][] }]
    for (const legs of [split, merged]) {
      const m = measureCompletedRoutes(legs)
      expect(m).toMatchObject({ ascentM: 3, descentM: 2, distanceM: 350000 })
      expect(m.legs.reduce((sum, l) => sum + l.ascentM, 0)).toEqual(3)
    }
  })
})
