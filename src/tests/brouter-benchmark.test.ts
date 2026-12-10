import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { applyClimbPreferenceToBrf, auditRouteRisks } from '../main/routing/brouter-service'
import { detectSteepGradeRisks } from '../shared/geo'
import type { Coord, FootprintSegment } from '../shared/types'

/**
 * Minimal deterministic evaluator for BRouter .brf way-context expressions
 * supporting `assign`, `if/then/else`, `and/or/not`, `equal`, `min`, `add`, `multiply`,
 * and `key=val1|val2` tag matching against synthetic OSM tag maps.
 */
function evaluateBrfWayVars(
  brfContent: string,
  tags: Record<string, string>
): Record<string, number> {
  const wayMatch = brfContent.match(/---context:way([\s\S]*?)(?:---context:node|$)/)
  if (!wayMatch) throw new Error('Missing ---context:way in .brf')
  const rawBody = wayMatch[1]
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')

  // Tokenize parentheses cleanly
  const tokens = rawBody.replace(/([()])/g, ' $1 ').trim().split(/\s+/).filter(Boolean)
  const vars: Record<string, number> = {}

  let pos = 0
  const parseExpr = (): number => {
    const tok = tokens[pos++]
    if (tok === undefined) throw new Error('Unexpected EOF in .brf expression')
    if (tok === '(') {
      const val = parseExpr()
      if (tokens[pos] === ')') pos++
      return val
    }
    if (tok === 'if') {
      const cond = parseExpr()
      if (tokens[pos] === 'then') pos++
      const tVal = parseExpr()
      if (tokens[pos] === 'else') pos++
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
    return 0
  }

  while (pos < tokens.length) {
    if (tokens[pos] === 'assign') {
      pos++
      const name = tokens[pos++]
      if (tokens[pos] === '=') pos++
      vars[name] = parseExpr()
    } else {
      pos++
    }
  }
  return vars
}

describe('BRouter Routing Regression Benchmarks (Xiamen, Shanghai, Contrived & Pamir)', () => {
  const profilesDir = path.resolve(process.cwd(), 'resources', 'profiles')
  const frontageBrf = fs.readFileSync(path.join(profilesDir, 'cycling-frontage-first.brf'), 'utf8')
  const mainRoadBrf = fs.readFileSync(path.join(profilesDir, 'cycling-main-road.brf'), 'utf8')

  it('Scenario 1 (Xiamen Bridge vs Haidi Road & Cycleway): heavily penalizes motor bridges while favoring non-motor corridors', () => {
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

    for (const brf of [frontageBrf, mainRoadBrf]) {
      const bridgeVars = evaluateBrfWayVars(brf, xiamenBridgeTags)
      const haidiVars = evaluateBrfWayVars(brf, haidiSecondaryTags)
      const cycleVars = evaluateBrfWayVars(brf, dedicatedCyclewayTags)

      expect(bridgeVars.is_motor_bridge).toBe(1)
      expect(bridgeVars.initialcost).toBeGreaterThanOrEqual(1400)
      expect(bridgeVars.costfactor).toBeGreaterThanOrEqual(2.2)
      expect(bridgeVars.costfactor).toBeGreaterThan(haidiVars.costfactor * 1.8)
      expect(cycleVars.is_cycleway).toBe(1)
      expect(cycleVars.costfactor).toBeCloseTo(0.95, 2)
    }

    // auditRouteRisks flags a 2km motor bridge and exempts it once accepted in .gpkg
    const coords: Coord[] = [
      [118.086, 24.579, 12],
      [118.095, 24.563, 18]
    ]
    const gj: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            messages: [
              ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
              ['118095000', '24563000', '18', '2050', '3500', '0', '0', '0', '1400', 'highway=primary lanes=3 bridge=yes oneway=yes']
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
    const exempted = auditRouteRisks(gj, coords, [acceptedBridge])
    expect(exempted.needsManualVerify).toBe(false)
    expect(exempted.risks.map((r) => r.kind)).not.toContain('bridge')
  })

  it('Scenario 2 (Shanghai Bund Tunnel vs Dongjin Ferry): hard-blocks motor trunk tunnels while allowing cross-river ferries', () => {
    const motorTunnelTags = {
      highway: 'trunk',
      tunnel: 'yes',
      lanes: '3',
      oneway: 'yes'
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

    for (const brf of [frontageBrf, mainRoadBrf]) {
      const tVars = evaluateBrfWayVars(brf, motorTunnelTags)
      const fVars = evaluateBrfWayVars(brf, ferryTags)
      const btVars = evaluateBrfWayVars(brf, bikeTunnelTags)

      expect(tVars.is_motor_tunnel).toBe(1)
      expect(tVars.costfactor).toBe(10000)
      expect(fVars.costfactor).toBeCloseTo(2.2, 2)
      expect(fVars.initialcost).toBe(750)
      expect(btVars.is_motor_tunnel).toBe(0)
      expect(btVars.costfactor).toBeLessThan(2)
    }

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
              ['121500000', '31235000', '-15', '950', '6500', '0', '0', '0', '1800', 'highway=trunk tunnel=yes'],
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

  it('Scenario 5 (Climb Preference Ordering): maintains monotonic uphillcost and uphillcutoff hierarchy', () => {
    const extractGlobal = (brf: string) => {
      const uphillcost = Number(brf.match(/assign\s+uphillcost\s*=\s*([\d.]+)/)?.[1])
      const uphillcutoff = Number(brf.match(/assign\s+uphillcutoff\s*=\s*([\d.]+)/)?.[1])
      return { uphillcost, uphillcutoff }
    }
    const flat = extractGlobal(applyClimbPreferenceToBrf(frontageBrf, 'flat'))
    const balanced = extractGlobal(applyClimbPreferenceToBrf(frontageBrf, 'balanced'))
    const climber = extractGlobal(applyClimbPreferenceToBrf(frontageBrf, 'climber'))

    expect(flat.uphillcost).toBeGreaterThan(balanced.uphillcost)
    expect(balanced.uphillcost).toBeGreaterThan(climber.uphillcost)
    expect(flat.uphillcutoff).toBeLessThan(balanced.uphillcutoff)
    expect(balanced.uphillcutoff).toBeLessThan(climber.uphillcutoff)
  })

  it('Scenario 6 (China National Highway G228 vs Mountain Detour): keeps ground-level trunk highways cheaper than mountain tertiary/unclassified roads while penalizing trunk bridges', () => {
    const trunkGround = evaluateBrfWayVars(mainRoadBrf, {
      highway: 'trunk',
      lanes: '3',
      oneway: 'yes'
    })
    const tertiary = evaluateBrfWayVars(mainRoadBrf, {
      highway: 'tertiary'
    })
    const unclassified = evaluateBrfWayVars(mainRoadBrf, {
      highway: 'unclassified'
    })
    const trunkBridge = evaluateBrfWayVars(mainRoadBrf, {
      highway: 'trunk',
      lanes: '3',
      bridge: 'yes',
      oneway: 'yes'
    })

    expect(trunkGround.is_motor_trunk).toBe(1)
    expect(trunkGround.costfactor).toBeLessThan(tertiary.costfactor)
    expect(tertiary.costfactor).toBeLessThan(unclassified.costfactor)
    expect(trunkBridge.is_motor_bridge).toBe(1)
    expect(trunkBridge.costfactor).toBeGreaterThanOrEqual(2.65)
    expect(trunkBridge.initialcost).toBeGreaterThanOrEqual(1400)
  })
})
