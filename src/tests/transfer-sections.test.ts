import { Decoder, Stream } from '@garmin/fitsdk'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildRouteFitBytes, buildRouteGeoJson, buildRouteGpxXml, exportRouteToFile, generateAutoNavigationCuePoints } from '../main/io/route-exporter'
import { computeGeodesicLengthMeters, navigationExportIssue } from '../shared/geo'
import { transferSections } from '../shared/transfer-sections'
import type { Coord, RouteLeg, RoutePlan } from '../shared/types'

function route(points: Coord[], transfers: number[]): RoutePlan {
  const waypoints = points.map(([lon, lat], i) => ({ id: 'w' + i, lon, lat }))
  const legs = points.slice(1).map((end, i): RouteLeg => {
    const transfer = transfers.includes(i)
    const coordinates = transfer ? [] : [points[i], end]
    return {
      id: 'l' + i, fromIndex: i, toIndex: i + 1,
      fromWaypointId: waypoints[i].id, toWaypointId: waypoints[i + 1].id,
      mode: transfer ? 'transfer' : 'cycle-main', coordinates,
      distanceM: Math.round(computeGeodesicLengthMeters(coordinates)), ascentM: 0, descentM: 0
    }
  })
  return { id: 'book', name: '接续', legs, waypoints, cuePoints: [],
    totalDistanceM: 0, totalAscentM: 0, totalDescentM: 0 }
}

describe('non-riding transfer export', () => {
  it('never connects the two banks in GPX or FIT, and rebases both cues at the same chainage', () => {
    const plan = route([[0, 0, 10], [.01, 0, 20], [8, 0, 500], [8.01, 0, 490], [8.02, 0, 480]], [1])
    const m = plan.legs[0].distanceM
    plan.cuePoints = [
      { id: 'a', name: '上车', type: 'generic', lon: .01, lat: 0, distanceM: m },
      { id: 'b', name: '下车', type: 'generic', lon: 8, lat: 0, distanceM: m },
      { id: 'c', name: '补水', type: 'water', lon: 8.01, lat: 0, distanceM: 2 * m }
    ]
    const original = structuredClone(plan)
    expect(navigationExportIssue(plan.legs)).toBeUndefined()
    const gpx = buildRouteGpxXml(plan)
    expect(gpx.match(/<trk>/g)).toHaveLength(1)
    const segments = [...gpx.matchAll(/<trkseg>([\s\S]*?)<\/trkseg>/g)].map(match => match[1])
    expect(segments.map(segment => [...segment.matchAll(/<trkpt [^>]*lon="([^"]+)"/g)].map(m => Number(m[1]))))
      .toEqual([[0, .01], [8, 8.01, 8.02]])
    expect(gpx.match(/<wpt /g)).toHaveLength(3)
    for (const cue of plan.cuePoints) expect(gpx.split(cue.name)).toHaveLength(2)
    expect(() => buildRouteFitBytes(plan)).toThrow('分开导出')
    const geo = buildRouteGeoJson(plan).features
    expect(geo[1]).toMatchObject({
      geometry: null,
      properties: { mode: 'transfer', distanceM: 0, ascentM: 0, descentM: 0, waypoints: [[.01, 0], [8, 0]],
        navigationWarning: expect.stringContaining('非骑行接续') }
    })
    expect(geo.filter(f => f.geometry?.type === 'LineString').map(f => f.geometry))
      .toEqual([0, 2, 3].map(i => ({ type: 'LineString', coordinates: plan.legs[i].coordinates })))
    const [a, b] = transferSections(plan)
    expect(a).toMatchObject({ totalDistanceM: m, totalAscentM: 10, totalDescentM: 0, cuePoints: [{ id: 'a', distanceM: m }] })
    expect(b).toMatchObject({ totalDistanceM: 2 * m, totalAscentM: 0, totalDescentM: 20,
      cuePoints: [{ id: 'b', distanceM: 0 }, { id: 'c', distanceM: m }] })
    expect(b.waypoints).toEqual(plan.waypoints.slice(2))
    expect(b.legs.map(l => [l.fromIndex, l.toIndex, l.fromWaypointId])).toEqual([[0, 1, 'w2'], [1, 2, 'w3']])
    expect(buildRouteGpxXml(a)).not.toContain('下车')
    expect(buildRouteGpxXml(b)).not.toContain('上车')
    for (const section of [a, b]) {
      const { messages, errors } = new Decoder(Stream.fromByteArray(Array.from(buildRouteFitBytes(section)))).read()
      expect(errors).toEqual([])
      expect(messages.recordMesgs).toHaveLength(section.waypoints.length)
      expect(messages.recordMesgs?.at(-1)?.distance).toBeCloseTo(section.totalDistanceM, -1)
    }
    expect(plan).toEqual(original)
  })

  it('writes one GPX and separate, numbered FIT courses without overwriting a previous batch or user file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-transfer-'))
    try {
      const plan = route([[0, 0], [.01, 0], [8, 0], [8.01, 0]], [1])
      const gpx = path.join(dir, 'a.gpx')
      expect(exportRouteToFile(plan, 'gpx', gpx)).toEqual([gpx])
      expect(fs.readFileSync(gpx, 'utf8').match(/<trkseg>/g)).toHaveLength(2)
      const base = path.join(dir, 'a.fit')
      const sibling = path.join(dir, 'a-02.fit')
      for (const file of [base, sibling]) fs.writeFileSync(file, 'existing')
      for (const n of [2, 3]) {
        const saved = exportRouteToFile(plan, 'fit', base)
        expect(saved).toEqual(['01', '02'].map(i => path.join(dir, `a (${n})-${i}.fit`)))
        const fileIDs = new Set<number>()
        for (const [i, file] of saved.entries()) {
          const { messages, errors } = new Decoder(Stream.fromByteArray(Array.from(fs.readFileSync(file)))).read()
          expect(errors).toEqual([])
          expect(messages.recordMesgs).toHaveLength(2)
          expect(messages.recordMesgs?.[0].distance).toBe(0)
          expect(messages.recordMesgs?.[1].distance).toBeCloseTo(plan.legs[i * 2].distanceM, -1)
          expect(messages.courseMesgs?.[0].name).toBe(`0${i + 1} · 接续`)
          fileIDs.add(Number(messages.fileIdMesgs?.[0].timeCreated))
        }
        expect(fileIDs.size).toBe(2)
      }
      for (const file of [base, sibling]) expect(fs.readFileSync(file, 'utf8')).toBe('existing')
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it('does not emit partial courses when the final leg is invalid or there is no navigable section', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-transfer-'))
    try {
      const plan = route([[0, 0], [.01, 0], [8, 0], [8.01, 0]], [1])
      plan.legs[2].routingIssue = { code: 'blocked-crossing' }
      const empty = route([[0, 0], [8, 0]], [0])
      for (const format of ['gpx', 'fit'] as const) {
        const file = path.join(dir, `a.${format}`)
        expect(() => exportRouteToFile(plan, format, file)).toThrow('禁骑')
        expect(() => exportRouteToFile(empty, format, file)).toThrow('没有可导出')
      }
      expect(fs.readdirSync(dir)).toEqual([])
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it('ignores stale geometry on a transfer and never generates a turn at the gap', () => {
    const plan = route([[0, 0], [.01, 0], [.01, 8], [.02, 8]], [1])
    plan.legs[1].coordinates = [[.01, 0], [.01, 8]]
    plan.legs[1].distanceM = 900000
    expect(generateAutoNavigationCuePoints(plan)).toEqual([])
    expect(buildRouteGeoJson(plan).features[1]).toMatchObject({ geometry: null, properties: { distanceM: 0 } })
    expect(buildRouteGpxXml(plan).match(/<trkseg>/g)).toHaveLength(2)
  })

  it('keeps pending, unconnected, prohibited and oversized legs for the normal export gate', () => {
    const plan = route(Array.from({ length: 10 }, (_, i) => [i / 100, 0]), [1, 3, 5, 7])
    plan.legs[0].isPending = true
    plan.legs[2].coordinates = []
    plan.legs[4].routingIssue = { code: 'blocked-crossing' }
    plan.legs[6].routingIssue = { code: 'blocked-ferry' }
    plan.legs[8].distanceM = 250001
    const sections = transferSections(plan)
    expect(sections).toHaveLength(5)
    for (const [i, reason] of ['未完成', '未接通', '禁骑', '轮渡', '250 km'].entries()) {
      expect(navigationExportIssue(sections[i].legs)).toContain(reason)
      expect(() => buildRouteFitBytes(sections[i])).toThrow(reason)
    }
  })

  it('separates repeated roads by the original cue distance and omits empty transfers at the ends', () => {
    const plan = route([[-1, 0], [0, 0], [.01, 0], [6, 0], [0, 0], [.01, 0], [2, 0]], [0, 2, 3, 5])
    plan.cuePoints = [{ id: 'a', name: '第二次经过', type: 'water', lon: 0, lat: 0, distanceM: plan.legs[1].distanceM }]
    const parts = transferSections(plan)
    expect(parts.map(p => p.legs[0].id)).toEqual(['l1', 'l4'])
    expect(parts.map(p => p.cuePoints.map(c => c.distanceM))).toEqual([[], [0]])
    expect(transferSections(route([[0, 0], [1, 0]], [0]))).toEqual([])
    expect(transferSections(parts[0])).toEqual([parts[0]])
  })
})
