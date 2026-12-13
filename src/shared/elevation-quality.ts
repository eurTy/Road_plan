import type { Coord } from './types'
import { fastHaversineMeters } from './geodesic'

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
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2]! + (b[2]! - a[2]!) * t]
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

export function cleanElevations(coords: readonly Coord[], unknown?: GradeEdges,
  protectedEdges = unknown?.protectedEdges, d = alongTrack(coords)): Coord[] {
  let line = coords as Coord[]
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
    // Search both shoulders of a short excursion. A steep edge alone is never grounds for removal.
    for (let i = start + 1; i < end; i++) {
      const z = line[i][2]!
      if (z === undefined || line[i - 1][2] === undefined) continue
      const sign = Math.sign(z - line[i - 1][2]!)
      if (!sign || sign * (line[i + 1][2]! - z) > 0) continue
      const shoulder = (step: number) => {
        let best = i
        for (let j = i + step; j >= start && j <= end && Math.abs(d[j] - d[i]) <= 400; j += step) {
          const h = line[j][2]
          if (h === undefined) break
          const change = sign * (line[best][2]! - h)
          if (change < -2) break
          if (sign * (z - line[best][2]!) >= 18 && change <= .05 * Math.abs(d[j] - d[best])) break
          if (change > 0) best = j
        }
        return best
      }
      const a = shoulder(-1), b = shoulder(1)
      if (b - a < 3 || a === i || b === i) continue
      const left = line[a][2]!, right = line[b][2]!
      const prominence = Math.min(sign * (z - left), sign * (z - right))
      if (prominence < 18 || Math.abs(left - right) > Math.max(6, .35 * prominence) ||
          !extremeSlope(line, d, a, b)) continue
      for (let j = a + 1; j < b; j++) replace(j)
      i = b
    }
  }
  return line
}
