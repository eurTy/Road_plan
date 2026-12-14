import { isValidElevation } from './elevation-quality'

export const MAX_SHADE_SPACING_M = 24

// Ground resolution of one Terrarium sample, in metres, at the centre of a 256 px tile.
export function terrainResolution(z: number, y: number) {
  const tiles = 2 ** z
  return 40075016.69 / (256 * tiles * Math.cosh(Math.PI * (1 - 2 * (y + .5) / tiles)))
}

// A coarse water/land mask produces right-angled steps in otherwise gentle
// surfaces. Smooth the *lighting* around those steps, never the terrain mesh.
export function terrainLighting(
  h: Float32Array, width: number, spacing: number, neighbour?: (x: number, y: number) => number
): Float32Array {
  if (spacing > MAX_SHADE_SPACING_M) return h
  const sigma = Math.min(4, Math.max(1, 13 / spacing))
  const radius = Math.ceil(sigma * 2.5)
  if (!neighbour) return lightSteps(h, width, spacing, sigma, radius)

  // Include the filter radius and two samples for edge detection. The two
  // sides of a tile boundary must see the same profile to avoid a dark seam.
  const pad = radius + 2
  const height = h.length / width, stride = width + 2 * pad
  const padded = new Float32Array(stride * (height + 2 * pad))
  for (let y = -pad; y < height + pad; y++) {
    const row = (y + pad) * stride + pad
    const inside = y >= 0 && y < height
    if (inside) padded.set(h.subarray(y * width, (y + 1) * width), row)
    for (let x = -pad; x < width + pad; x++) {
      if (inside && x >= 0 && x < width) continue
      const v = neighbour(x, y)
      padded[row + x] = Number.isFinite(v) ? v :
        h[Math.max(0, Math.min(height - 1, y)) * width + Math.max(0, Math.min(width - 1, x))]
    }
  }
  const shaded = lightSteps(padded, stride, spacing, sigma, radius)
  if (shaded === padded) return h
  const result = new Float32Array(h.length)
  for (let y = 0; y < height; y++) {
    const row = (y + pad) * stride + pad
    result.set(shaded.subarray(row, row + width), y * width)
  }
  return result
}

function lightSteps(h: Float32Array, width: number, spacing: number, sigma: number, radius: number) {
  const height = h.length / width
  const threshold = Math.max(2, spacing * .45)
  const step = (i: number, d: number) => {
    const jump = Math.abs(h[i] - h[i + d])
    if (jump < threshold || jump > 30) return false
    const a = Math.abs(h[i] - h[i - d]), b = Math.abs(h[i + d] - h[i + 2 * d])
    return Math.min(a, b) < .3 * spacing && a + b < jump * .75
  }
  const steps: number[] = []
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if ((x > 0 && x < width - 2 && step(i, 1)) ||
          (y > 0 && y < height - 2 && step(i, width))) steps.push(i)
    }
  }
  if (!steps.length) return h
  const weights = Float32Array.from({ length: radius + 1 }, (_, i) => Math.exp(-.5 * (i / sigma) ** 2))
  const blend = new Float32Array(h.length)
  for (const i of steps) {
    const x = i % width, y = Math.floor(i / width)
    for (let dy = Math.max(-radius, -y); dy <= Math.min(radius, height - 1 - y); dy++) {
      for (let dx = Math.max(-radius, -x); dx <= Math.min(radius, width - 1 - x); dx++) {
        const j = i + dy * width + dx
        blend[j] = Math.max(blend[j], Math.min(1, 2 * weights[Math.abs(dx)] * weights[Math.abs(dy)]))
      }
    }
  }
  const horizontal = new Float32Array(h.length).fill(NaN)
  const result = h.slice()
  for (let i = 0; i < h.length; i++) {
    if (!blend[i]) continue
    const x = i % width, y = Math.floor(i / width)
    let sum = 0, total = 0
    for (let dy = Math.max(-radius, -y); dy <= Math.min(radius, height - 1 - y); dy++) {
      const j = i + dy * width
      if (Number.isNaN(horizontal[j])) {
        let row = 0, norm = 0
        for (let dx = Math.max(-radius, -x); dx <= Math.min(radius, width - 1 - x); dx++) {
          row += weights[Math.abs(dx)] * h[j + dx]
          norm += weights[Math.abs(dx)]
        }
        horizontal[j] = row / norm
      }
      sum += weights[Math.abs(dy)] * horizontal[j]
      total += weights[Math.abs(dy)]
    }
    result[i] += (sum / total - h[i]) * blend[i]
  }
  return result
}

// Require a narrow excursion surrounded by a consistent surface. A real cliff
// has support on its own side of the edge, even when the height step is large.
function isolated(h: Float32Array, width: number, i: number, step: number, radius: number) {
  const x = i % width, y = Math.floor(i / width)
  const limit = Math.max(40, 3 * step * radius)
  const edge = x < radius || y < radius || x + radius >= width || y + radius >= h.length / width
  // With one side missing, an ordinary cliff can look isolated at a tile edge.
  const required = edge ? 3 * limit : limit
  let low = Infinity, high = -Infinity, count = 0, total = 0
  for (let dy = -radius; dy <= radius; dy += radius) {
    if (y + dy < 0 || y + dy >= h.length / width) continue
    for (let dx = -radius; dx <= radius; dx += radius) {
      if ((!dx && !dy) || x + dx < 0 || x + dx >= width) continue
      total++
      const v = h[i + dy * width + dx]
      if (!isValidElevation(v) || Math.abs(v - h[i]) < required) continue
      low = Math.min(low, v)
      high = Math.max(high, v)
      count++
    }
  }
  return count >= 3 && count * 3 >= total * 2 && high - low < limit
}

// A headland or a narrow ridge may be surrounded by much lower neighbours
// on three sides. Keep it if the surface continues away from the edge.
function supported(h: Float32Array, width: number, i: number, tolerance: number) {
  const x = i % width
  let close = 0
  for (let dy = -1; dy <= 1; dy++) {
    if (i + width * dy < 0 || i + width * dy >= h.length) continue
    for (let dx = -1; dx <= 1; dx++) {
      if ((!dx && !dy) || x + dx < 0 || x + dx >= width) continue
      const d = dy * width + dx
      if (!Number.isFinite(h[i + d]) || Math.abs(h[i + d] - h[i]) >= tolerance) continue
      if (++close >= 2) return true
      if (x + 2 * dx >= 0 && x + 2 * dx < width && Math.abs(h[i + 2 * d] - h[i]) < 2 * tolerance) return true
    }
  }
  // A second supporting sample could lie on the other side of the tile.
  return close > 0 && (x === 0 || x === width - 1 || i < width || i >= h.length - width)
}

// Mutate only the renderer's decoded copy. Neither BRouter nor the original
// downloaded bytes should receive a height inferred for the terrain surface.
export function repairTerrain(h: Float32Array, width: number, spacing: number): number {
  const threshold = Math.max(40, 3 * spacing)
  const holes: number[] = []
  for (let i = 0; i < h.length; i++) {
    const z = h[i]
    if (!isValidElevation(z)) {
      // At overview zooms Terrarium also includes continuous seafloor data.
      if (z >= -12000 && z < -450 && spacing > 30 && supported(h, width, i, spacing)) continue
      holes.push(i)
      continue
    }
    const x = i % width
    if ((x > 0 && Math.abs(z - h[i - 1]) >= threshold) || (x < width - 1 && Math.abs(z - h[i + 1]) >= threshold) ||
        Math.abs(z - h[i - width]) >= threshold || Math.abs(z - h[i + width]) >= threshold) {
      if ((isolated(h, width, i, spacing, 1) || isolated(h, width, i, spacing, 2)) &&
          !supported(h, width, i, Math.max(10, spacing * 1.5))) holes.push(i)
    }
  }
  if (!holes.length) return 0
  if (holes.length === h.length) throw new Error('地形瓦片缺少有效高程')

  // Mask all outliers together before filling. A breadth-first wave from the
  // valid rim prevents a chain of adjacent pits from contaminating its peers.
  const state = new Uint8Array(h.length)
  for (const i of holes) state[i] = 1
  const queue: number[] = []
  const around = (i: number, visit: (j: number) => void) => {
    const x = i % width
    for (let row = Math.max(0, i - x - width); row <= Math.min(i - x + width, h.length - width); row += width) {
      for (let j = row + Math.max(0, x - 1); j <= row + Math.min(width - 1, x + 1); j++) {
        if (i !== j) visit(j)
      }
    }
  }
  const enqueue = (i: number) => {
    if (state[i] !== 1) return
    state[i] = 2
    queue.push(i)
  }
  for (const i of holes) around(i, j => { if (!state[j]) enqueue(i) })
  for (let start = 0; start < queue.length;) {
    const end = queue.length
    for (let k = start; k < end; k++) {
      const i = queue[k]
      let sum = 0, count = 0
      around(i, j => {
        if (state[j]) enqueue(j)
        else { sum += h[j]; count++ }
      })
      h[i] = Math.round(sum * 256 / count) / 256
    }
    while (start < end) state[queue[start++]] = 0
  }
  return holes.length
}
