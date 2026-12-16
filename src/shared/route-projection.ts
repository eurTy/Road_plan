import type { Coord } from './types'
import { fastHaversineMeters, DEG_TO_RAD, longitudeAt, wrapLongitude } from './geodesic'

const BLOCK = 64
const indexes = new WeakMap<Coord[], Float64Array>()
const length = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])

function blocks(line: Coord[]) {
  const hit = indexes.get(line)
  if (hit) return hit
  const data = new Float64Array(Math.ceil((line.length - 1) / BLOCK) * 5)
  let prefix = 0
  for (let j = 0, start = 0; j < data.length; j += 5, start += BLOCK) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    data[j + 4] = prefix
    for (let i = start; i <= Math.min(start + BLOCK, line.length - 1); i++) {
      const [x, y] = line[i]
      x0 = Math.min(x0, x)
      x1 = Math.max(x1, x)
      y0 = Math.min(y0, y)
      y1 = Math.max(y1, y)
      if (i > start) prefix += length(line[i - 1], line[i])
    }
    data[j] = x0
    data[j + 1] = y0
    data[j + 2] = x1
    data[j + 3] = y1
  }
  indexes.set(line, data)
  return data
}

export function projectLine(line: Coord[], lon: number, lat: number, start = 0, end = line.length - 1, preferredM?: number) {
  let best = Infinity, distanceM = 0, snappedLon = lon, snappedLat = lat, segmentEndIndex = 0, fraction = 0
  const cos = Math.max(0.1, Math.cos(lat * DEG_TO_RAD))
  const scan = (lo: number, hi: number, offset: number) => {
    for (let i = lo + 1; i <= hi; i++) {
      const a = line[i - 1], b = line[i]
      const dx = wrapLongitude(b[0] - a[0]) * cos, dy = b[1] - a[1]
      const sq = dx * dx + dy * dy
      if (!sq) continue
      const px = wrapLongitude(lon - a[0]) * cos, py = lat - a[1]
      const t = Math.max(0, Math.min(1, (px * dx + py * dy) / sq))
      const x = longitudeAt(a[0], b[0], t), y = a[1] + t * dy
      const gap = (wrapLongitude(lon - x) * cos) ** 2 + (lat - y) ** 2
      const meters = length(a, b), along = offset + meters * t
      const tied = preferredM !== undefined && Math.abs(gap - best) <= 1e-18
      if (tied ? Math.abs(along - preferredM!) < Math.abs(distanceM - preferredM!) :
          gap < best || gap === best && i < segmentEndIndex) {
        best = gap
        distanceM = along
        snappedLon = x
        snappedLat = y
        segmentEndIndex = i
        fraction = t
      }
      offset += meters
    }
    return offset
  }
  if (end - start <= BLOCK * 2) {
    scan(start, end, 0)
  } else {
    const data = blocks(line)
    const first = Math.floor(start / BLOCK) * 5, limit = Math.ceil(end / BLOCK) * 5
    let origin = data[first + 4]
    for (let i = first / 5 * BLOCK; i < start; i++) origin += length(line[i], line[i + 1])
    const gap = (i: number) => {
      const a = data[i], b = data[i + 2]
      const dx = b - a > 180 || (lon >= a && lon <= b) ? 0 :
        Math.min(Math.abs(wrapLongitude(a - lon)), Math.abs(wrapLongitude(b - lon))) * cos
      const dy = Math.max(data[i + 1] - lat, 0, lat - data[i + 3])
      return dx * dx + dy * dy
    }
    let near = Infinity, at = first
    for (let i = first; i < limit; i += 5) {
      const d = gap(i)
      if (d < near) { near = d; at = i }
    }
    const visit = (i: number) => {
      const lo = i / 5 * BLOCK
      scan(Math.max(start, lo), Math.min(lo + BLOCK, end), i === first ? 0 : data[i + 4] - origin)
    }
    visit(at)
    for (let i = first; i < limit; i += 5) if (i !== at && gap(i) <= best + 1e-18) visit(i)
  }
  return { distanceM, snappedLon, snappedLat, segmentEndIndex, fraction, gap: best }
}
