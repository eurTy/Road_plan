import { describe, expect, it } from 'vitest'
import { gcj02ToWgs84Coord, transformGeoJSONForDisplay, wgs84ToGcj02Coord } from '../shared/coords'

describe('WGS-84 <-> GCJ-02 Coordinate Transform', () => {
  it('applies non-zero offset inside China and round-trips accurately', () => {
    const wgs: [number, number] = [116.397128, 39.916527]
    const gcj = wgs84ToGcj02Coord(wgs)
    expect(Math.abs(gcj[0] - wgs[0])).toBeGreaterThan(0.001)
    expect(Math.abs(gcj[1] - wgs[1])).toBeGreaterThan(0.0005)

    const back = gcj02ToWgs84Coord(gcj)
    expect(back[0]).toBeCloseTo(wgs[0], 4)
    expect(back[1]).toBeCloseTo(wgs[1], 4)
  })

  it('does not mutate source GeoJSON when transforming for GCJ-02 display', () => {
    const orig: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'LineString',
            coordinates: [
              [116.397, 39.916],
              [116.407, 39.926]
            ]
          }
        }
      ]
    }
    const disp = transformGeoJSONForDisplay(orig, 'GCJ02')
    const origCoords = (orig.features[0].geometry as GeoJSON.LineString).coordinates
    const dispCoords = (disp.features[0].geometry as GeoJSON.LineString).coordinates
    expect(origCoords[0][0]).toBe(116.397)
    expect(dispCoords[0][0]).not.toBe(116.397)
  })
})
