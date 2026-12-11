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
import { followedNationalRoad } from '../main/routing/national-roads'
import { auditStructureAccess, structureRetryNogos } from '../main/routing/structure-access'
import { structureClosures } from '../main/routing/structure-restrictions'
import { computeElevationStats, computeGeodesicLengthMeters, detectSteepGradeRisks, resolveRiskDistanceSpan } from '../shared/geo'
import { useAppStore } from '../renderer/src/store/useAppStore'
import type { Coord, FootprintSegment, RouteLeg } from '../shared/types'

function roadMessages(lon: number, lat: number) {
  return [
    ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
    [Math.round(lon * 1e6), Math.round(lat * 1e6), 12, 1000, 1100, 0, 0, 0, 0, 'highway=tertiary']
  ]
}

function routeResponse(coordinates: Coord[], edgeTags: (edge: number) => string): Response {
  const messages = [roadMessages(0, 0)[0], ...coordinates.slice(1).map(([lon, lat], i) =>
    [Math.round(lon * 1e6), Math.round(lat * 1e6), 0, 100, 1000, 0, 0, 0, 0, edgeTags(i)])]
  return new Response(JSON.stringify({ features: [{ properties: { messages }, geometry: { type: 'LineString', coordinates } }] }))
}

function profileAssignment(profile: string, name: string): string {
  const assignment = profile.split(/\r?\n/).filter((line) => !line.trimStart().startsWith('#')).join('\n')
    .split(/\n(?=(?:assign |---context:))/).find((statement) => statement.startsWith(`assign ${name} =`))
  return assignment?.slice(`assign ${name} =`.length).replace(/\s+/g, ' ').trim() ?? ''
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BRouter China Cycling Profiles, Risk Auditor, Climb Tiers & Nogo Blacklist', () => {
  const profilesDir = path.resolve(process.cwd(), 'resources', 'profiles')

  it('validates cycling-frontage-first.brf and cycling-main-road.brf rules and lookup vocabulary', () => {
    const content = fs.readFileSync(path.join(profilesDir, 'cycling-frontage-first.brf'), 'utf8')
    expect(content).toContain('assign badoneway =')
    expect(content).toContain('assign oneway_extra =')
    expect(content).toContain('assign direction_denies_bicycle =')
    expect(content).toContain('assign is_motor_trunk =')
    expect(content).toContain('assign elevationpenaltybuffer = 5')
    expect(content).toContain('assign uphillcostfactor =')
    expect(content).toContain('assign downhillcostfactor =')
    expect(content).toContain('highway=trunk|trunk_link')
    expect(content).toContain('highway=motorway|motorway_link')
    expect(content).toContain('considerTurnRestrictions = true')
    const executableLines = content
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n')
    // Must NOT contain unsupported BRouter lookups.dat tokens
    expect(executableLines).not.toMatch(/service=frontage|junction=circular|access=customers/)
    expect(executableLines).toContain('bridge=yes|movable')
    expect(executableLines).toContain('tunnel=yes')
    expect(executableLines).toContain('and highway= not route=ferry')
    expect(executableLines).toContain('highway=proposed|abandoned|construction')
    expect(executableLines).toContain('else 10000')
    expect(executableLines).toContain('else 3.8')
    expect(executableLines).not.toContain('else 4.0')

    const mainRoadContent = fs.readFileSync(path.join(profilesDir, 'cycling-main-road.brf'), 'utf8')
    expect(mainRoadContent).toContain('considerTurnRestrictions = true')
    expect(mainRoadContent).toContain('processUnusedTags = true')
    expect(mainRoadContent).toContain('assign uphillcost = 65')
    expect(mainRoadContent).toContain('assign downhillcost = 40')
  })

  it.each(['cycling-frontage-first', 'cycling-main-road'])('limits %s facility discounts to attached riding facilities', (name) => {
    const profile = fs.readFileSync(path.join(profilesDir, `${name}.brf`), 'utf8')
    const positiveFacilities = [profileAssignment(profile, 'has_protected_track'), profileAssignment(profile, 'hascycleway')]
      .join(' ').match(/cycleway(?::(?:left|right|both))?=[a-z_|]+/g) ?? []
    const values = new Set(positiveFacilities.flatMap((condition) => condition.split('=')[1].split('|')))
    expect(values).toEqual(new Set(['lane', 'track', 'opposite_lane', 'opposite_track', 'share_busway', 'shared_lane']))
    expect(profileAssignment(profile, 'is_standalone_cycleway')).toBe('or highway=cycleway bicycle_road=yes')
    expect(profileAssignment(profile, 'cycleway_discount')).toBe('if and is_classified_road hascycleway then ( if has_protected_track then -0.10 else -0.05 ) else 0')
    expect(profileAssignment(profile, 'costfactor')).toContain('max 1 ( add road_cost cycleway_discount )')
  })

  it.each([['cycling-frontage-first', '0.60', '0.15'], ['cycling-main-road', '1.00', '0.30']])(
    'applies %s flat surface penalties and treats known paved tracks as paved', (name, roughPenalty, mildPenalty) => {
      const profile = fs.readFileSync(path.join(profilesDir, `${name}.brf`), 'utf8')
      expect(profileAssignment(profile, 'is_paved_surface')).toBe('surface=paved|asphalt|concrete|paving_stones')
      expect(profileAssignment(profile, 'is_unpaved_way')).toContain('and highway=track not is_paved_surface')
      expect(profileAssignment(profile, 'is_mild_rough_surface')).toBe('surface=compacted|fine_gravel')
      expect(profileAssignment(profile, 'surface_penalty')).toContain(`if is_rough_surface then ${roughPenalty}`)
      expect(profileAssignment(profile, 'surface_penalty')).toContain(`if is_mild_rough_surface then ${mildPenalty}`)
      expect(profileAssignment(profile, 'costfactor')).toContain('surface_penalty')
    })

  it.each(['cycling-frontage-first', 'cycling-main-road'])('exempts bike evidence from the %s motor-trunk penalty', (name) => {
    const profile = fs.readFileSync(path.join(profilesDir, `${name}.brf`), 'utf8')
    expect(profileAssignment(profile, 'is_motor_trunk')).toContain('and ( not has_bike_access_evidence )')
  })

  it('keeps main-road motor trunks dearer than tertiary and sets traffic signals to 55', () => {
    const profile = fs.readFileSync(path.join(profilesDir, 'cycling-main-road.brf'), 'utf8')
    const roadCost = profileAssignment(profile, 'road_cost')
    expect(roadCost).toContain('if is_motor_trunk then 1.85')
    expect(roadCost).toContain('if highway=tertiary|tertiary_link then 1.40')
    expect(profile).toContain('else if highway=traffic_signals then 55')
  })

  it('sets separate primary and secondary costs in the frontage profile', () => {
    const profile = fs.readFileSync(path.join(profilesDir, 'cycling-frontage-first.brf'), 'utf8')
    const roadCost = profileAssignment(profile, 'road_cost')
    expect(roadCost).toContain('if highway=primary|primary_link then 1.26')
    expect(roadCost).toContain('if highway=trunk|trunk_link then 1.34')
    expect(roadCost).toContain('if highway=secondary|secondary_link then 1.05')
  })

  it.each(['cycling-frontage-first', 'cycling-main-road'])('preserves hard access checks before %s slope and structure costs', (name) => {
    const profile = fs.readFileSync(path.join(profilesDir, `${name}.brf`), 'utf8')
    expect(profileAssignment(profile, 'requires_sidepath')).toBe('bicycle=use_sidepath')
    expect(profileAssignment(profile, 'is_private')).toContain('if or requires_sidepath bicycle=no|private|dismount|permit then true')
    expect(profileAssignment(profile, 'is_motor_tunnel')).toContain('and ( not has_bike_access_evidence ) ( or is_motor_oneway or is_high_exposure lanes=2 )')
    expect(profileAssignment(profile, 'structure_penalty')).toContain('if is_motor_tunnel then 4.0')
    expect(profileAssignment(profile, 'costfactor')).toMatch(/^if .+is_private.+ then 10000 else /)
    expect(profileAssignment(profile, 'elevationbufferreduce')).toBe('0.333')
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

  it.each(structureClosures.map((rule) => [rule.id, rule] as const))(
    'enforces the published rule on the %s motor carriageway in both directions',
    (_id, rule) => {
      for (const axis of rule.axes) {
        for (const slice of [axis, [...axis].reverse()]) {
          const tags = `highway=${rule.roadClass} ${rule.kind}=yes bicycle=yes`
          const risks = auditStructureAccess([{ distM: 1000, tags, slice }], slice)
          expect(risks).toEqual([expect.objectContaining({ kind: rule.kind, access: 'prohibited', sourceUrl: rule.sourceUrl })])
        }
      }
    }
  )

  it('keeps a cycleway separate when its coordinates overlap the motor carriageway', () => {
    const { axes: [slice] } = structureClosures.find(({ id }) => id === 'XM04')!
    const row = { distM: 1000, tags: 'highway=cycleway bridge=yes bicycle=designated', slice }
    expect(auditStructureAccess([row], slice)).toEqual([])
    expect(auditStructureAccess([{ ...row, tags: 'highway=cycleway bridge=yes access=no' }], slice))
      .toEqual([expect.objectContaining({ access: 'prohibited' })])
  })

  it('does not extend the Shantou tunnel closure to the surface sailing along the same coordinates', () => {
    const { axes: [slice] } = structureClosures.find(({ id }) => id === 'ST01')!
    expect(auditStructureAccess([{ distM: 3000, tags: 'route=ferry bicycle=yes', slice }], slice)).toEqual([])
  })

  it('keeps the ground street that crosses both deep tunnel bores between their portals, in either direction', () => {
    // OSM 933875106 is an ordinary tertiary road above the two Haicang tunnel bores.
    const street: Coord[] = [[118.105604, 24.521503], [118.105029, 24.521430], [118.104855, 24.521430],
      [118.104293, 24.521489], [118.103987, 24.521503], [118.103734, 24.521488], [118.103529, 24.521466],
      [118.103374, 24.521429], [118.102301, 24.521085]]
    for (const slice of [street, [...street].reverse()]) {
      const check = (tags: string) => auditStructureAccess([{ tags, distM: 342, slice }], slice)
      expect(check('highway=tertiary oneway=yes')).toEqual([])
      for (const tags of ['', 'highway=trunk', 'highway=trunk_link', 'highway=tertiary layer=-2']) {
        expect(check(tags)).toContainEqual(expect.objectContaining({ kind: 'tunnel', access: 'unverified' }))
      }
    }
  })

  it('keeps a close parallel street or unmarked approach to a motor-only portal unresolved', () => {
    const [portal, next] = structureClosures.find((rule) => rule.id === 'XM03')!.axes[0]
    const parallel: Coord[] = [portal, next].map(([x, y]) => [x, y + 0.000015])
    for (const tags of ['highway=tertiary', 'highway=trunk_link']) {
      expect(auditStructureAccess([{ tags, distM: 187, slice: parallel }], parallel))
        .toContainEqual(expect.objectContaining({ kind: 'tunnel', access: 'unverified' }))
    }
  })

  it('separates parallel carriageways and applies the bicycle restriction in the actual direction of travel', () => {
    const rule = structureClosures.find((r) => r.id === 'ST01')!
    // A separate trunk on the same level, roughly ten metres west of the recorded bore.
    const parallel: Coord[] = rule.axes[0].slice(0, 3).map(([lon, lat]) => [lon - 0.00011, lat])
    const check = (reverse: boolean, roadClass: string = rule.roadClass, road = parallel) => {
      const slice = reverse ? [...road].reverse() : road
      const tags = `highway=${roadClass} tunnel=yes layer=-1 bicycle:forward=yes bicycle:backward=no${reverse ? ' reversedirection=yes' : ''}`
      return auditStructureAccess([{ tags, distM: 245, slice }], slice)
    }
    expect(check(false)).toEqual([expect.objectContaining({ access: 'unverified' })])
    const backward = check(true)
    expect(backward).toEqual([expect.objectContaining({ access: 'prohibited', coordinates: [...parallel].reverse() })])
    expect(backward[0].sourceUrl).toBeUndefined()
    const adjacent: Coord[] = rule.axes[0].slice(0, 3).map(([lon, lat]) => [lon - 0.000025, lat])
    expect(check(false, 'primary', adjacent)[0]?.access).toBe('unverified')
    expect(check(true, 'primary', adjacent)[0]?.access).toBe('prohibited')
  })

  it('uses the applicable permission and does not treat tags about structure or physical design as a ban', () => {
    const slice: Coord[] = [[117.9526, 24.158], [117.9681, 24.178]]
    const check = (tags: string) => auditStructureAccess([{ distM: 2500, tags, slice }], slice)
    expect(check('highway=trunk bridge=yes lanes=6 maxspeed=80 expressway=yes')).toEqual([])
    expect(check('highway=primary tunnel=yes access=no bicycle:forward=designated')).toEqual([])
    expect(check('highway=primary tunnel=yes access=no bicycle:forward=designated reversedirection=yes'))
      .toEqual([expect.objectContaining({ access: 'prohibited' })])
    expect(check('highway=primary bridge=yes bicycle=yes bicycle:forward=no'))
      .toEqual([expect.objectContaining({ access: 'prohibited' })])
    expect(check('highway=primary tunnel=yes access:conditional=no @ (Mo-Fr 06:00-18:00) bicycle=yes')).toEqual([])
    expect(check('highway=trunk tunnel=yes bicycle=no bicycle:conditional=yes @ (Sa-Su 09:00-15:00)'))
      .toEqual([expect.objectContaining({ access: 'unverified' })])
    expect(check('highway=trunk tunnel=yes bicycle=dismount')).toEqual([expect.objectContaining({ access: 'prohibited' })])
    expect(structureRetryNogos(check('highway=trunk tunnel=yes bicycle:conditional=no @ (18:00-06:00)'))).toEqual([])
  })

  it('does not infer a national-road match from a crossing at right angles', () => {
    const road: [number, number][] = [[117.95, 24.16], [117.97, 24.16]]
    const route: Coord[] = [[117.96, 24.15955], [117.96, 24.16045]]
    expect(followedNationalRoad(route, new Map([['G228', [{ ref: 'G228', coordinates: road }]]]), 64, new Set()))
      .toBeUndefined()
  })

  it('retries a confirmed motor-carriageway closure and accepts a separately tagged cycling line', async () => {
    const { axes: [slice] } = structureClosures.find(({ id }) => id === 'GZ04')!
    const waypoints: [number, number][] = [slice[0], slice.at(-1)!].map(([lon, lat]) => [lon, lat])
    const urls: string[] = []
    const service = new BRouterService(os.tmpdir(), profilesDir)
    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url) => {
      if (url.includes('/profile/')) return Response.json({ profileid: 'custom_test' })
      urls.push(url)
      const alternate = url.includes('alternativeidx=1')
      const messages = roadMessages(...waypoints[1])
      messages[1][9] = alternate ? 'highway=cycleway tunnel=yes bicycle=yes' : 'highway=primary tunnel=yes'
      return Response.json({
        type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: slice }, properties: { messages } }]
      })
    })
    const result = await service.route(waypoints, 'cycle-main')
    expect(result.source).toBe('online-brouter')
    expect(result.risks).toEqual([])
    expect(result.warning).toContain('已绕开禁骑路段')
    expect(urls.some((url) => url.includes('alternativeidx=1'))).toBe(true)
    expect(urls.some((url) => /,6(?:&|\|)/.test(url))).toBe(true)
  })

  it('keeps a route as a draft when an access row does not match its geometry', async () => {
    const waypoints: [number, number][] = [[117.9526, 24.158], [117.9681, 24.178]]
    const service = new BRouterService(os.tmpdir(), profilesDir)
    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url) => {
      if (url.includes('/profile/')) return Response.json({ profileid: 'custom_test' })
      const messages = roadMessages(117.91, 24.14)
      messages[1][9] = 'highway=trunk bridge=yes bicycle=no'
      return Response.json({
        type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: waypoints }, properties: { messages } }]
      })
    })
    const result = await service.route(waypoints, 'cycle-main')
    expect(result.source).toBe('direct')
    expect(result.warning).toContain('道路通行资料不完整')
    expect(result.risks).toEqual([])
  })

  it('audits true contraflow, conditional tunnels and steep grades even with a historical footprint', () => {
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
              ['121492000', '31230000', '12', '380', '6500', '0', '0', '0', '0',
                'highway=primary tunnel=yes bicycle:conditional=yes @ (08:00-12:00); no @ (12:00-18:00)'],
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
    expect(audit2.needsManualVerify).toBe(true)
    expect(audit2.risks.find((r) => r.kind === 'tunnel')?.access).toBe('unverified')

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

  it('routes online with a built-in profile, climb preferences and no-go points in one request', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-brouter-'))
    const service = new BRouterService(tmpDir, profilesDir)

    const sampleGeoJson = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { messages: roadMessages(118.0955, 24.5918) },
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

    const fetch = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url, init) => {
      const request = new URL(url)
      expect(request.pathname).toBe('/brouter')
      expect(init?.method ?? 'GET').toBe('GET')
      expect(init?.body).toBeUndefined()
      expect(request.searchParams.get('profile')).toBe('trekking')
      expect(request.searchParams.get('profile:uphillcost')).toBe('145')
      expect(request.searchParams.get('profile:processUnusedTags')).toBe('1')
      expect(request.searchParams.get('nogos')?.split('|')).toContain('118.090000,24.585000,120')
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

    expect(fetch).toHaveBeenCalledTimes(1)
    expect(res.source).toBe('online-brouter')
    expect(res.coordinates.length).toBe(2)

    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('uses the two mapped portals across tunnel rows and route chunks in both directions', async () => {
    const coords: Coord[] = Array.from({ length: 13 }, (_, i): Coord => [20 + i / 1000, i === 3 ? 40.0005 : 40,
      i <= 1 ? 10 : i >= 11 ? 15 : i % 2 ? 220 : -30])
    const point = (i: number): [number, number] => [coords[i][0], coords[i][1]]
    const mockRoute = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url) => {
      const stops = new URL(url).searchParams.get('lonlats')!.split('|')
      const index = (stop: string) => Math.round((Number(stop.split(',')[0]) - 20) * 1000)
      const start = index(stops[0]), end = index(stops.at(-1)!)
      const line = coords.slice(Math.min(start, end), Math.max(start, end) + 1)
      if (start > end) line.reverse()
      if (start === 6 && end === 12) line[0] = [coords[6][0] + 0.000005, coords[6][1], coords[6][2]!]
      return routeResponse(line, (i) => {
        const edge = start < end ? start + i : start - i - 1
        return edge === 0 || edge === 11 ? 'highway=cycleway' :
          edge < 6 ? 'highway=cycleway tunnel=yes' : 'highway=cycleway tunnel=yes lit=yes'
      })
    })
    const service = new BRouterService(os.tmpdir(), profilesDir)
    const out = await service.route([point(0), point(2), point(6), point(12)], 'cycle-frontage')
    expect(mockRoute).toHaveBeenCalledTimes(2)
    expect(out.coordinates.map(([lon, lat]) => [lon, lat])).toEqual(coords.map(([lon, lat]) => [lon, lat]))
    expect(out).toMatchObject({ ascentM: 5, descentM: 0 })
    expect(out.risks?.some(({ kind }) => kind === 'steep')).toBe(false)
    const expectedGrade = 500 / computeGeodesicLengthMeters(coords.slice(1, 12))
    for (const sample of computeElevationStats(out.coordinates).samples.slice(2, 12)) {
      expect(sample.gradePct).toBeCloseTo(expectedGrade, 8)
    }

    const backward = await service.route([point(12), point(0)], 'cycle-frontage')
    expect(backward).toMatchObject({ ascentM: 0, descentM: 5 })
    expect(computeElevationStats(backward.coordinates).samples[3].gradePct).toBeCloseTo(-expectedGrade, 8)

    const clipped = await service.route([point(4), point(12)], 'cycle-frontage')
    expect(clipped.coordinates.slice(0, -2).every((point) => point[2] === undefined)).toBe(true)
    expect(clipped.coordinates.at(-2)?.[2]).toBe(15)
    expect(clipped).toMatchObject({ ascentM: 0, descentM: 0, auditIncomplete: true })
  })

  it('uses the bridge deck endpoints above a canyon and the shared entrance of the next tunnel', async () => {
    const coords: Coord[] = [
      [20.000, 45, 120], [20.001, 45, 120], [20.006, 45, 20], [20.011, 45, 132],
      [20.013, 45, 200], [20.021, 45, 108], [20.022, 45, 108]
    ]
    const tags = ['', ' bridge=yes', ' bridge=yes', ' tunnel=yes', ' tunnel=yes', '']
    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async () => routeResponse(coords, (i) => `highway=cycleway${tags[i]}`))
    const service = new BRouterService(os.tmpdir(), profilesDir)
    const result = await service.route([[20.000, 45], [20.022, 45]], 'cycle-frontage')

    expect(computeElevationStats(coords).samples[2].gradePct).toBeLessThan(-25)
    expect(result).toMatchObject({ ascentM: 12, descentM: 24 })
    expect(result.coordinates[2][2]).toBeCloseTo(126, 8)
    expect(result.coordinates[3]).toEqual([20.011, 45, 132])
    const samples = computeElevationStats(result.coordinates).samples
    expect(samples[2].gradePct).toBeCloseTo(1200 / computeGeodesicLengthMeters(coords.slice(1, 4)), 8)
    expect(samples[3].gradePct).toBeCloseTo(samples[2].gradePct!, 8)
    expect(samples[4].gradePct).toBeCloseTo(-2400 / computeGeodesicLengthMeters(coords.slice(3, 6)), 8)
    expect(samples[5].gradePct).toBeCloseTo(samples[4].gradePct!, 8)
    expect(result.risks?.some(({ kind }) => kind === 'steep')).toBe(false)
  })

  it('uses the modeled native slope when both waypoints are inside a tunnel', async () => {
    const coordinates: Coord[] = [[20, 40, 10], [20.001, 40, 11.75], [20.002, 40, 13.5]]
    const points: [number, number][] = [[20, 40], [20.002, 40]]
    const fetch = vi.spyOn(netFetch, 'fetchWithProxy')
    const response = () => routeResponse(coordinates, () => 'highway=cycleway tunnel=yes roadplan:structure_grade=0.02')
    fetch.mockImplementation(async () => response())
    const service = new BRouterService(os.tmpdir(), profilesDir)
    const localService = service as unknown as { localRunning: boolean }
    localService.localRunning = true
    const local = await service.route(points, 'cycle-frontage')
    expect(local).toMatchObject({ source: 'local-brouter', ascentM: 3, descentM: 0 })
    expect(local.auditIncomplete).toBeUndefined()
    const { samples } = computeElevationStats(local.coordinates)
    expect(samples[1].gradePct).toBeCloseTo(2, 8)
    expect(samples[2].gradePct).toBeCloseTo(2, 8)

    localService.localRunning = false
    const online = await service.route(points, 'cycle-frontage')
    expect(online.source).toBe('online-brouter')
    expect(online.coordinates.every((point) => point[2] === undefined)).toBe(true)
  })

  it('computes separate slopes on either side of the shared endpoint of two bridges', async () => {
    const coordinates: Coord[] = [
      [20, 40, 100], [20.001, 40, 100], [20.002, 40, 110], [20.003, 40, 130],
      [20.004, 40, 120], [20.005, 40, 100], [20.006, 40, 100]
    ]
    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async () => routeResponse(coordinates, (i) =>
      i === 0 || i === 5 ? 'highway=cycleway' : `highway=cycleway bridge=yes roadplan:structure_grade=${i < 3 ? 0.176 : -0.176}`))
    const service = new BRouterService(os.tmpdir(), profilesDir)
    const localService = service as unknown as { localRunning: boolean }
    localService.localRunning = true
    const result = await service.route([[20, 40], [20.006, 40]], 'cycle-frontage')
    expect(result).toMatchObject({ source: 'local-brouter', ascentM: 30, descentM: 30 })
    expect(result.coordinates[3][2]).toBe(130)
    expect(result.coordinates[2][2]).toBeCloseTo(115, 7)
    expect(result.coordinates[4][2]).toBeCloseTo(115, 7)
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
              properties: { messages: roadMessages(121.505, 31.238) },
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
    expect(routed.warning).toContain('隐私区端点采用本地直连')
    expect(routed.parts?.some((part) => part.source === 'direct')).toBe(true)
    expect(routed.coordinates[0][0]).toBeCloseTo(121.4805, 4)
    expect(routed.coordinates[0][1]).toBeCloseTo(31.2302, 4)
    expect(routed.coordinates[0][2]).toBeUndefined()
    expect(routed.coordinates[1][2]).toBe(12)

    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('retains the general cycling baseline when the optional main-road profile times out', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-timeout-fb-'))
    const svc = new BRouterService(tmpDir, profilesDir)

    const seenProfiles: string[] = []
    vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url) => {
      const prof = new URL(url).searchParams.get('profile') ?? ''
      seenProfiles.push(prof)
      if (prof === 'fastbike') {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }
      return new Response(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { messages: roadMessages(119.84672, 30.15671) },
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

    expect(seenProfiles).toEqual(['trekking', 'fastbike'])
    expect(res.source).toBe('online-brouter')
    expect(res.coordinates.length).toBe(3)
    expect(res.parts?.[0].profile).toBe('trekking')
    expect(res.strategyEvaluation?.baseline).toBe('available-routes')

    fs.rmSync(tmpDir, { recursive: true, force: true })
  })
})
