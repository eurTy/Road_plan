import { afterEach, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { passengerTransfer } from '../main/routing/port-access'
import * as net from '../main/routing/net-fetch'
import { prepareWaypointPreview, previewFeatures } from '../shared/route-preview'
import type { RouteLeg } from '../shared/types'

const origin: [number, number] = [114.118, 22.548]
const destination: [number, number] = [114.11906, 22.503143]

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('offers passenger approaches in travel order only across nearby boundaries', () => {
  const forward = passengerTransfer(origin, destination)!
  expect(forward.name).toContain('莲塘')
  expect(passengerTransfer(destination, origin)?.endpoints).toEqual([...forward.endpoints].reverse())
  expect(passengerTransfer(origin, forward.endpoints[0])).toBeUndefined()
  expect(passengerTransfer(destination, forward.endpoints[1])).toBeUndefined()
  expect(passengerTransfer(origin, [9, 49])).toBeUndefined()
})

it('ranks passenger access by both approaches and the transfer span independently of registry order', () => {
  const west: [number,number] = [114.038,22.451], city: [number,number] = [114.05,22.524]
  const nearest = passengerTransfer(west, city)!
  expect(nearest.name).toContain('福田')
  expect(passengerTransfer(city, west)?.endpoints).toEqual(nearest.endpoints.slice().reverse())
  expect(passengerTransfer([114.034,22.447],[114.0791,22.532])?.name).toContain('皇岗')
  const remote = passengerTransfer(origin, destination)!
  const reverse = { ...nearest, endpoints: [nearest.endpoints[1],nearest.endpoints[0]] as typeof nearest.endpoints }
  for (const entries of [[reverse, remote], [remote, reverse]]) expect(passengerTransfer(west, city, entries)).toEqual(nearest)
  const service = new BRouterService('unused', 'resources/profiles')
  expect(service.suggestPassengerTransfer(west, city, null)).toBeUndefined()
  expect(service.suggestPassengerTransfer(west, city, [{ zoneId: 'home', shapeType: 'circle',
    name: 'home', radiusM: 80, enabled: true, coordinates:[nearest.endpoints[0]], exitGates:[], createdAt:'' }])).toBeUndefined()
})

it('distinguishes a road network break from an outage and respects avoided passenger entrances', async () => {
  vi.stubEnv('AMAP_WEB_SERVICE_KEY', '')
  const service = new BRouterService('unused', 'resources/profiles')
  const reply = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (_, init) => init?.method === 'POST'
    ? Response.json({ profileid: 'custom_route_fixture' }) : new Response('no track found at pass=0', { status: 400 }))
  const solve = () => service.route([origin, destination], 'cycle-main', undefined, undefined, [])
  const missing = await solve()
  expect(missing.routingIssue, JSON.stringify(missing)).toMatchObject({ code: 'no-route', port: passengerTransfer(origin, destination) })
  const [lon, lat] = missing.routingIssue!.port!.endpoints[0]
  const avoided = await service.route([origin, destination], 'cycle-main', { nogos: [{ id: 'entrance', lon, lat, radiusM: 200 }] }, undefined, [])
  expect(avoided.routingIssue?.port).toBeUndefined()
  reply.mockImplementation(async () => new Response('Service unavailable', { status: 503 }))
  expect((await solve()).routingIssue?.port).toBeUndefined()
})

it('excludes transfers from both preview queries and provisional map lines', () => {
  const stops = [origin, destination].map(([lon, lat], i) => ({ id: String(i), lon, lat }))
  const frame = prepareWaypointPreview(stops, [{ mode: 'transfer' } as RouteLeg], '0', 'cycle-main')(origin)
  expect(frame.legs).toHaveLength(0)
  expect(previewFeatures([{ mode: 'transfer', waypoints: [origin, destination] }]).features).toHaveLength(0)
})
