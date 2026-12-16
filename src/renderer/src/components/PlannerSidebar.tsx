/**
 * @file src/renderer/src/components/PlannerSidebar.tsx
 * @description 路书规划模式侧边栏面板。
 * 提供路线名称编辑、全局骑行策略切换、分段重算与避让点管理、
 * 途经点顺序调整/插点/合并/返程、风险路段定位审计、码表路点提示管理及 GPX/FIT/GeoJSON 导出。
 */
import React, { useEffect, useState } from 'react'
import {
  ArrowUpDown,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  Edit3,
  FileClock,
  GitMerge,
  Ellipsis,
  GripVertical,
  Pencil,
  Plus,
  Redo2,
  RotateCcw,
  Trash2,
  Undo2,
  X
} from 'lucide-react'
import { wgs84ToGcj02Coord } from '@shared/coords'
import { normalizeWaypointPlace } from '@shared/waypoint-place'
import { canResolvePlace, exceedsSegmentLimit, hasProhibitedCrossing, navigationExportIssue, resolveRiskDistanceSpan, ROUTE_LEG_LIMIT_MESSAGE } from '@shared/geo'
import { matchLabel, roadMatches, routedWaypoint } from '@shared/waypoint-snap'
import { matchDetailsId, matchLevel, showRoadMatch } from './map-viewport'
import { footprintDraftRuns, measureCompletedRoutes, measuredRiskSpan } from '@shared/route-measurements'
import { ferryStatus } from '@shared/route-ferry'
import { canPrepareRoutingCoverage, isCyclingMode, lacksRoutingCoverage } from '@shared/route-choices'
import { LegFerry } from './LegFerry'
import { CUE_TYPE_META, inferCueTypeFromText } from '@shared/opacity'
import { plannerMode, type CuePoint, type CyclingStrategy, type PlannerMode, type RouteLeg, type RouteRiskSegment, type RouteWaypoint, type RoutingIssue } from '@shared/types'
import { canRematchTransfer, canSetTransfer, hasEditableBends, selectMeasuredLegs, selectTerrainLegs, useAppStore } from '../store/useAppStore'
import { steepRiskDetails } from './elevation-profile'
import { LegRouteSource } from './RoutingDetails'
import { RouteReviewCard } from './RouteReviewCard'

const STRATEGIES = [
  { mode: 'cycle-main', label: '大路优先' },
  { mode: 'cycle-low-climb', label: '最小爬坡' },
  { mode: 'cycle-shortest', label: '最近距离' }
] as const

const LEG_LABELS: Record<PlannerMode, string> = {
  'cycle-main': '骑行 · 大路优先',
  'cycle-low-climb': '骑行 · 最小爬坡',
  'cycle-shortest': '骑行 · 最近距离',
  ferry: '水上段（手绘）',
  transfer: '推行 / 换乘 · 不计骑行里程',
  freehand: '手动模式'
}

const ROUTING_ISSUE_LABELS: Record<RoutingIssue['code'], string> = {
  'missing-map': '缺少路网',
  'outside-coverage': '缺少路网',
  'no-nearby-road': '附近无可骑道路',
  disconnected: '路网未接通',
  'blocked-stop': '点位在避让范围内',
  'blocked-crossing': '桥隧禁止骑行',
  'blocked-ferry': '轮渡通行受限',
  'no-route': '无可骑路线',
  unavailable: '算路暂不可用',
  timeout: '算路超时'
}

function failureLabel(leg: RouteLeg): string {
  if (leg.routingIssue) return ROUTING_ISSUE_LABELS[leg.routingIssue.code]
  const warning = leg.warning ?? ''
  if (leg.risks?.some((risk) => risk.access)) return '桥隧通行受限'
  if (warning.includes('轮渡未允许普通自行车登船')) return '轮渡通行受限'
  if (warning.includes('瓦片下载已取消')) return '下载已取消'
  if (warning.includes('超时')) return '算路超时'
  if (/连接失败|暂时繁忙|暂未响应|服务不可用/.test(warning)) return '服务暂不可用'
  if (/未覆盖.*途经点/.test(warning)) return '途经点未接通'
  if (/暂无算路数据/.test(warning)) return '缺少路网数据'
  if (/隐私区/.test(warning)) return '隐私区未接通'
  if (/请先启动离线/.test(warning)) return '离线服务未启动'
  return '本段未接通'
}

function legStatus(leg: RouteLeg, measured: ReturnType<typeof measureCompletedRoutes>['legs'][number]): string {
  if (leg.mode === 'transfer') return '非骑行接续'
  if (leg.routingIssue?.port && canSetTransfer(leg)) return '口岸接续'
  if (!measured.hasPath) return leg.isPending || exceedsSegmentLimit(leg) ? '' : failureLabel(leg)
  const distance = (measured.distanceM / 1000).toFixed(2) + ' km'
  return measured.complete ? distance : '已算 ' + distance + ' · ' + failureLabel(leg)
}

function stopCoordinates({ lat, lon }: RouteWaypoint) {
  return lat.toFixed(6) + ', ' + lon.toFixed(6)
}

function StopTitle({ stop, pin }: { stop: RouteWaypoint; pin: RouteWaypoint }) {
  const { id, lon, lat, place } = stop
  const project = useAppStore(s => s.project)
  const key = useAppStore(s => s.amapKey)
  const allowed = canResolvePlace([lon, lat], project?.privacyZones ?? null) &&
    (stop === pin || canResolvePlace([pin.lon, pin.lat], project?.privacyZones ?? null))
  const [pending, setPending] = useState(!place)
  useEffect(() => {
    if (!allowed || !project || place) return
    let active = true
    setPending(true)
    void window.roadplan.reversePlace([lon, lat], project.filePath, key.trim() || undefined).then(result => {
      if (!active || !result) return
      useAppStore.setState(s => {
        if (s.project !== project || s.amapKey !== key) return s
        const index = s.waypoints.findIndex(w => w.id === id && w.lon === lon && w.lat === lat)
        if (index < 0) return s
        const waypoints = s.waypoints.slice()
        waypoints[index] = { ...waypoints[index], place: result }
        return { waypoints }
      })
    }).catch(() => undefined).finally(() => { if (active) setPending(false) })
    return () => { active = false }
  }, [id, lon, lat, place, project, key, allowed])
  const selected = allowed && place ? normalizeWaypointPlace(place) : undefined
  const full = [selected?.title, selected?.subtitle, allowed && stop.label, stopCoordinates(pin), '右键复制坐标',
    pin !== stop && '原始选点 ' + stopCoordinates(stop)].filter(Boolean).join(' · ')
  return <span title={full} className="block min-w-0" data-stop-coordinates={pin.lat + ', ' + pin.lon}>
    {selected ? <>
      <span className="stop-title">{selected.title}</span>
      {selected.subtitle && <span className="stop-region">{selected.subtitle}</span>}
    </> : allowed && pending ? <span role="status" aria-label="正在解析地名" className="flex h-9 flex-col justify-center gap-2">
      <span className="h-2.5 w-16 rounded bg-hover" /><span className="h-2 w-24 rounded bg-hover" />
    </span> : <span className="block truncate text-xs font-semibold tabular-nums">{pin.lat.toFixed(5)}, {pin.lon.toFixed(5)}</span>}
  </span>
}

function LegStrategy({ leg, index }: { leg: RouteLeg; index: number }) {
  const changeMode = useAppStore((s) => s.setLegMode)
  const busy = useAppStore((s) => s.isLegRouting(leg.id))
  if (!isCyclingMode(leg.mode)) {
    return <span data-leg-mode={leg.mode} className="truncate text-[11px] text-ink">{LEG_LABELS[leg.mode]}</span>
  }
  const current = plannerMode(leg.mode)
  const intended = leg.requestedMode ?? current
  const changeStatus = (intended !== current || leg.strategyIssue) ? [LEG_LABELS[current], leg.strategyIssue].filter(Boolean).join('。') : undefined
  return <>
    <div className="relative -ml-1 w-[116px] shrink-0">
      <select aria-label={`第 ${index + 1} 段骑行策略`} data-leg-mode={leg.mode} data-leg-status={leg.isPending ? 'pending' :
        leg.routingIssue?.code ?? (leg.isDirectFallback ? 'unresolved' : leg.strategyIssue ? 'unchanged' : 'ready')} value={intended}
        title={changeStatus} aria-description={changeStatus}
        onChange={(event) => void changeMode(index, event.target.value as CyclingStrategy)}
        className="h-6 w-full cursor-pointer appearance-none rounded bg-transparent pl-1 pr-4 text-xs font-medium text-ink hover:bg-hover focus-visible:bg-hover [&>option]:bg-panel">
        {STRATEGIES.map(({ mode }) => <option key={mode} value={mode}>{LEG_LABELS[mode]}</option>)}
      </select>
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-0 text-muted top-1/2 h-3 w-3 -translate-y-1/2" />
    </div>
    {!exceedsSegmentLimit(leg) && !busy && changeStatus && <span
      data-testid={`leg-strategy-status-${index}`} title={changeStatus}
      className="inline-flex shrink-0 items-center gap-1 text-[10px] text-muted"><span aria-hidden="true" className="ui-dot is-warning" />待重算</span>}
  </>
}

function LegRetry({ legId, index }: { legId: string; index: number }) {
  const stage = useAppStore((s) => s.routeProgress[legId])
  const work = useAppStore((s) => s.routeWork[legId])
  const busy = !!work || !!stage
  const tile = useAppStore((s) => s.routeTileProgress[legId])
  const retry = useAppStore((s) => s.retryLeg)
  const cancel = useAppStore((s) => s.cancelLegDownload)
  const downloading = busy && stage === 'preparing-coverage'
  const bytes = downloading && tile?.totalBytes ? tile.downloadedBytes / tile.totalBytes : undefined
  const fraction = bytes ?? (work?.total ? work.completed / work.total : 0)
  const percent = Math.min(100, Math.max(0, Math.floor(fraction * 100)))
  const label = bytes !== undefined ? '当前瓦片下载' : '本段算路步骤'
  const detail = bytes !== undefined ? `${tile!.tile} · ${percent}%` :
    work ? `已完成 ${work.completed} / ${work.total} 个算路步骤` : '等待算路'
  return <>{busy && <span role="progressbar" data-testid={`leg-progress-${index}`}
    data-stage={stage} aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
    aria-valuetext={detail} title={detail} className="inline-flex items-center gap-1.5 text-[11px] text-muted tabular-nums">
    <span aria-hidden="true" className="h-1 w-12 overflow-hidden rounded-full bg-line">
      <span className="block h-full rounded-full bg-accent" style={{ width: `${percent}%` }} />
    </span>
    <span className="w-8 text-right">{percent}%</span>
  </span>}{downloading ? <button type="button" data-testid={`cancel-leg-download-${index}`} title="取消瓦片下载"
    aria-label={`取消第 ${index + 1} 段瓦片下载`} onClick={() => cancel(legId)}
    className="ui-icon-btn size-6 shrink-0">
    <X aria-hidden="true" className="h-3.5 w-3.5" />
  </button> : <button type="button" data-testid={`retry-leg-${index}`} title="重算本段"
    aria-label={`重算第 ${index + 1} 段`} aria-busy={busy} disabled={busy} onClick={() => void retry(legId)}
    className="ui-icon-btn size-6 shrink-0">
    <RotateCcw aria-hidden="true" className={'h-3.5 w-3.5' + (busy ? ' motion-safe:animate-spin' : '')} />
  </button>}</>
}

function LegTileProgress({ legId, index }: { legId: string; index: number }) {
  const progress = useAppStore((s) => s.routeTileProgress[legId])
  if (!progress) return null
  const downloaded = (progress.downloadedBytes / (1024 * 1024)).toFixed(1)
  const total = progress.totalBytes === undefined ? null : (progress.totalBytes / (1024 * 1024)).toFixed(1)
  return <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
    <span data-testid={`leg-tile-progress-${index}`} className="tabular-nums text-muted">
      {progress.tile} · {total === null ? downloaded : `${downloaded} / ${total}`} MiB
    </span>
  </div>
}

export { LegRouteSource } from './RoutingDetails'

const RISK_LABELS = { contraflow: '逆行', tunnel: '隧道', bridge: '桥梁', steep: '陡坡' } as const
type SidebarRisk = keyof typeof RISK_LABELS

function RiskRows({ risks, index, showLeg }: { risks: RouteRiskSegment[]; index: number; showLeg?: boolean }) {
  const focusedRisk = useAppStore((s) => s.focusedRisk)
  const focusRiskSegment = useAppStore((s) => s.focusRiskSegment)
  const dismissLegRisk = useAppStore((s) => s.dismissLegRisk)
  const addNogoPoint = useAppStore((s) => s.addNogoPoint)

  const avoidRiskSegment = (e: React.MouseEvent, risk: RouteRiskSegment) => {
    e.stopPropagation()
    const coords = risk.coordinates
    const mid = coords[Math.floor(coords.length / 2)]
    if (!mid) return
    const shortLabel = risk.label.replace(/\s*\(.*$/, '').slice(0, 14) || '绕开风险段'
    void addNogoPoint(mid[0], mid[1], `绕开·${shortLabel}`, 150)
  }

  return risks.map((risk, i) => {
    const { kind, label } = risk
    if (kind === 'road-access') return null
    const crossing = kind === 'bridge' || kind === 'tunnel'
    const focused = focusedRisk?.legIndex === index && focusedRisk.kind === kind && focusedRisk.label === label
    return <div key={i} className={'flex items-center gap-0.5 rounded text-[11px] hover:bg-hover ' + (focused ? 'bg-hover text-ink' : 'text-muted')}>
      <button type="button" data-sidebar-risk={kind}
        title="点击跳转到地图位置并在海拔剖面图上标记"
        onClick={() => focusRiskSegment(index, risk)}
        className="flex min-w-0 flex-1 items-center gap-1.5 px-1 py-1.5 text-left hover:text-ink">
        <span aria-hidden="true" className={'ui-dot ' + (risk.access === 'prohibited' || kind === 'contraflow' ? 'is-danger' : 'is-warning')} />
        {showLeg && <span className="shrink-0 tabular-nums">第 {index + 1} 段</span>}
        <span className="min-w-0 text-ink [overflow-wrap:anywhere]" title={label}>
          {label}
          {kind === 'steep' && <span className="block text-muted">{steepRiskDetails(risk)}</span>}
        </span>
      </button>
      {kind !== 'steep' && <button type="button" data-avoid-risk={kind}
        onClick={(e) => avoidRiskSegment(e, risk)}
        title={`一键在该${crossing ? RISK_LABELS[kind] : '路段'}设避让点并自动绕行`}
        className="shrink-0 px-1.5 py-1 hover:text-ink">绕开</button>}
      {(!crossing || !risk.access) && <button type="button" data-dismiss-risk={kind}
        onClick={(e) => { e.stopPropagation(); dismissLegRisk(index, risk) }}
        title={kind === 'contraflow' ? '核实已知悉，打勾消除此警示' : '确认已知悉，打勾消除此警示'}
        aria-label={`消除此${RISK_LABELS[kind]}警示`} className="ui-icon-btn size-6 shrink-0">
        <Check aria-hidden="true" className="size-3.5" />
      </button>}
      {crossing && risk.sourceUrl && <a href={risk.sourceUrl} target="_blank" rel="noreferrer"
        className="shrink-0 px-1.5 py-1 underline underline-offset-2 hover:text-ink">通告</a>}
    </div>
  })
}

function LegRisks({ risks, index }: { risks: RouteRiskSegment[]; index: number }) {
  const [open, setOpen] = useState(false)
  if (!risks.some((r) => r.kind !== 'road-access')) return null
  const maxSteepPct = risks.reduce((max, r) => r.kind === 'steep' ? Math.max(max, r.maxGradePct ?? 0) : max, 0)
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex w-full items-center gap-1 py-1 text-[11px] text-muted hover:text-ink">
      风险明细{maxSteepPct > 0 && ` · 最大窗口坡度 ${maxSteepPct.toFixed(1)}%`}
      <ChevronDown aria-hidden="true" className={'size-3 ' + (open ? 'rotate-180' : '')} />
    </button>
    {open && <div className="max-h-40 overflow-y-auto"><RiskRows risks={risks} index={index} /></div>}
  </div>
}


export const PlannerSidebar: React.FC = () => {
  const routeName = useAppStore((s) => s.routeName)
  const setRouteName = useAppStore((s) => s.setRouteName)
  const defaultRoutingMode = useAppStore((s) => s.defaultRoutingMode)
  const setDefaultRoutingMode = useAppStore((s) => s.setDefaultRoutingMode)
  const setCyclingStrategy = useAppStore((s) => s.setCyclingStrategy)
  const [strategyScope, setStrategyScope] = useState<'all' | 'next'>('all')
  const nogoPoints = useAppStore((s) => s.nogoPoints)
  const removeNogoPoint = useAppStore((s) => s.removeNogoPoint)
  const clearNogoPoints = useAppStore((s) => s.clearNogoPoints)
  const dismissedRiskKeys = useAppStore((s) => s.dismissedRiskKeys)
  const restoreDismissedRisks = useAppStore((s) => s.restoreDismissedRisks)
  const waypoints = useAppStore((s) => s.waypoints)
  const legs = useAppStore(s => s.legs)
  const measuredLegs = useAppStore(selectMeasuredLegs)
  const terrain = useAppStore(selectTerrainLegs)
  const routeProgress = useAppStore((s) => s.routeProgress)
  const intendedModes = new Set(legs.filter((leg) => isCyclingMode(leg.mode)).map((leg) => leg.requestedMode ?? leg.mode))
  const allManual = strategyScope === 'all' && legs.length > 0 && !intendedModes.size
  const selectedStrategy = strategyScope === 'next' || !legs.length
    ? waypoints.at(-1)?.nextMode ?? defaultRoutingMode : intendedModes.size === 1 ? [...intendedModes][0] : undefined
  const roadLabels = legs.map(({ parts }) => {
    const refs: string[] = []
    for (const { roadRef } of parts ?? []) {
      if (roadRef && roadRef !== refs.at(-1)) refs.push(roadRef)
    }
    if (!refs.length) return
    return parts?.every((part) => part.roadRef) ? `沿 ${refs.join(' → ')}` : `国道路段 ${refs.join(' → ')}`
  })
  const cuePoints = useAppStore((s) => s.cuePoints)
  const undoStack = useAppStore((s) => s.undoStack)
  const redoStack = useAppStore((s) => s.redoStack)
  const isDrawingFreehand = useAppStore((s) => s.isDrawingFreehand)

  const mergeLegs = useAppStore((s) => s.mergeLegs)
  const removeWaypoint = useAppStore((s) => s.removeWaypoint)
  const reorderWaypoints = useAppStore((s) => s.reorderWaypoints)
  const insertWaypointAtLeg = useAppStore((s) => s.insertWaypointAtLeg)
  const pendingInsertLegIndex = useAppStore((s) => s.pendingInsertLegIndex)
  const setPendingInsertLegIndex = useAppStore((s) => s.setPendingInsertLegIndex)
  const reverseRoute = useAppStore((s) => s.reverseRoute)
  const clearRoute = useAppStore((s) => s.clearRoute)
  const undoPlanner = useAppStore((s) => s.undoPlanner)
  const redoPlanner = useAppStore((s) => s.redoPlanner)
  const addCuePoint = useAppStore((s) => s.addCuePoint)
  const updateCuePoint = useAppStore((s) => s.updateCuePoint)
  const removeCuePoint = useAppStore((s) => s.removeCuePoint)
  const getActiveBasemap = useAppStore((s) => s.getActiveBasemap)
  const setDrawingFreehand = useAppStore((s) => s.setDrawingFreehand)
  const getRoutePlan = useAppStore((s) => s.getRoutePlan)
  const setProject = useAppStore((s) => s.setProject)
  const setActiveModal = useAppStore((s) => s.setActiveModal)
  const pushToast = useAppStore((s) => s.pushToast)

  const [manageOpen, setManageOpen] = useState(false)
  const [cueName, setCueName] = useState('')
  const [cueType, setCueType] = useState<CuePoint['type']>('water')
  const [manualCueType, setManualCueType] = useState(false)
  const [editingCueId, setEditingCueId] = useState<string | null>(null)
  const [editCueName, setEditCueName] = useState('')
  const [editCueType, setEditCueType] = useState<CuePoint['type']>('generic')
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
  const [insertModeOpen, setInsertModeOpen] = useState(false)
  const [mergeModeOpen, setMergeModeOpen] = useState(false)
  const [selectedLegIndices, setSelectedLegIndices] = useState<number[]>([])
  const [addingCue, setAddingCue] = useState(false)
  const [expandedRisk, setExpandedRisk] = useState<SidebarRisk | null>(null)

  const measurements = measureCompletedRoutes(legs)
  const hasCompleted = measurements.legs.some((l) => l.hasPath)
  const incomplete = measurements.legs.some((l) => !l.complete)
  const hasUnverifiedWater = legs.some((leg) => {
    const status = ferryStatus(leg)
    return status === 'manual' || status === 'unknown'
  })
  const elevation = terrain ? measureCompletedRoutes(terrain) : measurements
  const hasElevation = elevation.legs.some(l => l.elevationM > 0)
  const partialElevation = incomplete || elevation.partialElevation
  const elevationLabel = terrain ? (partialElevation ? '部分估算' : '估算') : partialElevation ? '已知' : '累计'
  const displayedRisks = React.useMemo(() => measuredLegs.map((leg, i) => {
    const visible = (leg.risks ?? []).filter(r => r.kind === 'steep' || r.kind === 'contraflow' || r.access === 'prohibited')
    if (measurements.legs[i].complete) return visible
    return visible.filter((risk) => risk.access || (measurements.legs[i].hasPath &&
      measuredRiskSpan({ ...resolveRiskDistanceSpan(legs, i, risk), legIndex: i }, measurements)))
  }), [legs, measuredLegs, measurements])

  const handleExport = async (format: 'gpx' | 'fit' | 'geojson') => {
    const currentPlan = getRoutePlan()
    if (currentPlan.legs.length === 0) {
      pushToast('请先在地图上规划一条路线', 'warning')
      return
    }
    const issue = format === 'geojson' ? undefined : navigationExportIssue(currentPlan.legs)
    if (issue) {
      pushToast(issue, 'warning')
      return
    }
    try {
      const res = await window.roadplan.exportRoute(currentPlan, format)
      if (res) {
        const label = res.savedPaths && res.savedPaths.length > 1 ? `${res.savedPaths.length} 份分段 FIT`
          : format === 'gpx' && currentPlan.legs.some(l => l.mode === 'transfer') ? '分段 GPX' : format.toUpperCase()
        pushToast(`已导出 ${label} 至 ${res.savedPath}`, 'success')
      }
    } catch (err) {
      pushToast(`导出失败: ${(err as Error).message}`, 'error')
    }
  }

  const handleConvertToFootprintDraft = async () => {
    const plan = getRoutePlan()
    const measured = measureCompletedRoutes(plan.legs)
    if (!measured.ranges.length) return
    try {
      let latest = null
      for (const leg of plan.legs) {
        for (const { startIndex, endIndex, kind, roadRole, note } of footprintDraftRuns(leg)) {
          latest = await window.roadplan.addManualSegment({
            coordinates: leg.coordinates.slice(startIndex, endIndex + 1), kind, roadRole,
            notes: [`从路书「${plan.name}」转入草线`,
              [plan.waypoints[leg.fromIndex]?.place, plan.waypoints[leg.toIndex]?.place]
                .map(p => p ? [p.subtitle, p.title].filter(Boolean).join(' ') : '').filter(Boolean).join(' → '), note].filter(Boolean).join(' · ')
          })
        }
      }
      if (latest) {
        setProject(latest)
        pushToast(measured.legs.every((leg) => leg.complete) ? '已转为待核草线' : '已将算完的路段转为待核草线', 'success')
      }
    } catch (err) {
      pushToast(`转入失败: ${(err as Error).message}`, 'error')
    }
  }

  const handleAddCueAtLastWaypoint = () => {
    if (waypoints.length === 0) {
      pushToast('请先添加途经点再标记路点提示', 'warning')
      return
    }
    const last = waypoints[waypoints.length - 1]
    const name = cueName.trim()
    addCuePoint({
      name,
      type: cueType,
      lon: last.lon,
      lat: last.lat
    })
    setCueName('')
    setManualCueType(false)
  }

  const flyToCuePoint = (cp: CuePoint) => {
    const map = (
      window as unknown as {
        __roadplanMap?: {
          flyTo: (opts: { center: [number, number]; zoom: number; duration: number }) => void
        }
      }
    ).__roadplanMap
    if (!map) return
    const crs = getActiveBasemap().crs
    const disp = crs === 'GCJ02' ? wgs84ToGcj02Coord([cp.lon, cp.lat]) : [cp.lon, cp.lat]
    map.flyTo({ center: [disp[0], disp[1]], zoom: 15, duration: 600 })
  }

  const flyToWaypoint = (wp: { lon: number; lat: number }) => {
    const map = (
      window as unknown as {
        __roadplanMap?: {
          flyTo: (opts: { center: [number, number]; zoom: number; duration: number }) => void
          getZoom: () => number
        }
      }
    ).__roadplanMap
    if (!map) return
    const crs = getActiveBasemap().crs
    const disp = crs === 'GCJ02' ? wgs84ToGcj02Coord([wp.lon, wp.lat]) : [wp.lon, wp.lat]
    map.flyTo({ center: [disp[0], disp[1]], zoom: Math.max(13, map.getZoom()), duration: 450 })
  }

  const qualitySummary = React.useMemo(() => {
    let missingCoverageCount = 0
    let unconnectedCount = 0
    let directFallbackCount = 0
    let pendingCount = 0
    let contraflowCount = 0
    let tunnelCount = 0
    let bridgeCount = 0
    let steepCount = 0
    for (const [i, l] of legs.entries()) {
      if (!l.isPending && l.isDirectFallback && !exceedsSegmentLimit(l)) {
        if (lacksRoutingCoverage(l.routingIssue)) missingCoverageCount++
        else if (!measurements.legs[i].hasPath) unconnectedCount++
        else directFallbackCount++
      }
      if (l.isPending) pendingCount++
      for (const r of displayedRisks[i]) {
        if (r.kind === 'contraflow') contraflowCount++
        else if (r.kind === 'tunnel') tunnelCount++
        else if (r.kind === 'bridge') bridgeCount++
        else if (r.kind === 'steep') steepCount++
      }
    }
    return { missingCoverageCount, unconnectedCount, directFallbackCount, pendingCount,
      contraflowCount, tunnelCount, bridgeCount, steepCount }
  }, [legs, displayedRisks, measurements])

  const toggleLegForMerge = (idx: number) => {
    setSelectedLegIndices((prev) =>
      prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx].sort((a, b) => a - b)
    )
  }

  const handleMergeSelected = () => {
    if (selectedLegIndices.length < 2) {
      pushToast('请至少选择 2 段连续线路进行合并', 'warning')
      return
    }
    const min = selectedLegIndices[0]
    const max = selectedLegIndices[selectedLegIndices.length - 1]
    if (max - min + 1 !== selectedLegIndices.length) {
      pushToast('只能合并连续相邻的线路段，请调整勾选', 'warning')
      return
    }
    if (!mergeLegs(min, max)) return
    setSelectedLegIndices([])
    setMergeModeOpen(false)
    pushToast(`已将第 ${min + 1}~${max + 1} 段合并为 1 段`, 'success')
  }

  const notices = [
    { count: qualitySummary.pendingCount, label: '待算' },
    { count: qualitySummary.unconnectedCount, label: '未接通', danger: true },
    { count: qualitySummary.directFallbackCount, label: '直连', danger: true },
    { count: qualitySummary.missingCoverageCount, label: '缺少路网' },
  ].filter((item) => item.count > 0)
  const riskKinds = (Object.keys(RISK_LABELS) as SidebarRisk[]).filter((kind) => qualitySummary[`${kind}Count`] > 0)
  const freehandLabel = isDrawingFreehand ? '手动模式已开启，双击结束' : '手动模式，逐点连线，不吸附道路'

  return (
    <div className="flex h-full min-h-0 flex-col text-xs text-ink">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 pb-3 pt-4">
        <div className="plan-totals">
          <div>
            <div>{incomplete ? '已算里程' : hasUnverifiedWater ? '草案里程' : '总里程'}</div>
            <div data-testid="plan-distance" data-long={measurements.distanceM >= 1000000} className="tabular-nums">
              {hasCompleted ? <>{(measurements.distanceM / 1000).toFixed(2)} <span className="text-[11px] font-normal text-muted">km</span></>
                : '—'}
            </div>
          </div>
          <div>
            <div>{elevationLabel}爬升</div>
            <div data-testid="plan-ascent" data-long={elevation.ascentM >= 10000} className="tabular-nums">
              {hasElevation ? <>+{elevation.ascentM} <span className="text-[11px] font-normal text-muted">m</span></> : '—'}
            </div>
          </div>
          <div>
            <div>{elevationLabel}下降</div>
            <div data-testid="plan-descent" data-long={elevation.descentM >= 10000} className="tabular-nums">
              {hasElevation ? <>{elevation.descentM > 0 && '−'}{elevation.descentM} <span className="text-[11px] font-normal text-muted">m</span></> : '—'}
            </div>
          </div>
        </div>
        <div className="mt-4">
          <div role="group" aria-label="骑行路线策略" className="ui-segmented strategy">
            {STRATEGIES.map(({ mode, label }) => (
              <button type="button" key={mode} data-cycling-strategy={mode} aria-pressed={selectedStrategy === mode}
                disabled={allManual} title={allManual ? '当前路书没有可切换的骑行分段' : undefined}
                onClick={() => strategyScope === 'all' ? void setCyclingStrategy(mode) : setDefaultRoutingMode(mode)}
                className="h-7 flex-1 px-1 disabled:opacity-45">
                {label}
              </button>
            ))}
          </div>
          <div role="group" aria-label="策略应用范围" className="strategy-scope">
            {strategyScope === 'all' && intendedModes.size > 1 && <span>分段设置</span>}
            {(['all', 'next'] as const).map((scope) => <button type="button" key={scope} data-strategy-scope={scope}
              aria-pressed={strategyScope === scope} onClick={() => setStrategyScope(scope)}
              className="min-h-6 rounded px-1.5 text-muted hover:text-ink aria-pressed:font-medium aria-pressed:text-ink">
              {scope === 'all' ? '全程' : '下一段'}
            </button>)}
          </div>
        </div>
        <div role="group" aria-label="路线编辑" className="ui-edit-tools">
          <button type="button" onClick={undoPlanner} disabled={!undoStack.length}
            title="撤销 (Ctrl+Z)" aria-label="撤销"><Undo2 className="size-4" />撤销</button>
          <button type="button" onClick={redoPlanner} disabled={!redoStack.length}
            title="重做 (Ctrl+Y)" aria-label="重做"><Redo2 className="size-4" />重做</button>
          <button type="button" onClick={() => void reverseRoute()} disabled={waypoints.length < 2}
            title="反转起终点" aria-label="返程"><ArrowUpDown className="size-4" />返程</button>
          <button type="button" onClick={clearRoute} disabled={!waypoints.length}
            title="清空路线" aria-label="清空路线"><Trash2 aria-hidden="true" className="size-4" />清空</button>
          <button type="button" onClick={() => setDrawingFreehand(!isDrawingFreehand)}
            title={freehandLabel} aria-label={freehandLabel} aria-pressed={isDrawingFreehand}><Pencil className="size-4" />手动模式</button>
        </div>

        <div className="py-3">
          <span className="sr-only">途经点 ({waypoints.length})</span>
          {mergeModeOpen && legs.length >= 2 && (
            <div className="mb-2 space-y-1.5 rounded-lg bg-panel p-2 text-[11px] text-muted">
              <div>选择至少两个相邻路段</div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={handleMergeSelected}
                  disabled={selectedLegIndices.length < 2}
                  className="rounded bg-panel px-2 py-1 font-medium text-ink hover:bg-hover disabled:opacity-40"
                >
                  合并所选 ({selectedLegIndices.length})
                </button>
                <button
                  onClick={() => {
                    if (!mergeLegs(0, legs.length - 1)) return
                    setSelectedLegIndices([])
                    setMergeModeOpen(false)
                    pushToast(`已将全部 ${legs.length} 段合并为 1 段`, 'success')
                  }}
                  className="rounded px-2 py-1 hover:bg-hover hover:text-ink"
                >
                  全部合并 ({legs.length}→1)
                </button>
                <button
                  onClick={() => {
                    setMergeModeOpen(false)
                    setSelectedLegIndices([])
                  }}
                  className="rounded ml-auto px-2 py-1 hover:bg-hover hover:text-ink"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {pendingInsertLegIndex !== null && (
            <div className="mb-2 space-y-1.5 rounded-lg bg-panel p-2 text-[11px] text-muted">
              <div>
                在地图选点，插入第 <span className="font-bold text-ink">{pendingInsertLegIndex + 1}</span> 段
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => {
                    const leg = legs[pendingInsertLegIndex]
                    if (leg && leg.coordinates.length >= 2) {
                      const mid = leg.coordinates[Math.floor(leg.coordinates.length / 2)]
                      void insertWaypointAtLeg(pendingInsertLegIndex, mid[0], mid[1])
                    } else if (waypoints[pendingInsertLegIndex] && waypoints[pendingInsertLegIndex + 1]) {
                      const a = waypoints[pendingInsertLegIndex]
                      const b = waypoints[pendingInsertLegIndex + 1]
                      void insertWaypointAtLeg(pendingInsertLegIndex, (a.lon + b.lon) / 2, (a.lat + b.lat) / 2)
                    }
                    setInsertModeOpen(false)
                  }}
                  className="rounded bg-panel px-2 py-1 font-medium text-ink hover:bg-hover disabled:opacity-40"
                >
                  中点插入
                </button>
                <button
                  onClick={() => setPendingInsertLegIndex(null)}
                  className="rounded px-2 py-1 hover:bg-hover hover:text-ink"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {waypoints.length === 0 ? (
            <div className="pb-1 pt-0.5 text-[11px] leading-relaxed text-muted">
              双击地图设起点，单击添加途经点
            </div>
          ) : (
            <div>
              {waypoints.map((wp, idx) => {
                const pin = routedWaypoint(legs, wp, idx)
                const legIndex = idx - 1
                const leg = legs[legIndex]
                const status = leg && legStatus(leg, measurements.legs[legIndex])
                return <div key={wp.id} className="stop" onMouseEnter={() => {
                  if (leg && hasEditableBends(leg)) useAppStore.setState({ activeBendLegId: leg.id })
                }}>
                  <div
                    draggable
                    onDragStart={() => setDragIndex(idx)}
                    onDragOver={(e) => {
                      e.preventDefault()
                      if (dragOverIndex !== idx) setDragOverIndex(idx)
                    }}
                    onDrop={() => {
                      if (dragIndex !== null && dragIndex !== idx) {
                        void reorderWaypoints(dragIndex, idx)
                      }
                      setDragIndex(null)
                      setDragOverIndex(null)
                    }}
                    onDragEnd={() => {
                      setDragIndex(null)
                      setDragOverIndex(null)
                    }}
                    className={'stop-row group rounded-md ' + (dragOverIndex === idx && dragIndex !== idx ? 'bg-hover' : '')}
                  >
                    <GripVertical className="absolute -left-3 size-3 cursor-grab text-muted opacity-0 group-hover:opacity-80" aria-label="拖拽排序" />
                    <span className={'stop-id ' + (idx === 0 ? 'first' : idx === waypoints.length - 1 ? 'last' : '')}>
                      {idx === 0 ? '起' : idx === waypoints.length - 1 ? '终' : idx}
                    </span>
                    <button type="button" onClick={() => flyToWaypoint(pin)} title="点击定位到该途经点"
                      onContextMenu={event => {
                        event.preventDefault()
                        void navigator.clipboard.writeText(stopCoordinates(pin))
                          .then(() => pushToast('已复制坐标', 'success')).catch(() => pushToast('复制坐标失败', 'warning'))
                      }}
                      className="min-w-0 flex-1 rounded text-left text-[13px] font-semibold hover:text-accent">
                      <StopTitle stop={wp} pin={pin} />
                    </button>
                    {leg && status && <span className="stop-distance flex shrink-0 items-center gap-1 text-xs tabular-nums text-muted"
                      title={leg.isDirectFallback ? leg.warning : undefined}>
                      {leg.isDirectFallback && !leg.isPending && !leg.routingIssue?.port && <span aria-hidden="true" className="ui-dot is-danger" />}
                      {status}
                    </span>}
                    <div className="stop-actions">
                      {leg && leg.mode !== 'transfer' && !insertModeOpen && pendingInsertLegIndex === null &&
                        <button type="button" onClick={() => setPendingInsertLegIndex(legIndex)}
                          title="在此两节点之间插入途经点" aria-label="插入" className="ui-icon-btn size-6"><Plus size={14} /></button>}
                      <button type="button" onClick={() => void reorderWaypoints(idx, idx - 1)}
                        disabled={idx === 0} title="上移一位" className="ui-icon-btn size-6">
                        <ChevronUp className="size-3.5" />
                      </button>
                      <button type="button" onClick={() => void reorderWaypoints(idx, idx + 1)}
                        disabled={idx === waypoints.length - 1} title="下移一位" className="ui-icon-btn size-6">
                        <ChevronDown className="size-3.5" />
                      </button>
                      <button type="button" onClick={() => void removeWaypoint(idx)} title="删除点位" className="ui-icon-btn size-6">
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  </div>
                  {roadMatches(legs, wp, idx).map(match => (
                    <details key={match.leg} id={matchDetailsId(idx, match.leg)} data-level={matchLevel(match.distanceM)}
                      open={matchLevel(match.distanceM) === 'far'}
                      className="road-match ml-6 text-xs text-muted" data-testid={'stop-road-match-' + idx}>
                      <summary className="cursor-pointer py-1 hover:text-ink">接道偏移 {matchLabel(match.distanceM)}{matchLevel(match.distanceM) === 'far' && ' · 建议重选'}</summary>
                      <div className="flex gap-1 pb-1">
                        <button type="button" className="ui-tool" onClick={() => {
                          const map = (window as Window & { __roadplanMap?: import('maplibre-gl').Map }).__roadplanMap
                          if (map) showRoadMatch(map, getActiveBasemap().crs, wp, match)
                        }}>定位接道点</button>
                        <button type="button" className="ui-tool" title="点位移到当前路线，可撤销"
                          onClick={() => void useAppStore.getState().moveWaypoint(idx, match.lon, match.lat)}>采用接道点</button>
                        <button type="button" className="ui-tool" title="定位后拖动编号重新选点"
                          onClick={() => { flyToWaypoint(wp); pushToast('拖动地图上的编号重新选点', 'info') }}>重新选点</button>
                      </div>
                    </details>
                  ))}
                  {leg && <div className="stop-detail">
                    {mergeModeOpen && leg.mode !== 'transfer' && <label className="flex items-center gap-1 py-1 text-muted">
                      <input type="checkbox" checked={selectedLegIndices.includes(legIndex)}
                        onChange={() => toggleLegForMerge(legIndex)} title={`选择第 ${legIndex + 1} 段用于合并`} />
                      合并第 {legIndex + 1} 段
                    </label>}
                    {leg.mode !== 'transfer' && (insertModeOpen || pendingInsertLegIndex !== null) && (
                      <button type="button" onClick={() => setPendingInsertLegIndex(pendingInsertLegIndex === legIndex ? null : legIndex)}
                        title="在此两节点之间插入途经点" aria-label="插入" aria-pressed={pendingInsertLegIndex === legIndex}
                        className="ui-tool h-6"><Plus size={13} />插入途经点</button>
                    )}
                    <div className="leg-tools flex-wrap items-center justify-between gap-1" data-testid={leg.reviewPending ? `review-pending-${legIndex}` : undefined}>
                      <LegStrategy leg={leg} index={legIndex} />
                      {canRematchTransfer(legs, legIndex) && <button type="button" className="text-[11px] text-muted hover:text-ink"
                        title="按两侧原始路点重新匹配客运通道，保留非骑行接续"
                        onClick={() => void useAppStore.getState().rematchTransfer(legIndex)}>就近接续</button>}
                      {hasEditableBends(leg) && isCyclingMode(leg.mode) && <button type="button"
                        data-testid={`clear-bends-${legIndex}`} className="text-[11px] text-muted hover:text-ink"
                        disabled={leg.isPending || useAppStore.getState().isLegRouting(leg.id)}
                        onClick={() => void useAppStore.getState().clearLegBends(leg)}>清除本段拖线改道</button>}
                      {leg.mode === 'transfer' ? <button type="button" className="text-[11px] text-muted hover:text-ink"
                        onClick={() => void useAppStore.getState().setLegMode(legIndex,
                          isCyclingMode(defaultRoutingMode) ? defaultRoutingMode : 'cycle-main')}>改回骑行</button>
                        : <LegRetry legId={leg.id} index={legIndex} />}
                    </div>
                    {canSetTransfer(leg) && <div className="flex flex-wrap items-center gap-2 py-1 text-[11px]">
                      {leg.routingIssue?.port && <button type="button" className="ui-key px-2 py-1"
                        onClick={() => void useAppStore.getState().setTransfer(legIndex, leg.routingIssue?.port?.endpoints)}>
                        经{leg.routingIssue.port.name}接续
                      </button>}
                      <button type="button" className="text-muted hover:text-ink underline-offset-2 hover:underline"
                        title="这两个点之间不导航，继续规划下一段，导出自动分段"
                        onClick={() => void useAppStore.getState().setTransfer(legIndex)}>两点间推行 / 换乘</button>
                    </div>}
                    <LegTileProgress legId={leg.id} index={legIndex} />
                    {!routeProgress[leg.id] && canPrepareRoutingCoverage(leg) && (
                      <button type="button" onClick={() => setActiveModal('local-routing', leg.id)}
                        className="py-1 text-[11px] text-muted underline underline-offset-2 hover:text-ink">
                        查看离线瓦片
                      </button>
                    )}
                    {(exceedsSegmentLimit(leg) || leg.strategyIssue === ROUTE_LEG_LIMIT_MESSAGE) && <div data-testid={`leg-limit-${legIndex}`}
                      data-limit-exceeded-m={leg.limitExceededM}
                      className="flex flex-wrap items-center gap-1 py-1 text-[11px]">
                      <span aria-hidden="true" className="ui-dot is-danger" />
                      {leg.strategyIssue === ROUTE_LEG_LIMIT_MESSAGE && !exceedsSegmentLimit(leg) && '所选策略'}
                      {ROUTE_LEG_LIMIT_MESSAGE}
                      <button type="button" onClick={() => setPendingInsertLegIndex(legIndex)} aria-label="就近添加途经点"
                        className="rounded underline underline-offset-2 focus-visible:outline">就近加点</button>
                    </div>}
                    {leg.mode !== 'transfer' && <LegRouteSource leg={measuredLegs[legIndex]} index={legIndex} risks={displayedRisks[legIndex]}
                      estimatedAscentM={terrain && terrain[legIndex] !== leg ? elevation.legs[legIndex].ascentM : undefined}>
                      {!leg.isPending && leg.review && (
                        <RouteReviewCard legId={leg.id} review={leg.review} />
                      )}
                      <LegFerry leg={leg} index={legIndex} />
                      {roadLabels[legIndex] && <p className="py-1 text-[11px] text-muted">{roadLabels[legIndex]}</p>}
                      <LegRisks key={leg.id} index={legIndex} risks={displayedRisks[legIndex]} />
                    </LegRouteSource>}
                  </div>}
                </div>
              })}
            </div>
          )}
          {(notices.length > 0 || riskKinds.length > 0 || dismissedRiskKeys.length > 0) && (
            <div data-testid="route-quality-bar" className="mt-1 space-y-1 text-[11px] tabular-nums text-muted">
              <div className="flex flex-wrap items-center gap-1 whitespace-nowrap">
                {riskKinds.map((kind) => {
                  const open = expandedRisk === kind
                  const danger = kind === 'contraflow' || displayedRisks.some((items) => items.some((r) => r.kind === kind && r.access === 'prohibited'))
                  return <button key={kind} type="button" data-testid={`sidebar-${kind}-toggle`} aria-expanded={open}
                    title={`点击展开/收起全程${RISK_LABELS[kind]}明细`}
                    onClick={() => setExpandedRisk(open ? null : kind)}
                    className="inline-flex h-5 items-center gap-1 rounded-full px-1.5 hover:bg-hover hover:text-ink aria-expanded:bg-hover aria-expanded:text-ink">
                    <span aria-hidden="true" className={'ui-dot ' + (danger ? 'is-danger' : 'is-warning')} />
                    {RISK_LABELS[kind]} {qualitySummary[`${kind}Count`]}
                  </button>
                })}
                {notices.map(({ label, count, danger }) => (
                  <span key={label} className="inline-flex h-5 items-center gap-1 rounded-full px-1.5">
                    <span aria-hidden="true" className={'ui-dot ' + (danger ? 'is-danger' : label === '待算' ? '' : 'is-warning')} />
                    {label} {count} 段
                  </span>
                ))}
                {dismissedRiskKeys.length > 0 && (
                  <button type="button" data-testid="restore-dismissed-risks-btn"
                    onClick={() => void restoreDismissedRisks()} title="清除已消除记忆并恢复全部路段风险提示"
                    className="ml-auto h-6 shrink-0 rounded px-1.5 hover:bg-hover hover:text-ink">
                    恢复已消除 ({dismissedRiskKeys.length})
                  </button>
                )}
              </div>
              {expandedRisk && riskKinds.includes(expandedRisk) && (
                <div className="max-h-[min(8rem,16vh)] overflow-y-auto rounded-lg bg-panel px-1.5 py-0.5">
                  {displayedRisks.map((items, index) => {
                    const risks = items.filter((risk) => risk.kind === expandedRisk)
                    return risks.length ? <RiskRows key={legs[index].id} risks={risks} index={index} showLeg /> : null
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Nogo Blacklist Points */}
        {nogoPoints.length > 0 && (
          <div className="border-t border-line pt-2">
            <div className="mb-1.5 flex items-center justify-between font-medium">
              <span className="flex items-center gap-1.5">
                <Ban className="size-3.5 text-muted" /> 禁行绕开点 ({nogoPoints.length})
              </span>
              <button type="button" data-testid="clear-nogos-btn" onClick={() => void clearNogoPoints()}
                className="rounded px-1.5 py-1 text-[11px] text-muted hover:bg-hover hover:text-ink">
                清空全部
              </button>
            </div>
            {nogoPoints.map((np) => (
              <div key={np.id} className="flex items-center gap-1 rounded text-[11px] hover:bg-panel">
                <button type="button" onClick={() => flyToWaypoint(np)} title="点击定位至禁行绕开区"
                  className="min-w-0 flex-1 truncate px-1 py-1.5 text-left tabular-nums text-muted hover:text-ink">
                  {np.label || '禁行绕开'} · {np.lat.toFixed(4)}, {np.lon.toFixed(4)}
                </button>
                <button type="button" data-remove-nogo={np.id} onClick={() => void removeNogoPoint(np.id)}
                  title="移除禁行点" className="ui-icon-btn size-6">
                  <Trash2 className="size-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Cue Points */}
        <div className="space-y-1.5 border-t border-line pt-2">
          <div className="flex items-center justify-between">
            {cuePoints.length > 0 && <span className="font-medium">码表路点提示 ({cuePoints.length})</span>}
            <button type="button" aria-expanded={addingCue} onClick={() => setAddingCue(!addingCue)}
              className="-ml-1 flex h-7 items-center gap-1 rounded px-1 text-muted hover:bg-hover hover:text-ink">
              {addingCue ? <X className="size-3.5" /> : <Plus className="size-3.5" />}
              {addingCue ? '取消添加' : '添加路点提示'}
            </button>
            <button type="button" title="路书名称、插点与合并" aria-label="管理路书与分段"
              className="ui-icon-btn size-6" aria-expanded={manageOpen} onClick={() => setManageOpen(!manageOpen)}>
              <Ellipsis size={16} />
            </button>
          </div>
          {manageOpen && <div className="island-enter space-y-1 rounded-lg bg-panel p-2">
            <div className="flex items-center gap-2">
              <input
                value={routeName}
                onChange={(e) => setRouteName(e.target.value)}
                aria-label="路书名称"
                className="-ml-1 min-w-0 flex-1 rounded bg-transparent px-1 py-1 text-[15px] font-semibold tracking-tight placeholder:text-muted hover:bg-panel focus:bg-panel"
                placeholder="输入路书名称..."
              />
              <button type="button" onClick={() => void handleConvertToFootprintDraft()} disabled={!hasCompleted}
                aria-label="转为历史足迹“待核草线”" title="转为历史足迹“待核草线”" className="ui-icon-btn size-7">
                <FileClock aria-hidden="true" className="size-4" />
              </button>
            </div>
            <div className="flex min-h-6 items-center justify-between gap-1">
              <span>分段编辑</span>
              <div className="flex items-center gap-1 text-[11px] text-muted">
                {waypoints.length >= 2 && (
                  <button
                    onClick={() => {
                      const next = !insertModeOpen
                      setInsertModeOpen(next)
                      if (!next) setPendingInsertLegIndex(null)
                      if (next) setMergeModeOpen(false)
                    }}
                    title="唤醒/隐藏分段插入途经点按钮"
                    aria-pressed={insertModeOpen || pendingInsertLegIndex !== null}
                    className="flex h-6 items-center gap-0.5 rounded px-1 hover:bg-hover hover:text-ink aria-pressed:bg-hover aria-pressed:text-ink"
                  >
                    <Plus className="size-3" /> 插入途经点
                  </button>
                )}
                {legs.length >= 2 && (
                  <button
                    onClick={() => {
                      const next = !mergeModeOpen
                      setMergeModeOpen(next)
                      setSelectedLegIndices([])
                      if (next) {
                        setInsertModeOpen(false)
                        setPendingInsertLegIndex(null)
                      }
                    }}
                    title="合并两段及以上连续路线"
                    aria-pressed={mergeModeOpen}
                    className="flex h-6 items-center gap-0.5 rounded px-1 hover:bg-hover hover:text-ink aria-pressed:bg-hover aria-pressed:text-ink"
                  >
                    <GitMerge className="size-3" /> 合并分段
                  </button>
                )}
              </div>
            </div>
          </div>}
          {addingCue && <div className="flex gap-1.5">
            <input
              value={cueName}
              onChange={(e) => {
                const v = e.target.value
                setCueName(v)
                if (!manualCueType) {
                  const inferred = inferCueTypeFromText(v)
                  if (inferred) setCueType(inferred)
                }
              }}
              placeholder="备注（选填）"
              aria-label="路点提示备注"
              className="min-w-0 flex-1 rounded-md border border-line bg-panel px-2 py-1.5 text-[11px]"
            />
            <select
              value={cueType}
              onChange={(e) => {
                setCueType(e.target.value as CuePoint['type'])
                setManualCueType(true)
              }}
              aria-label="路点提示类型"
              className="rounded-md border border-line bg-panel px-1.5 py-1 text-[11px]"
            >
              {(Object.keys(CUE_TYPE_META) as CuePoint['type'][]).map((t) => (
                <option key={t} value={t}>
                  {CUE_TYPE_META[t].label}
                </option>
              ))}
            </select>
            <button type="button" onClick={handleAddCueAtLastWaypoint}
              title="在最后一个途经点添加路点提示"
              className="rounded-md bg-panel px-2.5 font-medium text-ink hover:bg-hover">添加</button>
          </div>}
          {cuePoints.map((cp) => {
            const meta = CUE_TYPE_META[cp.type] ?? CUE_TYPE_META.generic
            if (editingCueId === cp.id) {
              return (
                <div
                  key={cp.id}
                  className="flex items-center gap-1 rounded-md bg-panel p-1 text-[11px]"
                >
                  <input
                    value={editCueName}
                    onChange={(e) => setEditCueName(e.target.value)}
                    aria-label="编辑路点提示备注"
                    className="min-w-0 flex-1 rounded border border-line bg-workspace px-1.5 py-1"
                  />
                  <select
                    value={editCueType}
                    onChange={(e) => setEditCueType(e.target.value as CuePoint['type'])}
                    aria-label="编辑路点提示类型"
                    className="rounded border border-line bg-workspace px-1 py-1"
                  >
                    {(Object.keys(CUE_TYPE_META) as CuePoint['type'][]).map((t) => (
                      <option key={t} value={t}>
                        {CUE_TYPE_META[t].label}
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={() => {
                      updateCuePoint(cp.id, {
                        name: editCueName.trim(),
                        type: editCueType
                      })
                      setEditingCueId(null)
                    }}
                    className="ui-icon-btn size-6"
                    title="保存"
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => setEditingCueId(null)}
                    className="ui-icon-btn size-6"
                    title="取消"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )
            }
            return (
              <div key={cp.id} className="flex items-center gap-1 rounded text-[11px] hover:bg-panel">
                <button type="button" onClick={() => flyToCuePoint(cp)} title="点击定位到地图位置"
                  className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left">
                  <span className="shrink-0 rounded bg-hover px-1.5 py-0.5">{meta.label}</span>
                  {cp.name.trim() && cp.name.trim() !== meta.label && <span className="text-left [overflow-wrap:anywhere]">{cp.name}</span>}
                  <span className="shrink-0 tabular-nums text-muted">{cp.detached ? '待定位' : '(' + (cp.distanceM / 1000).toFixed(1) + ' km)'}</span>
                </button>
                {cp.detached && <button type="button" className="ui-tool text-xs" disabled={incomplete}
                  title="当前提示暂不导出，点击后按当前路线重新定位"
                  onClick={() => useAppStore.getState().updateCuePoint(cp.id, { lon: cp.lon, lat: cp.lat })}>重新关联</button>}
                <div className="flex">
                  <button type="button"
                    onClick={() => {
                      setEditingCueId(cp.id)
                      setEditCueName(cp.name)
                      setEditCueType(cp.type)
                    }}
                    title="编辑提示"
                    className="ui-icon-btn size-6"
                  >
                    <Edit3 className="w-3 h-3" />
                  </button>
                  <button type="button" onClick={() => removeCuePoint(cp.id)} title="删除提示" className="ui-icon-btn size-6">
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Export Footer */}
      <div className="grid shrink-0 grid-cols-[1fr_.8fr_1.1fr] gap-2 border-t border-line px-3.5 py-3">
        {(['fit', 'gpx', 'geojson'] as const).map((format) => (
          <button key={format} type="button" onClick={() => void handleExport(format)}
            disabled={format !== 'geojson' && legs.some(hasProhibitedCrossing)}
            className={'ui-key flex h-[34px] items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium disabled:opacity-50 ' +
              (format === 'fit' ? 'ui-primary export-fit' : 'bg-panel text-ink enabled:hover:bg-hover')}>
            <Download aria-hidden="true" className="size-3.5" />
            {format === 'fit' ? 'FIT 路书' : format === 'gpx' ? 'GPX' : 'GeoJSON'}
          </button>
        ))}
      </div>
    </div>
  )
}
