import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { auditRouteRisks } from '../main/routing/brouter-service'
import { detectSteepGradeRisks } from '../shared/geo'
import type { Coord, FootprintSegment } from '../shared/types'

/**
 * Minimal deterministic evaluator for BRouter .brf way-context expressions
 * supporting `assign`, `if/then/else`, `and/or/not`, `equal`, `min`, `max`, `add`, `multiply`,
 * and `key=val1|val2` tag matching against synthetic OSM tag maps.
 */
function evaluateBrfWayVars(
  brfContent: string,
  tags: Record<string, string>,
  preferences: Record<string, number> = {}
): Record<string, number> {
  const wayMatch = brfContent.match(/---context:way([\s\S]*?)(?:---context:node|$)/)
  if (!wayMatch) throw new Error('Missing ---context:way in .brf')
  const rawBody = wayMatch[1]
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')

  // Tokenize parentheses cleanly
  const tokens = rawBody.replace(/([()])/g, ' $1 ').trim().split(/\s+/).filter(Boolean)
  const vars: Record<string, number> = { roadplan_strategy: 0, roadplan_tunnel_pref: 0, roadplan_ferry_pref: 0, ...preferences }

  let pos = 0
  const expectToken = (expected: string) => {
    const actual = tokens[pos++]
    if (actual !== expected) throw new Error(`Expected ${expected} in .brf expression, found ${actual ?? 'EOF'}`)
  }
  const parseExpr = (): number => {
    const tok = tokens[pos++]
    if (tok === undefined) throw new Error('Unexpected EOF in .brf expression')
    if (tok === '(') {
      const val = parseExpr()
      expectToken(')')
      return val
    }
    if (tok === 'if') {
      const cond = parseExpr()
      expectToken('then')
      const tVal = parseExpr()
      expectToken('else')
      const fVal = parseExpr()
      return cond !== 0 ? tVal : fVal
    }
    if (tok === 'or') {
      const a = parseExpr()
      const b = parseExpr()
      return a !== 0 || b !== 0 ? 1 : 0
    }
    if (tok === 'and') {
      const a = parseExpr()
      const b = parseExpr()
      return a !== 0 && b !== 0 ? 1 : 0
    }
    if (tok === 'not') {
      return parseExpr() === 0 ? 1 : 0
    }
    if (tok === 'equal') {
      return parseExpr() === parseExpr() ? 1 : 0
    }
    if (tok === 'min') {
      return Math.min(parseExpr(), parseExpr())
    }
    if (tok === 'max') {
      return Math.max(parseExpr(), parseExpr())
    }
    if (tok === 'add') {
      return parseExpr() + parseExpr()
    }
    if (tok === 'multiply') {
      return parseExpr() * parseExpr()
    }
    if (tok === 'true') return 1
    if (tok === 'false') return 0
    if (/^-?\d+(?:\.\d+)?$/.test(tok)) return Number(tok)
    if (tok in vars) return vars[tok]
    if (tok.includes('=')) {
      const eqIdx = tok.indexOf('=')
      const k = tok.slice(0, eqIdx)
      const valList = tok.slice(eqIdx + 1)
      const actual = tags[k] ?? ''
      if (valList === '') {
        return actual === '' ? 1 : 0
      }
      return valList.split('|').includes(actual) ? 1 : 0
    }
    throw new Error(`Unsupported .brf expression token ${tok}`)
  }

  while (pos < tokens.length) {
    expectToken('assign')
    const name = tokens[pos++]
    if (!name) throw new Error('Missing .brf assignment name')
    expectToken('=')
    vars[name] = parseExpr()
  }
  return vars
}

describe('BRouter Routing Regression Benchmarks (Xiamen, Shanghai, Contrived & Pamir)', () => {
  const profilesDir = path.resolve(process.cwd(), 'resources', 'profiles')
  const frontageBrf = fs.readFileSync(path.join(profilesDir, 'cycling-frontage-first.brf'), 'utf8')
  const mainRoadBrf = fs.readFileSync(path.join(profilesDir, 'cycling-main-road.brf'), 'utf8')
  const distanceBrf = fs.readFileSync(path.join(profilesDir, 'cycling-distance.brf'), 'utf8')

  it.each([
    ['distance', distanceBrf], ['main', mainRoadBrf], ['frontage', frontageBrf]
  ])('%s keeps hard exclusions ahead of crossing preferences', (_, profile) => {
    const preferred = { roadplan_tunnel_pref: 100, roadplan_ferry_pref: 20 }
    const tunnel = { highway: 'primary', tunnel: 'yes' }
    const ferry = { route: 'ferry' }
    const evalWay = (tags: Record<string, string>, settings = preferred) => evaluateBrfWayVars(profile, tags, settings)
    const exclusions: Record<string, string>[] = [{ bicycle: 'no' }, { access: 'no' }, { highway: 'motorway' }, { motorroad: 'yes' }]
    for (const tags of [tunnel, ferry]) {
      for (const deny of exclusions) expect(evalWay({ ...tags, ...deny }).costfactor).toBe(10000)
    }
    const legal = { ...tunnel, bicycle: 'yes' }
    expect(evalWay(legal, { ...preferred, roadplan_tunnel_pref: 200 }).costfactor).toBeGreaterThan(evalWay(legal).costfactor)
    const exposed = { ...tunnel, lanes: '3' }
    expect(evalWay(exposed).costfactor).toBe(evalWay(exposed, { ...preferred, roadplan_tunnel_pref: 0 }).costfactor)
    const bridge = { highway: 'primary', bridge: 'yes' }
    for (const mode of ['yes', 'dismount', '']) {
      const sailing = { ...ferry, bicycle: mode }
      const cost = (tags: Record<string, string>, pref: number) => {
        const vars = evalWay(tags, { ...preferred, roadplan_ferry_pref: pref })
        return vars.costfactor * 1000 + vars.initialcost
      }
      expect(cost(sailing, 0)).toBeGreaterThan(cost(bridge, 0))
      expect(cost(sailing, 20)).toBeLessThan(cost(bridge, 20))
    }
  })

  it('keeps the traffic preference on Xiamen approaches and applies the published ban to the main carriageway', () => {
    const xiamenBridgeTags = {
      highway: 'primary',
      lanes: '3',
      bridge: 'yes',
      oneway: 'yes'
    }
    const haidiSecondaryTags = {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt'
    }
    const dedicatedCyclewayTags = {
      highway: 'cycleway',
      surface: 'asphalt'
    }

    const bridgeVars = evaluateBrfWayVars(frontageBrf, xiamenBridgeTags)
    const haidiVars = evaluateBrfWayVars(frontageBrf, haidiSecondaryTags)
    const cycleVars = evaluateBrfWayVars(frontageBrf, dedicatedCyclewayTags)

    expect(bridgeVars.initialcost).toBe(0)
    expect(bridgeVars.costfactor).toBeGreaterThan(haidiVars.costfactor)
    expect(bridgeVars.costfactor).toBeCloseTo(evaluateBrfWayVars(frontageBrf, { ...xiamenBridgeTags, bridge: 'no' }).costfactor + 0.70)
    expect(cycleVars.is_standalone_cycleway).toBe(1)
    expect(cycleVars.costfactor).toBe(1)

    // A saved ride does not establish current permission on a motor bridge.
    const coords: Coord[] = [
      [118.090086, 24.56607, 12],
      [118.104829, 24.553003, 18]
    ]
    const gj: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            messages: [
              ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
              ['118104829', '24553003', '18', '2100', '1300', '0', '0', '0', '0', 'highway=primary lanes=3 bridge=yes oneway=yes']
            ]
          },
          geometry: { type: 'LineString', coordinates: coords }
        }
      ]
    }
    const flagged = auditRouteRisks(gj, coords)
    expect(flagged.needsManualVerify).toBe(true)
    expect(flagged.risks.map((r) => r.kind)).toContain('bridge')

    const acceptedBridge: FootprintSegment = {
      segmentId: 'seg_xiamen_bridge_accepted',
      status: 'accepted',
      kind: 'cycling',
      roadRole: 'main',
      direction: 'forward',
      layerLevel: 0,
      passes: 1,
      lengthM: 2050,
      osmWayIds: [],
      journeyId: null,
      recordId: null,
      notes: '',
      coordinates: coords,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    const rechecked = auditRouteRisks(gj, coords, [acceptedBridge])
    expect(rechecked.needsManualVerify).toBe(true)
    expect(rechecked.risks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'bridge', access: 'prohibited' })
    ]))
  })

  it('hard-blocks an explicitly restricted tunnel and keeps legal ferries and bike tunnels routable', () => {
    const motorTunnelTags = {
      highway: 'trunk',
      tunnel: 'yes',
      lanes: '3',
      oneway: 'yes',
      bicycle: 'no'
    }
    const ferryTags = {
      route: 'ferry',
      bicycle: 'yes'
    }
    const bikeTunnelTags = {
      highway: 'secondary',
      tunnel: 'yes',
      bicycle: 'yes'
    }

    const tVars = evaluateBrfWayVars(frontageBrf, motorTunnelTags)
    const fVars = evaluateBrfWayVars(frontageBrf, ferryTags)
    const btVars = evaluateBrfWayVars(frontageBrf, bikeTunnelTags)

    expect(tVars.costfactor).toBe(10000)
    expect(fVars.costfactor).toBeCloseTo(2.2, 2)
    expect(fVars.initialcost).toBe(750)
    expect(btVars.costfactor).toBeLessThan(2)

    const coords: Coord[] = [
      [121.49, 31.235, 5],
      [121.50, 31.235, -15],
      [121.51, 31.235, 5]
    ]
    const gj: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            messages: [
              ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
              ['121500000', '31235000', '-15', '950', '6500', '0', '0', '0', '0', 'highway=trunk tunnel=yes bicycle=no'],
              ['121510000', '31235000', '5', '950', '1100', '0', '0', '0', '0', 'highway=secondary tunnel=yes bicycle=yes']
            ]
          },
          geometry: { type: 'LineString', coordinates: coords }
        }
      ]
    }
    const audit = auditRouteRisks(gj, coords)
    const tunnels = audit.risks.filter((r) => r.kind === 'tunnel')
    expect(tunnels.length).toBe(1)
    expect(tunnels[0].access).toBe('prohibited')
    expect(tunnels[0].distanceM).toBe(950)
  })

  it('Scenario 3 (Contraflow Detection): forbids arterial contraflow, penalizes walking-speed street contraflow, and ignores two-way roads', () => {
    const arterialContraflow = evaluateBrfWayVars(mainRoadBrf, {
      highway: 'trunk',
      oneway: 'yes',
      reversedirection: 'yes'
    })
    const localContraflow = evaluateBrfWayVars(frontageBrf, {
      highway: 'residential',
      oneway: 'yes',
      reversedirection: 'yes'
    })
    const twoWayRoad = evaluateBrfWayVars(frontageBrf, {
      highway: 'secondary',
      reversedirection: 'yes'
    })
    const contraBikeExempt = evaluateBrfWayVars(frontageBrf, {
      highway: 'residential',
      oneway: 'yes',
      'oneway:bicycle': 'no',
      reversedirection: 'yes'
    })

    expect(arterialContraflow.costfactor).toBe(10000)
    expect(localContraflow.oneway_extra).toBe(3.8)
    expect(localContraflow.costfactor).toBeCloseTo(5.12, 2)
    expect(twoWayRoad.badoneway).toBe(0)
    expect(twoWayRoad.oneway_extra).toBe(0)
    expect(contraBikeExempt.badoneway).toBe(0)
    expect(contraBikeExempt.oneway_extra).toBe(0)
    const forwardBikeExempt = evaluateBrfWayVars(frontageBrf, {
      highway: 'residential',
      oneway: '-1',
      'oneway:bicycle': 'no'
    })
    expect(forwardBikeExempt.badoneway).toBe(0)

    const coords: Coord[] = [
      [114.48, 36.61, 50],
      [114.482, 36.61, 50],
      [114.484, 36.61, 50],
      [114.486, 36.61, 50]
    ]
    const gj: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            messages: [
              ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
              ['114482000', '36610000', '50', '180', '1050', '0', '0', '0', '0', 'highway=secondary reversedirection=yes'],
              ['114484000', '36610000', '50', '180', '4900', '0', '0', '0', '0', 'highway=residential oneway=yes reversedirection=yes'],
              ['114486000', '36610000', '50', '180', '1100', '0', '0', '0', '0', 'highway=residential oneway=yes oneway:bicycle=no reversedirection=yes']
            ]
          },
          geometry: { type: 'LineString', coordinates: coords }
        }
      ]
    }
    const audit = auditRouteRisks(gj, coords)
    const contraflows = audit.risks.filter((r) => r.kind === 'contraflow')
    expect(contraflows.length).toBe(1)
    expect(contraflows[0].distanceM).toBe(180)
  })

  it('distinguishes legal access, pedestrian facilities, protected tracks, painted lanes, and rough surfaces', () => {
    const evalWay = (tags: Record<string, string>) => evaluateBrfWayVars(frontageBrf, tags)
    const viaduct = { highway: 'trunk', bridge: 'yes', maxspeed: '80' }
    const viaductRoadCost = evalWay({ ...viaduct, bridge: 'no' }).costfactor
    const viaductBikeCost = evalWay({ ...viaduct, bicycle: 'yes' }).costfactor
    expect(evalWay({ ...viaduct, foot: 'yes', sidewalk: 'both' }).costfactor).toBeCloseTo(viaductRoadCost + 0.70)
    expect(viaductBikeCost).toBeCloseTo(1.34 + 0.35)
    expect(viaductBikeCost).toBeLessThan(viaductRoadCost)
    expect(evalWay({ ...viaduct, 'cycleway:right': 'track' }).costfactor).toBeCloseTo(viaductBikeCost - 0.10)
    expect(evalWay({ ...viaduct, 'cycleway:right': 'lane' }).costfactor).toBeCloseTo(viaductBikeCost - 0.05)
    expect(evalWay({ ...viaduct, bicycle: 'no', 'cycleway:right': 'track' }).costfactor).toBe(10000)
    expect(evalWay({ highway: 'service', access: 'no', bicycle: 'permissive' }).costfactor).toBeLessThan(10000)
    expect(evalWay({ highway: 'service', vehicle: 'no' }).costfactor).toBe(10000)
    expect(evalWay({ highway: 'secondary', tunnel: 'yes', lanes: '3' }).costfactor).toBeCloseTo(
      evalWay({ highway: 'secondary', lanes: '3' }).costfactor + 5.5
    )
    expect(evalWay({ highway: 'secondary', oneway: 'yes', reversedirection: 'yes' }).costfactor).toBe(10000)
    const way = { highway: 'primary', lanes: '2', surface: 'asphalt' }
    expect(evalWay({ ...way, surface: 'gravel' }).costfactor).toBeGreaterThan(evalWay(way).costfactor)
    expect(evalWay({ ...way, maxspeed: '80' }).costfactor).toBeGreaterThan(evalWay(way).costfactor)
  })

  it('Scenario 4 (Pamir Switchback Climbs & DEM Spike Rejection): bridges <=150m switchback flats and ignores >35% spikes', () => {
    // Construct ~150m per step eastbound (~0.0014 deg lon at lat 38N ~= 123m)
    const pts: Coord[] = [
      [71.3000, 38.2000, 2000],
      [71.3015, 38.2000, 2013], // ~131m, +13m (~9.9% steep)
      [71.3030, 38.2000, 2026], // ~131m, +13m (~9.9% steep)
      [71.3043, 38.2000, 2027], // ~114m switchback flat gap (+0.9% <= 150m -> bridged!)
      [71.3058, 38.2000, 2041], // ~131m, +14m (~10.7% steep)
      [71.3071, 38.2000, 2115], // ~114m, +74m (~65% DEM spike -> rejected!)
      [71.3086, 38.2000, 2042]  // ~131m, -73m (~-55% DEM spike -> rejected!)
    ]

    const steep = detectSteepGradeRisks(pts)
    expect(steep.length).toBe(1)
    expect(steep[0].distanceM).toBeGreaterThanOrEqual(450)
    expect(steep[0].maxGradePct).toBeLessThan(15)
    expect(steep[0].maxGradePct).toBeGreaterThanOrEqual(9.5)
  })

  it('keeps fixed uphill costs on both road profiles', () => {
    const extractGlobal = (brf: string) => {
      const uphillcost = Number(brf.match(/assign\s+uphillcost\s*=\s*([\d.]+)/)?.[1])
      const uphillcutoff = Number(brf.match(/assign\s+uphillcutoff\s*=\s*([\d.]+)/)?.[1])
      return { uphillcost, uphillcutoff }
    }
    for (const brf of [frontageBrf, mainRoadBrf]) {
      expect(extractGlobal(brf)).toEqual({ uphillcost: 65, uphillcutoff: 1.5 })
    }
  })

  it.each([[mainRoadBrf, 1.30], [frontageBrf, 1.42]] as const)('separates divided and high-exposure trunks %#', (profile, ordinary) => {
    const road = (extra: Record<string, string>) =>
      evaluateBrfWayVars(profile, { highway: 'trunk', oneway: 'yes', ...extra }).costfactor
    expect(road({})).toBeCloseTo(ordinary)
    expect(road({ lanes: '2', maxspeed: '70' })).toBeCloseTo(ordinary)
    expect(road({ route_bicycle_rcn: 'yes' })).toBeCloseTo(ordinary - 0.02)
    expect(road({ maxspeed: '80', route_bicycle_ncn: 'yes' })).toBeCloseTo(1.85)
    expect(road({ lanes: '3' })).toBeCloseTo(1.85)
    expect(road({ bridge: 'yes', route_bicycle_lcn: 'yes' })).toBeCloseTo(2.55)
    for (const deny of ['access', 'bicycle', 'motorroad', 'highway']) {
      const value = deny === 'motorroad' ? 'yes' : deny === 'highway' ? 'motorway' : 'no'
      expect(road({ [deny]: value, route_bicycle_rcn: 'yes' })).toBe(10000)
    }
  })

  it('weighs main-road bridge, tunnel and ground edges while preserving access rules', () => {
    const trunk = { highway: 'trunk', lanes: '3', maxspeed: '80', oneway: 'yes' }
    const cost = (tags: Record<string, string>) => evaluateBrfWayVars(mainRoadBrf, tags).costfactor
    const accessibleWays: [Record<string, string>, number][] = [
      [trunk, 1.85], [{ ...trunk, bridge: 'yes' }, 2.55], [{ ...trunk, tunnel: 'yes' }, 7.35],
      [{ highway: 'primary', surface: 'gravel' }, 2.16], [{ highway: 'tertiary' }, 1.40]
    ]
    for (const [tags, expected] of accessibleWays) {
      const vars = evaluateBrfWayVars(mainRoadBrf, tags)
      expect(vars.costfactor).toBeCloseTo(expected)
      expect(vars.initialcost).toBe(0)
      expect(vars.turncost).toBe(0)
    }
    expect(cost({ ...trunk, tunnel: 'yes', bicycle: 'no' })).toBe(10000)
    expect(cost({ ...trunk, bridge: 'yes', motorroad: 'yes' })).toBe(10000)
    expect(cost({ ...trunk, bridge: 'yes', reversedirection: 'yes' })).toBe(10000)
    expect(cost({ ...trunk, bridge: 'yes', reversedirection: 'yes', 'oneway:bicycle': 'no' })).toBeCloseTo(2.55)
    expect(cost({ ...trunk, tunnel: 'yes', access: 'no', bicycle: 'designated' })).toBeCloseTo(1.26)
    for (const profile of [mainRoadBrf, frontageBrf]) {
      const way = (tags: Record<string, string>) => evaluateBrfWayVars(profile, { highway: 'primary', bridge: 'yes', ...tags })
      expect(way({ bicycle: 'yes', 'bicycle:forward': 'no' }).costfactor).toBe(10000)
      expect(way({ bicycle: 'no', 'bicycle:backward': 'yes', reversedirection: 'yes' }).costfactor).toBeLessThan(10000)
      expect(way({ vehicle: 'agricultural' }).costfactor).toBe(10000)
    }
  })
})
