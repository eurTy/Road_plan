import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseCoordinateQuery, searchPlaces } from '../main/routing/geocoder-service'
import * as netFetch from '../main/routing/net-fetch'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Geocoder Service (Coordinates, Nominatim/Photon Merge, Amap GCJ-02 -> WGS-84)', () => {
  it('parses direct coordinate pairs offline and ignores non-coordinate text', () => {
    const res1 = parseCoordinateQuery('24.6397, 118.0686')
    expect(res1.length).toBe(1)
    expect(res1[0].lon).toBeCloseTo(118.0686, 4)
    expect(res1[0].lat).toBeCloseTo(24.6397, 4)
    expect(res1[0].source).toBe('coordinate')

    const res2 = parseCoordinateQuery('118.0686 24.6397')
    expect(res2.length).toBe(1)
    expect(res2[0].lon).toBeCloseTo(118.0686, 4)
    expect(res2[0].lat).toBeCloseTo(24.6397, 4)

    expect(parseCoordinateQuery('厦门北站')).toEqual([])
  })

  it('merges Nominatim and Photon results and deduplicates matching names within 35m', async () => {
    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url) => {
      if (url.includes('nominatim.openstreetmap.org')) {
        return new Response(
          JSON.stringify([
            {
              place_id: 1,
              lat: '24.639737',
              lon: '118.068635',
              name: '厦门北站',
              display_name: '厦门北站, 集美区, 厦门市',
              type: 'station'
            }
          ]),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              geometry: { coordinates: [118.06865, 24.63975] }, // ~2m away, same name -> should deduplicate
              properties: { osm_id: 2, name: '厦门北站', city: '厦门市', osm_value: 'station' }
            },
            {
              geometry: { coordinates: [118.075, 24.642] },
              properties: { osm_id: 3, name: '厦门北站南广场', city: '厦门市', osm_value: 'bus_station' }
            }
          ]
        }),
        { status: 200 }
      )
    })

    const results = await searchPlaces('厦门北站')
    expect(results.length).toBe(2)
    expect(results[0].name).toBe('厦门北站')
    expect(results[0].source).toBe('nominatim')
    expect(results[1].name).toBe('厦门北站南广场')
    expect(results[1].source).toBe('photon')
  })

  it('converts Amap GCJ-02 POI coordinates to pure WGS-84 when amapKey is provided', async () => {
    vi.spyOn(netFetch, 'fetchWithProxy').mockResolvedValue(
      new Response(
        JSON.stringify({
          status: '1',
          pois: [
            {
              id: 'B001',
              name: '厦门北站',
              address: '岩顺路',
              cityname: '厦门市',
              adname: '集美区',
              type: '交通设施服务',
              location: '118.0734,24.6368'
            }
          ]
        }),
        { status: 200 }
      )
    )

    const results = await searchPlaces('厦门北站', { amapKey: 'test-key' })
    expect(results.length).toBe(1)
    expect(results[0].source).toBe('amap')
    // Must be shifted back from GCJ-02 to WGS-84
    expect(results[0].lon).not.toBeCloseTo(118.0734, 4)
    expect(results[0].lat).not.toBeCloseTo(24.6368, 4)
  })
})
