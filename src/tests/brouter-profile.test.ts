import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import * as netFetch from '../main/routing/net-fetch'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BRouter China Cycling Profiles & Online Upload', () => {
  const profilesDir = path.resolve(process.cwd(), 'resources', 'profiles')

  it('validates cycling-frontage-first.brf and cycling-main-road.brf rules and lookup vocabulary', () => {
    for (const file of ['cycling-frontage-first.brf', 'cycling-main-road.brf']) {
      const content = fs.readFileSync(path.join(profilesDir, file), 'utf8')
      expect(content).toContain('assign badoneway =')
      expect(content).toContain('assign oneway_extra =')
      expect(content).toContain('highway=trunk|trunk_link')
      expect(content).toContain('highway=motorway|motorway_link')
      expect(content).toContain('considerTurnRestrictions = false')
      const executableLines = content
        .split('\n')
        .filter((l) => !l.trim().startsWith('#'))
        .join('\n')
      // Must NOT contain unsupported BRouter lookups.dat tokens
      expect(executableLines).not.toMatch(/service=frontage|junction=circular|access=customers/)
      expect(executableLines).toContain('and highway= not route=ferry')
      expect(executableLines).toContain('highway=proposed|abandoned|construction')
      expect(executableLines).toContain('else 10000')
      expect(executableLines).not.toContain('else 4.0')
    }

    const mainRoadContent = fs.readFileSync(path.join(profilesDir, 'cycling-main-road.brf'), 'utf8')
    expect(mainRoadContent).toContain('lanes=3|4|5|6|7|8')
    expect(mainRoadContent).toContain('highway=traffic_signals')
    expect(mainRoadContent).not.toMatch(/maxspeed=.*(?:65|75|85|95)/)
  })

  it('uploads custom .brf to brouter.de, caches profileid, and retries once if evicted', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-brouter-'))
    const service = new BRouterService(tmpDir, profilesDir)

    let uploadCount = 0
    let routeCalls = 0
    const sampleGeoJson = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'LineString',
            coordinates: [
              [118.0865, 24.579, 10],
              [118.0955, 24.5918, 12]
            ]
          }
        }
      ]
    }

    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url) => {
      if (url.includes('/brouter/profile/')) {
        uploadCount++
        return new Response(JSON.stringify({ profileid: `custom_rp_mock_${uploadCount}` }), {
          status: 200
        })
      }
      routeCalls++
      // Simulate first route call encountering an evicted profile (400), triggering re-upload retry
      if (routeCalls === 1) {
        return new Response('Profile not found', { status: 400 })
      }
      expect(url).toContain('profile=custom_rp_mock_2')
      return new Response(JSON.stringify(sampleGeoJson), { status: 200 })
    })

    const res = await service.route(
      [
        [118.0865, 24.579],
        [118.0955, 24.5918]
      ],
      'cycle-frontage'
    )

    expect(uploadCount).toBe(2)
    expect(routeCalls).toBe(2)
    expect(res.source).toBe('online-brouter')
    expect(res.coordinates.length).toBe(2)

    fs.rmSync(tmpDir, { recursive: true, force: true })
  })
})
