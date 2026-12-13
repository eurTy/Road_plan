import { fastHaversineMeters } from '../../shared/geo'
import type { RoutingIssue } from '../../shared/types'
import { isMainlandPoint } from './local-route-review'

type Point = [number, number]
type Access = NonNullable<RoutingIssue['port']>

// Public passenger approaches on either side, WGS-84. These are not a routable edge.
// https://ka.sz.gov.cn/xxgk/qt/gzdt/content/post_12374502.html
const passengerAccess: Access[] = [
  { name: '莲塘 / 香园围', endpoints: [[114.152468, 22.556801], [114.155344, 22.552598]] }
]

export function passengerTransfer(from: Point, to: Point): Access | undefined {
  const inside = isMainlandPoint(from)
  if (inside === isMainlandPoint(to)) return
  let best: Access | undefined
  let shortest = Infinity
  for (const { name, endpoints } of passengerAccess) {
    const [entry, exit] = inside ? endpoints : [endpoints[1], endpoints[0]]
    const a = fastHaversineMeters(...from, ...entry)
    const b = fastHaversineMeters(...exit, ...to)
    if (Math.max(a, b) > 45_000 || a + b > fastHaversineMeters(...from, ...to) + 20_000) continue
    if (a + b < shortest) {
      shortest = a + b
      best = { name, endpoints: [entry, exit] }
    }
  }
  return best
}
