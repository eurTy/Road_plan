import type { Coord } from './types'

export function elevationGain(line: readonly Coord[], gaps: ReadonlySet<number> | undefined,
  start: number, end: number, gains?: Float64Array) {
  const band = 1.5
  let ascentM = 0, descentM = 0
  let anchor = start, peak = start, direction = 0
  let low = start, high = start
  function commitPeak() {
    if (!direction || peak <= anchor) return
    const delta = line[peak][2]! - line[anchor][2]!
    if (delta > 0) ascentM += delta
    else descentM -= delta
    if (gains) {
      // Only new extremes contribute. Extending the run cannot redistribute earlier legs' gain.
      let extreme = line[anchor][2]!
      for (let i = anchor + 1; i <= peak; i++) {
        const z = line[i][2]!
        if (direction * (z - extreme) > 0) {
          gains[i] = z - extreme
          extreme = z
        }
      }
    }
    anchor = peak
  }
  for (let i = start; i <= end; i++) {
    const z = line[i][2]
    if (i === start || gaps?.has(i) || !Number.isFinite(z) || !Number.isFinite(line[i - 1][2])) {
      commitPeak()
      direction = 0
      anchor = peak = low = high = i
    } else if (!direction) {
      if (z! < line[low][2]!) low = i
      if (z! > line[high][2]!) high = i
      if (line[high][2]! - line[low][2]! > band) {
        direction = i === high ? 1 : -1
        anchor = direction === 1 ? low : high
        peak = i
      }
    } else {
      const step = direction * (z! - line[peak][2]!)
      if (step > 0) peak = i
      else if (step < -band) {
        commitPeak()
        peak = i
        direction = -direction
      }
    }
  }
  commitPeak()
  return { ascentM, descentM }
}
