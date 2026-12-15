import type { Coord } from './types'

export function elevationGain(line: readonly Coord[], gaps: ReadonlySet<number> | undefined,
  start: number, end: number, gains?: Float64Array) {
  const band = 1.5
  let ascentM = 0, descentM = 0
  let anchor = start, peak = start, direction = 0
  let low = Infinity, high = -Infinity
  function commit(last: number) {
    if (!direction || last <= anchor) return
    const delta = line[last][2]! - line[anchor][2]!
    if (delta > 0) ascentM += delta
    else descentM -= delta
    if (gains && delta) {
      const sign = Math.sign(delta)
      let weight = 0
      for (let i = anchor + 1; i <= last; i++) {
        weight += Math.max(0, sign * (line[i][2]! - line[i - 1][2]!))
      }
      for (let i = anchor + 1; i <= last; i++) {
        const change = sign * (line[i][2]! - line[i - 1][2]!)
        if (change > 0) gains[i] = delta * (change / weight)
      }
    }
    anchor = last
  }
  for (let i = start; i <= end; i++) {
    const z = line[i][2]
    if (i === start || gaps?.has(i) || z === undefined || line[i - 1][2] === undefined) {
      commit(i - 1)
      direction = 0
      anchor = peak = i
      low = high = z ?? 0
    } else if (!direction) {
      low = Math.min(low, z)
      high = Math.max(high, z)
      if (high - low > band) {
        direction = z === high ? 1 : -1
        peak = i
      }
    } else {
      const step = direction * (z - line[peak][2]!)
      if (step > 0) peak = i
      else if (step < -band) {
        commit(peak)
        peak = i
        direction = -direction
      }
    }
  }
  commit(end)
  return { ascentM, descentM }
}
