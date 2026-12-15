import type { Coord } from './types'
import { fastHaversineMeters, longitudeAt } from './geodesic'

export type GradeEdges = ReadonlySet<number> & { protectedEdges?: ReadonlySet<number> }

export function isValidElevation(value: unknown): value is number {
  // Includes sea level and real basins. All known BRouter no-data codes lie outside these bounds.
  return typeof value === 'number' && Number.isFinite(value) && value >= -450 && value <= 9000
}

export function alongTrack(line: readonly Coord[]) {
  const d = new Float64Array(line.length)
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i]
    d[i] = d[i - 1] + fastHaversineMeters(a[0], a[1], b[0], b[1])
  }
  return d
}

export function *elevationRuns(line: readonly Coord[], edges?: ReadonlySet<number>) {
  let start = -1
  for (let i = 0; i <= line.length; i++) {
    const valid = line[i]?.[2] !== undefined
    if (start >= 0 && (!valid || edges?.has(i))) {
      yield { start, end: i - 1 }
      start = -1
    }
    if (start < 0 && valid) start = i
  }
}

export function pointAtDistance(line: readonly Coord[], d: Float64Array, start: number, end: number, at: number): Coord {
  if (at <= d[start]) return line[start]
  if (at >= d[end]) return line[end]
  while (end - start > 1) {
    const mid = (start + end) >>> 1
    if (d[mid] < at) start = mid
    else end = mid
  }
  if (d[end] === at) return line[end]
  const a = line[start], b = line[end], t = (at - d[start]) / (d[end] - d[start])
  return [longitudeAt(a[0], b[0], t), a[1] + (b[1] - a[1]) * t, a[2]! + (b[2]! - a[2]!) * t]
}

function extremeSlope(line: readonly Coord[], d: Float64Array, a: number, b: number) {
  for (let i = a; i <= b; i++) {
    const z = line[i][2]!
    if (i > a) {
      const change = Math.abs(z - line[i - 1][2]!)
      if (change >= 6 && change > .35 * (d[i] - d[i - 1])) return true
    }
    for (const width of [50, 100]) {
      for (const x of [d[i] - width, d[i] + width]) {
        if (x < d[a] || x > d[b]) continue
        if (Math.abs(pointAtDistance(line, d, a, b, x)[2]! - z) > width * .30) return true
      }
    }
  }
  return false
}

// Several windows inside a long edge still represent only two observations.
// Look for independent support on either side before trusting an extreme grade.
function unsupportedGrade(line: readonly Coord[], d: Float64Array, i: number, start: number, end: number) {
  const length = d[i] - d[i - 1]
  if (Math.round(length) < 200) return false
  const slope = (line[i][2]! - line[i - 1][2]!) / length
  if (Math.abs(slope) <= .20) return false
  for (const step of [-1, 1]) {
    const anchor = step < 0 ? i - 1 : i
    for (let j = anchor + step; j >= start && j <= end; j += step) {
      const span = d[j] - d[anchor]
      const change = line[j][2]! - line[anchor][2]!
      if (Math.abs(span) < 20 || (Math.abs(span) < 50 && Math.abs(change) < 5)) continue
      const ratio = change / span / slope
      if (ratio >= .75 && ratio <= 1 / .75) return false
      break
    }
  }
  return true
}

function sparseExcursion(line: readonly Coord[], d: Float64Array, a: number, peak: number, b: number,
  unsupported: ReadonlySet<number>) {
  const [x, y] = line[a], [u, v] = line[b]
  if (fastHaversineMeters(x, y, u, v) < .9 * (d[b] - d[a])) return false
  let sparseLeft = 0, sparseRight = 0, dominant = false
  let leftError = 0, rightError = 0
  for (let j = a + 1; j <= b; j++) {
    const anchor = j <= peak ? a : b
    const relief = line[peak][2]! - line[anchor][2]!
    const expected = line[anchor][2]! + relief * (d[j] - d[anchor]) / (d[peak] - d[anchor])
    const error = Math.abs((line[j][2]! - expected) / relief)
    if (j <= peak) leftError = Math.max(leftError, error)
    else rightError = Math.max(rightError, error)
    const span = d[j] - d[j - 1]
    if (span < 100) continue
    if (j <= peak) sparseLeft += span
    else sparseRight += span
    if (unsupported.has(j) && Math.abs(line[j][2]! - line[j - 1][2]!) >= .6 * Math.abs(relief)) dominant = true
  }
  // Never erase a regular ramp on either side just because the opposite
  // side has poor coverage. Require inconsistent observations on both sides.
  return dominant && Math.min(leftError, rightError) > .1 &&
    sparseLeft >= .5 * (d[peak] - d[a]) && sparseRight >= .5 * (d[b] - d[peak])
}

export function assessElevations(coords: readonly Coord[], unknown?: GradeEdges,
  protectedEdges = unknown?.protectedEdges, d = alongTrack(coords)) {
  let line = coords as Coord[]
  let unsupported: Set<number> | undefined
  function replace(i: number, z?: number) {
    if (line === coords) line = coords.slice()
    const [lon, lat] = coords[i]
    line[i] = z === undefined ? [lon, lat] : [lon, lat, z]
  }
  for (let i = 0; i < coords.length; i++) {
    if (coords[i].length > 2 && !isValidElevation(coords[i][2])) replace(i)
  }
  const barrier = protectedEdges?.size ? new Set([...(unknown ?? []), ...protectedEdges]) : unknown
  for (const { start, end } of elevationRuns(line, barrier)) {
    // Only repair an isolated out-and-back spike bounded by two consistent observations.
    for (let i = start + 1; i < end; i++) {
      const left = d[i] - d[i - 1], right = d[i + 1] - d[i]
      if (Math.max(left, right) > 150) continue
      const a = line[i - 1][2]!, b = line[i + 1][2]!, z = line[i][2]!
      const jump = Math.min(Math.abs(z - a), Math.abs(z - b))
      if ((z - a) * (z - b) <= 0 || Math.abs(a - b) > Math.max(1.5, .15 * (left + right))) continue
      if ((jump >= 6 && Math.abs(z - a) > .35 * left && Math.abs(z - b) > .35 * right) ||
          (Math.min(left, right) < 3 && jump > 2 && jump > Math.abs(b - a))) {
        replace(i, left + right > 0 ? a + (b - a) * left / (left + right) : a)
      }
    }
    for (let i = start + 1; i <= end; i++) {
      if (!unsupportedGrade(line, d, i, start, end)) continue
      unsupported ??= new Set<number>()
      unsupported.add(i)
    }
    // An uncorroborated edge by itself only breaks grade windows. Discard heights
    // only for a return to the same baseline with independent evidence of a spike.
    for (let i = start + 1; i < end; i++) {
      const z = line[i][2]!
      if (z === undefined || line[i - 1][2] === undefined) continue
      const sign = Math.sign(z - line[i - 1][2]!)
      if (!sign || sign * (line[i + 1][2]! - z) > 0) continue
      const shoulder = (step: number, span: number) => {
        let best = i
        for (let j = i + step; j >= start && j <= end && Math.abs(d[j] - d[i]) <= span; j += step) {
          const h = line[j][2]
          if (h === undefined) break
          const change = sign * (line[best][2]! - h)
          if (change < -2) break
          if (sign * (z - line[best][2]!) >= 18 && change <= .05 * Math.abs(d[j] - d[best])) break
          if (change > 0) best = j
        }
        return best
      }
      const excursion = (a: number, b: number, wide: boolean) => {
        if (b - a < 3 || a === i || b === i) return false
        const left = line[a][2]!, right = line[b][2]!
        const prominence = Math.min(sign * (z - left), sign * (z - right))
        if (prominence < (wide ? 40 : 18) || Math.abs(left - right) > Math.max(6, .35 * prominence)) return false
        return wide ? sparseExcursion(line, d, a, i, b, unsupported!) : extremeSlope(line, d, a, b)
      }
      let a = shoulder(-1, 400), b = shoulder(1, 400)
      if (!excursion(a, b, false)) {
        // Pay for the wider shoulder search only at an unsupported edge.
        if (!unsupported?.has(i) && !unsupported?.has(i + 1)) continue
        a = shoulder(-1, 1500)
        b = shoulder(1, 1500)
        if (!excursion(a, b, true)) continue
      }
      for (let j = a + 1; j < b; j++) replace(j)
      i = b
    }
  }
  if (unsupported && unknown) for (const edge of unknown) unsupported.add(edge)
  return { line, d, unknown, gradeGaps: unsupported ?? unknown }
}

export function cleanElevations(coords: readonly Coord[], unknown?: GradeEdges,
  protectedEdges = unknown?.protectedEdges, d = alongTrack(coords)): Coord[] {
  return assessElevations(coords, unknown, protectedEdges, d).line
}
