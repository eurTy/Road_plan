import { fastHaversineMeters } from '../../shared/geo'
import type { RoutingIssue } from '../../shared/types'
import { isMainlandPoint } from './local-route-review'
import { passengerAccess } from './data/passenger-access'

type Point = [number, number]
type Access = NonNullable<RoutingIssue['port']>

export function passengerTransfer(from: Point, to: Point, access = passengerAccess): Access | undefined {
  const inside = isMainlandPoint(from)
  if (inside === isMainlandPoint(to)) return
  let best: Access | undefined
  let shortest = Infinity
  const direct = fastHaversineMeters(...from, ...to)
  for (const { name, endpoints } of access) {
    const [entry, exit] = inside ? endpoints : [endpoints[1], endpoints[0]]
    const a = fastHaversineMeters(...from, ...entry)
    const b = fastHaversineMeters(...exit, ...to)
    // Include the transfer span in the lower bound, even though it will not
    // count as mileage. Otherwise long non-riding gaps get a free advantage.
    const via = a + fastHaversineMeters(...entry, ...exit) + b
    if (Math.max(a, b) > 45_000 || via > direct + 20_000) continue
    if (via < shortest) {
      shortest = via
      best = { name, endpoints: [entry, exit] }
    }
  }
  return best
}
