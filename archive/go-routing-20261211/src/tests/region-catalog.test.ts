import { describe, expect, it } from 'vitest'
import { planRegionalExtracts } from '../main/routing/region-catalog'
import type { Coord } from '../shared/types'

const rectangle = (west: number, south: number, east: number, north: number) =>
  [[west, south], [east, south], [east, north], [west, north], [west, south]]
const region = (id: string, coordinates: unknown, type = 'Polygon',
  pbf = `https://download.geofabrik.de/example/${id}-latest.osm.pbf`) =>
  ({ type: 'Feature', properties: { id, name: id, urls: { pbf } }, geometry: { type, coordinates } })
const polygon = (id: string, west: number, south: number, east: number, north: number) =>
  region(id, [rectangle(west, south, east, north)])
const index = (...features: ReturnType<typeof region>[]) => ({ type: 'FeatureCollection', features })
const ids = (catalog: unknown, points: Coord[]) => planRegionalExtracts(catalog, points).map(({ id }) => id).sort()

describe('public regional OSM extract selection', () => {
  it('chooses the smallest regions across the whole route, including an intermediate region', () => {
    const catalog = index(
      polygon('country', -2, -2, 4, 2),
      polygon('west', -.5, -.3, .7, .3),
      polygon('middle', .7, -.3, 1.4, .3),
      polygon('east', 1.4, -.3, 2.5, .3)
    )
    expect(ids(catalog, [[0, 0], [2, 0]])).toEqual(['east', 'middle', 'west'])
  })

  it('adds an adjacent extract when it can contain a cross-border detour', () => {
    const catalog = index(
      polygon('country', -1, -1, 2, 1),
      polygon('main', -.3, -.2, 1.2, .04),
      polygon('north', .2, .04, .8, .2)
    )
    expect(ids(catalog, [[.3, 0], [.7, 0]])).toEqual(['main', 'north'])
  })

  it('plans around the antimeridian without selecting inland data at longitude zero', () => {
    const catalog = index(
      polygon('island', 179, -1, -179, 1),
      polygon('unrelated', -.2, -.2, .2, .2)
    )
    expect(planRegionalExtracts(catalog, [[179.5, 0], [-179.5, 0]])).toEqual([
      expect.objectContaining({ id: 'island', bounds: [[179, -1, 180, 1], [-180, -1, -179, 1]] })
    ])
  })

  it('honours holes in multi-polygons and keeps other islands eligible', () => {
    const cover = region('islands', [
      [rectangle(-.5, -.5, .5, .5), rectangle(-.25, -.25, .25, .25)],
      [rectangle(1, -.25, 1.4, .25)]
    ], 'MultiPolygon')
    expect(() => ids(index(cover), [[0, 0], [.1, 0]])).toThrowError(expect.objectContaining({ reason: 'unsupported' }))
    expect(ids(index(cover), [[1.19, 0], [1.21, 0]])).toEqual(['islands'])
  })

  it('allows open water between covered pins so the routing graph can check ferry connections', () => {
    const catalog = index(polygon('west', -.2, -.2, .2, .2), polygon('east', .8, -.2, 1.2, .2))
    expect(ids(catalog, [[0, 0], [1, 0]])).toEqual(['east', 'west'])
  })

  it('allows nearby shore coverage for a pin just outside an extract polygon', () => {
    const catalog = index(polygon('island', -.2, -.2, .2, .2))
    expect(ids(catalog, [[0, .201], [.1, .1]])).toEqual(['island'])
    expect(() => ids(catalog, [[0, .21], [.1, .1]])).toThrowError(expect.objectContaining({ reason: 'unsupported' }))
  })

  it('rejects unrelated hosts, unsafe paths and whole continent downloads', () => {
    const shape = [rectangle(-1, -1, 1, 1)]
    const catalog = index(
      region('continents', shape, 'Polygon', 'https://download.geofabrik.de/europe-latest.osm.pbf'),
      region('external', shape, 'Polygon', 'https://download.geofabrik.de.evil.test/a/r-latest.osm.pbf'),
      region('credential', shape, 'Polygon', 'https://user@download.geofabrik.de/a/r-latest.osm.pbf'),
      region('../escape', shape),
      region('archive', shape, 'Polygon', 'https://download.geofabrik.de/europe/a-internal.osh.pbf')
    )
    expect(() => ids(catalog, [[0, 0], [.1, 0]])).toThrowError(expect.objectContaining({ reason: 'unsupported' }))
  })

  it('limits the number of extracts for a single route', () => {
    const catalog = index(...Array.from({ length: 7 }, (_, i) => polygon('region-' + i, .1 * i, -.3, .1 * (i + 1), .3)))
    expect(() => ids(catalog, [[.05, 0], [.65, 0]]))
      .toThrowError(expect.objectContaining({ reason: 'too-many' }))
  })
})
