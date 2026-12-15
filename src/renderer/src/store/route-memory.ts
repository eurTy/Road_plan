import { measurementSnapshot } from '@shared/route-measurements'
import type { Coord, RouteLeg } from '@shared/types'

const snapshots = new WeakMap<Coord[], Coord[]>()

export function checkpoint(line: Coord[]): Coord[] {
  let owned = snapshots.get(line)
  if (!owned) {
    owned = line.map(p => [...p] as Coord)
    snapshots.set(line, owned)
    snapshots.set(owned, owned)
  }
  return owned
}

function estimate(leg: RouteLeg, seen?: Set<Coord[]>) {
  const lineCost = (line?: Coord[]) => {
    if (!line || seen?.has(line)) return 0
    seen?.add(line)
    return line.length * 96
  }
  let bytes = 768 + lineCost(leg.coordinates) + lineCost(leg.originalPath?.coordinates)
  for (const r of leg.risks ?? []) bytes += lineCost(r.coordinates)
  for (const alt of leg.review?.alternatives ?? []) bytes += lineCost(alt.path.coordinates)
  return bytes
}

export function pushHistory<T extends { legs: RouteLeg[] }>(stack: T[], snapshot: T, budget = 96 * 1024 * 1024) {
  const next = [...stack.slice(-24), snapshot]
  const seen = new Set<Coord[]>()
  for (let i = next.length - 1; i >= 0; i--) {
    for (const leg of next[i].legs) budget -= estimate(leg, seen)
    if (budget < 0) return next.slice(Math.min(i + 1, next.length - 1))
  }
  return next
}

export class LegCache {
  private readonly values = new Map<string, { leg: RouteLeg; bytes: number }>()
  private measurements: { points: number; restore: (legs: RouteLeg[]) => boolean }[] = []
  rememberMeasurements(legs: RouteLeg[]) {
    const points = legs.reduce((n, l) => n + l.coordinates.length, 0)
    if (points > 120_000) return
    const restore = measurementSnapshot(legs, line => snapshots.get(line) ?? line)
    if (!restore) return
    this.measurements.unshift({ points, restore })
    let total = 0
    this.measurements = this.measurements.filter((entry, i) => i < 3 && (total += entry.points) <= 120_000)
  }
  reuseMeasurements(legs: RouteLeg[]) {
    return this.measurements.some(item => item.restore(legs))
  }
  private used = 0
  constructor(private budget = 64 * 1024 * 1024, private limit = 500) {}
  get(key: string) {
    const cached = this.values.get(key)
    if (!cached) return
    this.values.delete(key)
    this.values.set(key, cached)
    return cached.leg
  }
  set(key: string, leg: RouteLeg) {
    this.delete(key)
    const bytes = estimate(leg) + key.length * 2
    if (bytes > this.budget) return
    this.used += bytes
    this.values.set(key, { leg, bytes })
    while (this.values.size > this.limit || this.used > this.budget) this.delete(this.values.keys().next().value!)
  }
  delete(key: string) {
    this.used -= this.values.get(key)?.bytes ?? 0
    this.values.delete(key)
  }
  clear() {
    this.used = 0
    this.measurements = []
    this.values.clear()
  }
}
