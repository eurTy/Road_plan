import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyClimbPreferenceToBrf,
  auditRouteRisks,
  BRouterService,
  formatNogosParam,
  resolveOnlineBRouterUrl,
  sanitizeWaypointsForOnlineRouting
} from '../main/routing/brouter-service'
import * as netFetch from '../main/routing/net-fetch'
import { detectSteepGradeRisks, resolveRiskDistanceSpan } from '../shared/geo'
import { useAppStore } from '../renderer/src/store/useAppStore'
import type { Coord, FootprintSegment, RouteLeg } from '../shared/types'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BRouter China Cycling Profiles, Risk Auditor, Climb Tiers & Nogo Blacklist', () => {
  const profilesDir = path.resolve(process.cwd(), 'resources', 'profiles')

  it('validates cycling-frontage-first.brf and cycling-main-road.brf rules and lookup vocabulary', () => {
    for (const file of ['cycling-frontage-first.brf', 'cycling-main-road.brf']) {
      const content = fs.readFileSync(path.join(profilesDir, file), 'utf8')
      expect(content).toContain('assign badoneway =')
      expect(content).toContain('assign oneway_extra =')
      expect(content).toContain('assign is_motor_tunnel =')
      expect(content).toContain('assign is_motor_bridge =')
      expect(content).toContain('assign is_motor_trunk =')
      expect(content).toContain('classifier_motor_bridge')
      expect(content).toContain('assign elevationpenaltybuffer = 5')
      expect(content).toContain('assign uphillcostfactor =')
      expect(content).toContain('assign downhillcostfactor =')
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
      expect(executableLines).toContain('else 3.8')
      expect(executableLines).not.toContain('else 4.0')
    }

    const mainRoadContent = fs.readFileSync(path.join(profilesDir, 'cycling-main-road.brf'), 'utf8')
    expect(mainRoadContent).toContain('lanes=3|4|5|6|7|8')
    expect(mainRoadContent).toContain('highway=traffic_signals')
    expect(mainRoadContent).not.toMatch(/maxspeed=.*(?:65|75|85|95)/)
  })

  it('dynamically rewrites uphill/downhill costs for flat, balanced, and climber tiers', () => {
    const base = fs.readFileSync(path.join(profilesDir, 'cycling-frontage-first.brf'), 'utf8')
    expect(applyClimbPreferenceToBrf(base, 'balanced')).toBe(base)

    const flat = applyClimbPreferenceToBrf(base, 'flat')
    expect(flat).toContain('assign uphillcost = 145')
    expect(flat).toContain('assign uphillcutoff = 0.8')
    expect(flat).toContain('assign downhillcost = 60')

    const climber = applyClimbPreferenceToBrf(base, 'climber')
    expect(climber).toContain('assign uphillcost = 18')
    expect(climber).toContain('assign uphillcutoff = 3.5')
    expect(climber).toContain('assign downhillcost = 15')
  })

  it('formats nearby nogo points and filters distant points outside route bounding box', () => {
    const param = formatNogosParam(
      [
        [121.48, 31.23],
        [121.51, 31.24]
      ],
      [
        { id: 'n1', lon: 121.495, lat: 31.235, radiusM: 120 },
        { id: 'n2', lon: 114.48, lat: 36.61, radiusM: 150 } // far away in Handan, filtered out
      ]
    )
    expect(param).toBe('121.495000,31.235000,120')
  })

  it('audits true contraflow, unverified tunnels (with .gpkg footprint exemption), and steep grades without false positives', () => {
    // Build 5 vertices (~400m apart -> ~1.6km total), including a 10% climb on the final 400m
    const coords: Coord[] = [
      [121.48, 31.23, 10],
      [121.484, 31.23, 10], // row 1: two-way road with reversedirection=yes (NOT contraflow!)
      [121.488, 31.23, 10], // row 2: true contraflow (oneway=yes reversedirection=yes, 160m)
      [121.492, 31.23, 12], // row 3: unverified tunnel (tunnel=yes, 380m)
      [121.496, 31.23, 52] // row 4: 40m climb over ~381m (~10.5% steep uphill)
    ]

    const gj: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            messages: [
              ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
              ['121484000', '31230000', '10', '380', '1100', '0', '0', '0', '0', 'highway=tertiary surface=asphalt reversedirection=yes'],
              ['121488000', '31230000', '10', '160', '4800', '0', '0', '0', '0', 'highway=secondary oneway=yes reversedirection=yes'],
              ['121492000', '31230000', '12', '380', '6500', '0', '0', '0', '1800', 'highway=primary tunnel=yes'],
              ['121496000', '31230000', '52', '381', '1200', '4200', '0', '0', '0', 'highway=secondary']
            ]
          },
          geometry: {
            type: 'LineString',
            coordinates: coords
          }
        }
      ]
    }

    const audit1 = auditRouteRisks(gj, coords)
    expect(audit1.needsManualVerify).toBe(true)
    expect(audit1.risks.map((r) => r.kind)).toEqual(['contraflow', 'tunnel', 'steep'])
    expect(audit1.risks.find((r) => r.kind === 'contraflow')?.distanceM).toBe(160)
    expect(audit1.risks.find((r) => r.kind === 'steep')?.maxGradePct).toBeGreaterThanOrEqual(9.5)

    // Now provide an 'accepted' historical footprint covering the tunnel [121.488..121.492, 31.23]
    const acceptedTunnelFootprint: FootprintSegment = {
      segmentId: 'seg_hist_tunnel',
      status: 'accepted',
      kind: 'cycling',
      roadRole: 'main',
      direction: 'bidirectional',
      layerLevel: 0,
      passes: 2,
      lengthM: 400,
      osmWayIds: [],
      journeyId: null,
      recordId: null,
      notes: '',
      coordinates: [
        [121.488, 31.23],
        [121.492, 31.23]
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }

    const audit2 = auditRouteRisks(gj, coords, [acceptedTunnelFootprint])
    expect(audit2.needsManualVerify).toBe(false)
    expect(audit2.risks.map((r) => r.kind)).toEqual(['contraflow', 'steep'])

    // Verify shared steep-grade span resolver produces accurate cumulative distance offsets across legs
    const steep = detectSteepGradeRisks(coords)[0]
    expect(steep).toBeDefined()
    const leg0: RouteLeg = {
      id: 'l0',
      fromIndex: 0,
      toIndex: 1,
      mode: 'cycle-frontage',
      coordinates: [
        [121.47, 31.23, 10],
        [121.48, 31.23, 10] // ~950m offset leg
      ],
      distanceM: 950,
      ascentM: 0,
      descentM: 0
    }
    const leg1: RouteLeg = {
      id: 'l1',
      fromIndex: 1,
      toIndex: 2,
      mode: 'cycle-frontage',
      coordinates: coords,
      distanceM: 1520,
      ascentM: 42,
      descentM: 0,
      risks: audit2.risks
    }
    const span = resolveRiskDistanceSpan([leg0, leg1], 1, steep)
    expect(span.startDistM).toBeGreaterThan(1900)
    expect(span.endDistM).toBeGreaterThan(span.startDistM)
    expect(span.midLon).toBeCloseTo(121.494, 2)
  })

  it('uploads custom .brf to brouter.de, forwards nogos & climbPreference, caches profileid, and retries once if evicted', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-brouter-'))
    const service = new BRouterService(tmpDir, profilesDir)

    let uploadCount = 0
    let lastUploadedBody = ''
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

    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (url.includes('/brouter/profile/')) {
        uploadCount++
        lastUploadedBody = String(init?.body ?? '')
        return new Response(JSON.stringify({ profileid: `custom_rp_mock_${uploadCount}` }), {
          status: 200
        })
      }
      routeCalls++
      expect(url).toContain('nogos=118.090000,24.585000,120')
      // Simulate first route call encountering an evicted profile (404), triggering re-upload retry
      if (routeCalls === 1) {
        return new Response('Profile not found', { status: 404 })
      }
      expect(url).toContain('profile=custom_rp_mock_2')
      return new Response(JSON.stringify(sampleGeoJson), { status: 200 })
    })

    const res = await service.route(
      [
        [118.0865, 24.579],
        [118.0955, 24.5918]
      ],
      'cycle-frontage',
      {
        climbPreference: 'flat',
        nogos: [{ id: 'ng1', lon: 118.09, lat: 24.585, radiusM: 120 }]
      }
    )

    expect(uploadCount).toBe(2)
    expect(lastUploadedBody).toContain('assign uphillcost = 145')
    expect(routeCalls).toBe(2)
    expect(res.source).toBe('online-brouter')
    expect(res.coordinates.length).toBe(2)

    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('dismisses individual bridge and steep risks cleanly and updates focusedRisk & needsManualVerify', () => {
    const steepRisk = {
      kind: 'steep' as const,
      label: '陡上坡 10.5% (380m)',
      distanceM: 380,
      maxGradePct: 10.5,
      coordinates: [
        [121.48, 31.23, 10],
        [121.484, 31.23, 50]
      ] as Coord[]
    }
    const bridgeRisk = {
      kind: 'bridge' as const,
      label: '跨江/干线大桥 750m · 请核实通行',
      distanceM: 750,
      coordinates: [
        [121.484, 31.23, 50],
        [121.492, 31.23, 50]
      ] as Coord[]
    }
    useAppStore.setState({
      legs: [
        {
          id: 'leg_dismiss_test',
          fromIndex: 0,
          toIndex: 1,
          mode: 'cycle-main',
          coordinates: [
            [121.48, 31.23, 10],
            [121.484, 31.23, 50],
            [121.492, 31.23, 50]
          ],
          distanceM: 1130,
          ascentM: 40,
          descentM: 0,
          needsManualVerify: true,
          risks: [steepRisk, bridgeRisk]
        }
      ]
    })

    useAppStore.getState().focusRiskSegment(0, bridgeRisk)
    expect(useAppStore.getState().focusedRisk?.kind).toBe('bridge')

    // Dismiss bridge warning -> focusedRisk clears and needsManualVerify clears
    useAppStore.getState().dismissLegRisk(0, bridgeRisk)
    const afterBridge = useAppStore.getState()
    expect(afterBridge.legs[0].risks?.map((r) => r.kind)).toEqual(['steep'])
    expect(afterBridge.legs[0].needsManualVerify).toBeUndefined()
    expect(afterBridge.focusedRisk).toBeNull()

    // Dismiss steep warning -> risks becomes explicit [] (not undefined) so it stays dismissed
    useAppStore.getState().dismissLegRisk(0, steepRisk)
    expect(useAppStore.getState().legs[0].risks).toEqual([])
  })

  it('restricts ROADPLAN_BROUTER_URL override to test/multi-instance loopback and sanitizes online endpoints inside PrivacyZones', async () => {
    expect(
      resolveOnlineBRouterUrl({
        NODE_ENV: 'production',
        ROADPLAN_BROUTER_URL: 'http://127.0.0.1:18080/brouter'
      } as NodeJS.ProcessEnv)
    ).toBe('https://brouter.de/brouter')

    expect(
      resolveOnlineBRouterUrl({
        NODE_ENV: 'test',
        ROADPLAN_BROUTER_URL: 'https://evil.example.com/brouter'
      } as NodeJS.ProcessEnv)
    ).toBe('https://brouter.de/brouter')

    expect(
      resolveOnlineBRouterUrl({
        ROADPLAN_ALLOW_MULTI_INSTANCE: '1',
        ROADPLAN_BROUTER_URL: 'http://127.0.0.1:18080/brouter/'
      } as NodeJS.ProcessEnv)
    ).toBe('http://127.0.0.1:18080/brouter')

    const zones = [
      {
        zoneId: 'pz_home',
        name: 'Home Circle',
        shapeType: 'circle' as const,
        coordinates: [[121.48, 31.23]] as [number, number][],
        radiusM: 500,
        exitGates: [[121.486, 31.23]] as [number, number][],
        enabled: true,
        createdAt: new Date().toISOString()
      },
      {
        zoneId: 'pz_work',
        name: 'Work Poly',
        shapeType: 'polygon' as const,
        coordinates: [
          [121.52, 31.24],
          [121.53, 31.24],
          [121.53, 31.25],
          [121.52, 31.25],
          [121.52, 31.24]
        ] as [number, number][],
        radiusM: 0,
        exitGates: [],
        enabled: true,
        createdAt: new Date().toISOString()
      }
    ]

    // Start inside circle privacy zone (uses exitGate), end inside polygon privacy zone (projected outside), mid unchanged
    const san = sanitizeWaypointsForOnlineRouting(
      [
        [121.4805, 31.2302],
        [121.505, 31.238],
        [121.525, 31.245]
      ],
      zones
    )
    expect(san.redactedCount).toBe(2)
    expect(san.startStub).toEqual([121.4805, 31.2302])
    expect(san.endStub).toEqual([121.525, 31.245])
    expect(san.sanitizedWaypoints[0]).toEqual([121.486, 31.23])
    expect(san.sanitizedWaypoints[1]).toEqual([121.505, 31.238])
    // Projected polygon endpoint must lie outside [121.52..121.53, 31.24..31.25]
    expect(
      san.sanitizedWaypoints[2][0] < 121.52 ||
        san.sanitizedWaypoints[2][0] > 121.53 ||
        san.sanitizedWaypoints[2][1] < 31.24 ||
        san.sanitizedWaypoints[2][1] > 31.25
    ).toBe(true)

    // Verify BRouterService.route sends sanitized coords remotely & splices home stub locally
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-priv-route-'))
    const svc = new BRouterService(tmpDir, profilesDir)
    let queriedUrl = ''
    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url) => {
      if (url.includes('/brouter/profile/')) {
        return new Response(JSON.stringify({ profileid: 'custom_rp_priv' }), { status: 200 })
      }
      queriedUrl = url
      return new Response(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: {},
              geometry: {
                type: 'LineString',
                coordinates: [
                  [121.486, 31.23, 12],
                  [121.505, 31.238, 15]
                ]
              }
            }
          ]
        }),
        { status: 200 }
      )
    })

    const routed = await svc.route(
      [
        [121.4805, 31.2302],
        [121.505, 31.238]
      ],
      'cycle-main',
      undefined,
      undefined,
      [zones[0]]
    )
    expect(queriedUrl).not.toContain('121.4805')
    expect(queriedUrl).toContain('121.486000,31.230000')
    expect(routed.privacySanitized).toBe(true)
    expect(routed.warning).toBeUndefined()
    expect(routed.coordinates[0][0]).toBeCloseTo(121.4805, 4)
    expect(routed.coordinates[0][1]).toBeCloseTo(31.2302, 4)
    expect(routed.coordinates[0][2]).toBe(12)

    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('falls back to compiled nativeProfile when custom .brf times out on a >80km span', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-timeout-fb-'))
    const svc = new BRouterService(tmpDir, profilesDir)

    const seenProfiles: string[] = []
    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url) => {
      if (url.includes('/brouter/profile/')) {
        return new Response(JSON.stringify({ profileid: 'custom_rp_slow' }), { status: 200 })
      }
      const match = url.match(/profile=([^&]+)/)
      const prof = match?.[1] ?? ''
      seenProfiles.push(prof)
      if (prof.startsWith('custom_')) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }
      return new Response(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: {},
              geometry: {
                type: 'LineString',
                coordinates: [
                  [121.46006, 31.14098, 5],
                  [120.6, 30.65, 18],
                  [119.84672, 30.15671, 22]
                ]
              }
            }
          ]
        }),
        { status: 200 }
      )
    })

    const res = await svc.route(
      [
        [121.46006, 31.14098],
        [119.84672, 30.15671]
      ],
      'cycle-main'
    )

    expect(seenProfiles).toEqual(['custom_rp_slow', 'fastbike-asia-pacific'])
    expect(res.source).toBe('online-brouter')
    expect(res.coordinates.length).toBe(3)

    fs.rmSync(tmpDir, { recursive: true, force: true })
  })
})
