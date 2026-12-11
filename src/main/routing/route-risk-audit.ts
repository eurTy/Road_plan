import { computeGeodesicLengthMeters, detectSteepGradeRisks } from '../../shared/geo'
import type { Coord, RouteRiskSegment } from '../../shared/types'
import { auditStructureAccess, isTrueContraflowTags, parseTags, taggedAccess, type StructureAuditRow } from './structure-access'

export function auditMappedRoute(
  rows: readonly (StructureAuditRow | null)[],
  coords: Coord[],
  accessRisks = auditStructureAccess(rows, coords),
  strict = false,
  unknownGrades?: ReadonlySet<number>
): { risks: RouteRiskSegment[]; needsManualVerify: boolean; riskSummary?: string } {
  const risks: RouteRiskSegment[] = []
  let runDist = 0
  let runCoords: Coord[] = []
  const flushContraflow = () => {
    if (runDist >= (strict ? 0 : 80) && runCoords.length >= 2) {
      const distanceM = Math.round(runDist)
      risks.push({ kind: 'contraflow', label: `逆行借道 ${distanceM}m`, access: strict ? 'prohibited' : undefined,
        distanceM, coordinates: runCoords })
    }
    runDist = 0
    runCoords = []
  }
  for (const row of rows) {
    if (strict && row) {
      const tags = parseTags(row.tags)
      if (tags.get('route') !== 'ferry' && taggedAccess(tags) === 'prohibited' &&
          ![tags.get('bridge'), tags.get('tunnel')].some((value) => value && value !== 'no')) {
        risks.push({ kind: 'road-access', access: 'prohibited', label: '该道路禁止骑行',
          distanceM: Math.round(computeGeodesicLengthMeters(row.slice)), coordinates: row.slice })
      }
    }
    if (row && isTrueContraflowTags(row.tags)) {
      runDist += row.distM
      for (const point of row.slice) {
        const last = runCoords.at(-1)
        if (last?.[0] !== point[0] || last?.[1] !== point[1]) runCoords.push(point)
      }
    } else if (runDist > 0) {
      flushContraflow()
    }
  }
  flushContraflow()
  risks.push(...accessRisks, ...detectSteepGradeRisks(coords, unknownGrades))
  const importantRisks = risks.filter(
    (risk) => risk.kind === 'tunnel' || risk.kind === 'bridge' || (risk.kind === 'contraflow' && risk.distanceM >= 150)
  )
  const riskSummary = importantRisks.length > 0
    ? `路线含需关注路段：${importantRisks.slice(0, 2).map((risk) => risk.label).join('；')}`
    : undefined
  return { risks, needsManualVerify: accessRisks.length > 0 || strict && risks.some((risk) => risk.access), riskSummary }
}
