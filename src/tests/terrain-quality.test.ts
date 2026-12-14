import { describe, expect, it } from 'vitest'
import { repairTerrain, terrainLighting, terrainResolution } from '../shared/terrain-quality'

function grid(width: number, sample: (x: number, y: number) => number, height = width) {
  return Float32Array.from({ length: width * height }, (_, i) => sample(i % width, Math.floor(i / width)))
}

describe('terrarium elevation repair', () => {
  it('scales sample spacing with zoom and latitude in either hemisphere', () => {
    const equator = terrainResolution(15, 16384)
    expect(equator).toBeCloseTo(4.78, 2)
    expect(terrainResolution(14, 8192)).toBeCloseTo(equator * 2, 4)
    expect(terrainResolution(15, 6000)).toBeLessThan(equator)
    expect(terrainResolution(15, 6000)).toBeCloseTo(terrainResolution(15, 32767 - 6000))
  })

  it('repairs adjoining shoreline voids and partial voids together, preserving their banks', () => {
    const h = grid(12, x => x < 5 ? 15.08203125 : 6.9765625)
    const original = h.slice()
    const values = [-1361.79296875, -850.1, -338, -1700.9, -351, -112, -644]
    const holes = values.map((v, j) => {
      const i = (2 + j) * 12 + 5
      h[i] = v
      return i
    })
    expect(repairTerrain(h, 12, 4.1)).toBe(values.length)
    for (let i = 0; i < h.length; i++) {
      if (!holes.includes(i)) expect(h[i]).toBe(original[i])
      else {
        expect(h[i]).toBeGreaterThanOrEqual(6.9765625)
        expect(h[i]).toBeLessThanOrEqual(15.08203125)
        expect(Number.isInteger(h[i] * 256)).toBe(true)
      }
    }
    expect(repairTerrain(h, 12, 4.1)).toBe(0)
  })

  it('repairs isolated positive and negative values without wrapping pixels across rows', () => {
    const h = grid(15, (_, y) => 40 + y)
    h[7 * 15 + 3] = 800
    h[7 * 15 + 10] = -160
    h[0] = NaN
    h[14] = Infinity
    h[15 * 14] = -32768
    h[15 * 15 - 1] = 12345
    expect(repairTerrain(h, 15, 5)).toBe(6)
    expect([h[7 * 15 + 3], h[7 * 15 + 10]]).toEqual([47, 47])
    expect(h[0]).toBeCloseTo(40 + 2 / 3, 2)
    expect(h[14]).toEqual(h[0])
    expect(h[15 * 14]).toBeCloseTo(54 - 2 / 3, 2)
    expect(h[15 * 15 - 1]).toEqual(h[15 * 14])
  })

  it('fills connected holes symmetrically from the valid rim and rejects a missing tile', () => {
    const h = grid(11, (x, y) => x >= 2 && x <= 8 && y >= 2 && y <= 8 ? -12345 : x + y)
    const reversed = h.slice().reverse()
    expect(repairTerrain(h, 11, 7)).toBe(49)
    repairTerrain(reversed, 11, 7)
    expect(h).toEqual(reversed.reverse())
    expect(h[60]).toBe(10)
    expect(() => repairTerrain(new Float32Array(25).fill(NaN), 5, 10)).toThrow('缺少有效高程')
  })

  it('preserves continuous basins, zero, steep ridges, headlands and overview bathymetry', () => {
    const cliff = grid(20, (x, y) => x + Math.floor(y / 3) < 13 ? 94 : 0)
    cliff[19] = 78
    for (const h of [
      grid(20, (x, y) => -418 + .1 * x + .2 * y),
      grid(20, x => -155 + x / 2),
      grid(20, (x, y) => (x === y ? 2630 : 2500)),
      grid(20, x => (x === 9 ? 0 : 152)),
      cliff
    ]) {
      const original = h.slice()
      expect(repairTerrain(h, 20, 4)).toBe(0)
      expect(h).toEqual(original)
    }
    expect(repairTerrain(grid(20, x => -4000 + x * 8), 20, 500)).toBe(0)
  })
})

describe('terrain shading', () => {
  it('softens only abrupt small steps and never writes a smoothed elevation into the mesh', () => {
    const h = grid(64, (x, y) => x < 25 + Math.floor(y / 5) ? 19 : 7)
    const original = h.slice()
    const shade = terrainLighting(h, 64, 4)
    expect(h).toEqual(original)
    expect(shade[32 * 64 + 30] - shade[32 * 64 + 31]).toBeLessThan(2)
    expect(shade[0]).toBe(19)
    expect(shade[63]).toBe(7)
    expect(terrainLighting(h, 64, 80)).toBe(h)
    for (const sample of [grid(32, x => x * 4), grid(32, x => x < 16 ? 850 : 100)]) {
      expect(terrainLighting(sample, 32, 4)).toBe(sample)
    }
  })

  it('shades a cross-tile step like the same profile within one tile, including a missing neighbour', () => {
    const profile = (x: number, y: number) => x < 28 + Math.floor(y / 4) ? 17 : 6
    const complete = terrainLighting(grid(64, profile, 32), 64, 4)
    for (const start of [0, 32]) {
      const side = (x: number, y: number) => profile(start + x, y)
      const h = grid(32, side)
      const shade = terrainLighting(h, 32, 4, side)
      for (let y = 12; y < 20; y++) {
        const x = start ? 0 : 31
        expect(shade[y * 32 + x]).toBeCloseTo(complete[y * 64 + start + x], 5)
      }
      expect(terrainLighting(h, 32, 4, () => NaN).every(Number.isFinite)).toBe(true)
    }
  })
})
