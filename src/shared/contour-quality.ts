import { VectorTile } from '@mapbox/vector-tile'
import { fromVectorTileJs, type VectorTileFeatureLike } from '@maplibre/vt-pbf'
import { PbfReader } from 'pbf'
import { isValidElevation } from './elevation-quality'

export const lowReliefIntervals = {
  13: [50, 100],
  14: [25, 50],
  15: [25, 25]
}

// Missing zooms inherit the preceding thresholds. The second entry marks index lines.
export function contourIntervalsFor(mode: 'auto' | 200 | 100 | 50) {
  const finest = mode === 'auto' ? 50 : mode
  return {
    10: [200, 200],
    13: [Math.max(100, finest), 200],
    14: [Math.max(100, finest), 200],
    15: [finest, 200]
  }
}

export function contourPlan(z: number, surface: Surface) {
  const normal: Record<number, number[]> = contourIntervalsFor('auto')
  const primary = (normal[z] ?? normal[10])[0]
  const fine = lowReliefIntervals[z as keyof typeof lowReliefIntervals]?.[0]
  const levels = [primary, 200]
  if (!fine) return { levels, primary }
  const step = surface.width / 16
  for (const x of [0, 8, 16]) for (const y of [0, 8, 16]) {
    let low = Infinity, high = -Infinity
    for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) {
      const z = surface.get(Math.floor((x + i) * step), Math.floor((y + j) * step))
      if (!Number.isFinite(z)) continue
      low = Math.min(low, z)
      high = Math.max(high, z)
    }
    if (high - low >= 2 && high - low <= primary * .55) return { levels: [fine, 200], primary }
  }
  return { levels, primary }
}

interface Vertex { x: number; y: number }

interface Surface { width: number; get(x: number, y: number): number }

// Test both sides of an isoline before accepting a clipped piece. Sample on a
// world-aligned 8 px grid with half a tile of context on all four sides.
// Thresholds describe horizontal footprint and relief relative to the line.
function landforms(surface: Surface, extent: number, detail: boolean, interval?: number, primary = interval) {
  const cells = 64, margin = cells / 2, side = 2 * cells + 2
  const heights = new Float32Array(side * side).fill(NaN)
  const labels = new Uint8Array(heights.length)
  const queue = new Uint16Array(heights.length)
  const sample = (i: number) => Math.floor((i - margin - .5) * surface.width / cells)
  for (let y = 1; y < side - 1; y++) {
    for (let x = 1; x < side - 1; x++) heights[y * side + x] = surface.get(sample(x), sample(y))
  }
  const minSpan = detail ? 32 : 24
  const minArea = (minSpan / 2) ** 2
  const offsets = [-1, 1, -side, side]
  return (level: number, secondary = false) => {
    labels.fill(0)
    // Four-way connectivity keeps diagonally touching specks separate.
    // Label each connected region just once for all paths at this height.
    const classify = (start: number) => {
      if (labels[start]) return labels[start]
      if (!Number.isFinite(heights[start])) return 0
      const above = heights[start] > level
      let left = side, right = 0, top = side, bottom = 0
      let count = 1, perimeter = 0, relief = 0
      queue[0] = start
      labels[start] = 1
      for (let n = 0; n < count; n++) {
        const i = queue[n], x = i % side, y = Math.floor(i / side)
        left = Math.min(left, x)
        right = Math.max(right, x)
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
        if (Math.abs(heights[i] - level) >= 2) relief++
        for (const step of offsets) {
          const j = i + step
          if (!Number.isFinite(heights[j]) || (heights[j] > level) !== above) perimeter++
          else if (!labels[j]) {
            labels[j] = 1
            queue[count++] = j
          }
        }
      }
      // Short islands, long slivers, convoluted clusters and sub-metre ripples
      // all lack a sustained slope on at least one side of their outline.
      const substantial = Math.max(right - left, bottom - top) + 1 >= minSpan &&
        count >= minArea && relief * 6 >= minArea && 2 * count >= 3 * perimeter
      const label = substantial ? (above ? 2 : 4) : 1
      for (let n = 0; n < count; n++) labels[queue[n]] = label
      return label
    }
    const cell = (value: number) => Math.floor(value * cells / extent) + margin + 1
    return (path: readonly Vertex[]) => {
      const samples = Math.min(12, path.length)
      let supported = 0, crowded = 0
      if (secondary && primary) {
        const fitsRelief = (p: Vertex) => {
          const ix = cell(Math.round(2 * p.x / extent) * extent / 2)
          const iy = cell(Math.round(2 * p.y / extent) * extent / 2)
          let lo = Infinity, hi = -Infinity
          for (let y = iy - 16; y <= iy + 16; y += 4) for (let x = ix - 16; x <= ix + 16; x += 4) {
            const v = heights[y * side + x]
            if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v) }
          }
          return hi - lo >= 2 && hi - lo <= primary * .55
        }
        // Adjacent tiles share the same world-aligned relief test at a clipped end.
        const first = path[0], last = path[path.length - 1]
        if ((edge(first, extent) && !fitsRelief(first)) || (edge(last, extent) && !fitsRelief(last)) ||
            !fitsRelief(path[path.length >> 1])) return false
      }
      for (let n = 0; n < samples; n++) {
        const p = path[Math.floor((n + .5) * path.length / samples)]
        const index = cell(p.y) * side + cell(p.x)
        let sides = 0
        for (let row = index - side; row <= index + side; row += side) {
          sides |= classify(row - 1) | classify(row) | classify(row + 1)
        }
        if ((sides & 6) === 6) supported++
        // Measure the local elevation change over 32 nominal pixels. Where
        // several intervals are packed together, prefer a coarser index line.
        if (interval && interval > 0) {
          const across = Math.abs(heights[index - 2] - heights[index + 2])
          const along = Math.abs(heights[index - 2 * side] - heights[index + 2 * side])
          const change = Math.hypot(across, along)
          let spacing = !secondary && primary ? primary : interval
          while (Number.isFinite(change) && change >= 2 * spacing) spacing *= 2
          if (level % spacing !== 0) crowded++
        }
      }
      // Decide once per line, never cut individual vertices out of it.
      const a = path[0], b = path[path.length - 1]
      if (!detail && edge(a, extent) && edge(b, extent) && crowded * 3 < samples * 2) {
        const supportedEdge = (p: Vertex) => {
          const border = (n: number) => cell(n <= 0 ? 0 : n >= extent ? extent : n)
          const center = border(p.y) * side + border(p.x)
          let sides = 0
          for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) sides |= classify(center + i * side + j)
          return (sides & 6) === 6
        }
        if (supportedEdge(a) && supportedEdge(b)) return true
      }
      return supported * 2 >= samples && crowded * 3 < samples * 2
    }
  }
}

const edge = ({ x, y }: Vertex, extent: number) =>
  (x <= 0 ? 1 : x >= extent ? 2 : 0) | (y <= 0 ? 4 : y >= extent ? 8 : 0)

// Work in 512 px vector tiles. A path crossing two tile edges can be part
// of a much longer ridge even when very little of it is visible here.
function usefulPath(path: readonly Vertex[], extent: number, detail: boolean, neighbours: readonly Vertex[][],
  sharedDetail: boolean, supported?: (path: readonly Vertex[]) => boolean) {
  if (path.length < 2) return false
  const first = path[0], last = path[path.length - 1]
  const unit = extent / 512
  const a = edge(first, extent), b = edge(last, extent), sharedEdge = a & b
  const endpointSpan = Math.max(Math.abs(first.x - last.x), Math.abs(first.y - last.y))
  const closed = endpointSpan <= unit
  let left = first.x, right = left, top = first.y, bottom = top, area2 = 0
  for (let i = 1; i < path.length; i++) {
    const { x, y } = path[i]
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
    if (closed) area2 += (path[i - 1].x - first.x) * (y - first.y) - (path[i - 1].y - first.y) * (x - first.x)
  }
  const span = Math.max(right - left, bottom - top)
  if (closed) {
    // Reject narrow slivers as well as small summits, even when a loop has many vertices.
    return span >= (detail ? 240 : 160) * unit && Math.abs(area2) >= 2 * ((detail ? 120 : 72) * unit) ** 2 &&
      (!supported || supported(path))
  }
  if (supported) {
    if (!supported(path)) return false
    // A winding line can cross the same tile edge twice within a few pixels.
    // The adjoining landforms distinguish a real bend from a clipped island.
    // Context from the adjoining tiles can validate a short clip of a broad slope.
    if (detail && !a && !b && span < 96 * unit) return false
    if (a && b && (!detail || sharedDetail)) return endpointSpan >= (sharedEdge ? 12 : 4) * unit
  }
  if (a && b && !sharedEdge) return span >= (detail ? 48 : 16) * unit
  if (!sharedEdge) return span >= (detail ? 160 : 48) * unit
  if (detail ? span >= 160 * unit && endpointSpan >= 72 * unit : span >= 96 * unit) return true
  const depth = sharedEdge & 3 ? right - left : bottom - top
  if (endpointSpan >= (detail ? 96 : 48) * unit && depth < endpointSpan * (detail ? .65 : .5)) return true
  // A long contour winding along a seam may enter this tile for just a few pixels.
  // Only keep a short, shallow arc next to another long crossing at this height.
  if (endpointSpan < 20 * unit || 4 * depth > endpointSpan) return false
  const nearby = (p: Vertex) => (edge(p, extent) & sharedEdge) &&
    [first, last].some(q => Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y)) <= 32 * unit)
  return neighbours.some(other => {
    const start = other[0], end = other[other.length - 1]
    return other.length > 1 && Math.max(Math.abs(start.x - end.x), Math.abs(start.y - end.y)) >= 64 * unit &&
      (nearby(start) || nearby(end))
  })
}

// maplibre-contour packs every line at the same elevation into one feature.
// Filter its individual paths so labels and strokes share the exact same geometry.
export function filterContourTile(data: ArrayBuffer, detail = false, surface?: Surface, interval?: number, primary = interval): ArrayBuffer {
  if (!data.byteLength) return data
  const tile = new VectorTile(new PbfReader(new Uint8Array(data)))
  const layer = tile.layers.contours
  if (!layer?.length) return new ArrayBuffer(0)
  const atLevel = surface && landforms(surface, layer.extent, detail, interval, primary)
  let changed = false
  const features: VectorTileFeatureLike[] = []
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i)
    if (!isValidElevation(f.properties.ele)) {
      changed = true
      continue
    }
    const paths = f.loadGeometry()
    const secondary = !!primary && primary !== interval && f.properties.ele % primary !== 0
    const supported = atLevel?.(f.properties.ele, secondary)
    const kept = paths.filter(path => usefulPath(path, layer.extent, detail || secondary, paths, secondary, supported))
    changed ||= kept.length !== paths.length
    if (kept.length) features.push({
      id: f.id, type: f.type, extent: f.extent, properties: f.properties, loadGeometry: () => kept
    })
  }
  if (!changed) return data
  if (!features.length) return new ArrayBuffer(0)
  return fromVectorTileJs({ layers: { contours: {
    name: layer.name, version: layer.version, extent: layer.extent,
    length: features.length, feature: i => features[i]
  } } }).slice().buffer
}
