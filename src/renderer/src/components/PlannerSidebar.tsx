/**
 * @file src/renderer/src/components/PlannerSidebar.tsx
 * @description 路书规划模式侧边栏面板。
 * 提供路线名称编辑、全局骑行策略切换、分段重算与避让点管理、
 * 途经点顺序调整/插点/合并/返程、风险路段定位审计、码表路点提示管理及 GPX/FIT/GeoJSON 导出。
 */
import React, { useEffect, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  ArrowUpDown,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  Edit3,
  Flag,
  GitMerge,
  GripVertical,
  Milestone,
  Mountain,
  Pencil,
  Plus,
  Redo2,
  RotateCcw,
  Route,
  Sparkles,
  Trash2,
  Undo2,
  X
} from 'lucide-react'
import { wgs84ToGcj02Coord } from '@shared/coords'
import { crossingRequiresExportReview, navigationExportIssue, navigationExportReviewCrossings, resolveRiskDistanceSpan, routeAccessHold, ROUTE_LEG_LIMIT_M, ROUTE_LEG_LIMIT_MESSAGE } from '@shared/geo'
import { footprintDraftRuns, measureCompletedRoutes, measuredRiskSpan } from '@shared/route-measurements'
import { ferryStatus } from '@shared/route-ferry'
import { AMAP_BICYCLING_PROFILE, canPrepareRoutingCoverage, isCyclingMode, lacksRoutingCoverage } from '@shared/route-choices'
import { LegFerry } from './LegFerry'
import { CUE_TYPE_META, CYCLING_ROUTE_PALETTE, inferCueTypeFromText } from '@shared/opacity'
import type { ClimbPreference, CuePoint, CyclingMode, RouteLeg, RouteRiskSegment, RoutingIssue, RoutingMode } from '@shared/types'
import { emergencyRouteProviders, useAppStore } from '../store/useAppStore'
import { RouteReviewCard } from './RouteReviewCard'

const STRATEGIES = [
  { mode: 'cycle-main', label: '大路优先', icon: Milestone },
  { mode: 'cycle-low-climb', label: '最小爬坡', icon: Mountain },
  { mode: 'cycle-shortest', label: '最近距离', icon: ArrowUpRight }
] as const

const LEG_LABELS: Record<RoutingMode, string> = {
  'cycle-frontage': '骑行 · 辅路优先',
  'cycle-main': '骑行 · 顺畅主路',
  'cycle-low-climb': '骑行 · 最小爬坡',
  'cycle-shortest': '骑行 · 最近距离',
  ferry: '水上段（手绘）',
  freehand: '手绘折线 (Survey)'
}

const ROUTING_ISSUE_LABELS: Record<RoutingIssue['code'], string> = {
  'missing-map': '缺少路网',
  'outside-coverage': '缺少路网',
  'no-nearby-road': '附近无可骑道路',
  disconnected: '路网未接通',
  'blocked-stop': '点位在避让范围内',
  'blocked-crossing': '桥隧禁止骑行',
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

const exceedsSegmentLimit = (leg: RouteLeg) => isCyclingMode(leg.mode) &&
  (leg.limitExceededM != null || leg.distanceM > ROUTE_LEG_LIMIT_M)

function legStatus(leg: RouteLeg, measured: ReturnType<typeof measureCompletedRoutes>['legs'][number]): string {
  if (!measured.hasPath) return leg.isPending || exceedsSegmentLimit(leg) ? '' : failureLabel(leg)
  const distance = (measured.distanceM / 1000).toFixed(2) + ' km'
  return measured.complete ? distance : '已算 ' + distance + ' · ' + failureLabel(leg)
}

function LegStrategy({ leg, index }: { leg: RouteLeg; index: number }) {
  const changeMode = useAppStore((s) => s.setLegMode)
  const busy = useAppStore((s) => s.isLegRouting(leg.id))
  if (!isCyclingMode(leg.mode)) {
    return <span data-leg-mode={leg.mode} className="truncate text-[11px] text-neutral-300">{LEG_LABELS[leg.mode]}</span>
  }
  const intended = leg.requestedMode ?? leg.mode
  const awaiting = leg.requestedMode !== undefined && leg.requestedMode !== leg.mode
  const color = CYCLING_ROUTE_PALETTE[intended]
  const changeStatus = (awaiting || leg.strategyIssue) ? [LEG_LABELS[leg.mode], leg.strategyIssue].filter(Boolean).join('。') : undefined
  const amapFallback = leg.parts?.some((part) => part.source === 'amap-cycling' && part.profile === AMAP_BICYCLING_PROFILE)
  return <>
    <div className="relative min-w-0">
      <select aria-label={`第 ${index + 1} 段骑行策略`} data-leg-mode={leg.mode} value={intended}
        title={changeStatus} aria-description={changeStatus}
        onChange={(event) => void changeMode(index, event.target.value as CyclingMode)}
        style={{ color: color.pale, borderColor: color.outline + '80' }}
        className="max-w-full appearance-none cursor-pointer rounded border bg-neutral-900 py-0.5 pl-1.5 pr-5 text-[11px] focus-visible:outline">
        <option value="cycle-frontage">{LEG_LABELS['cycle-frontage']}</option>
        {STRATEGIES.map(({ mode }) => <option key={mode} value={mode}>{LEG_LABELS[mode]}</option>)}
      </select>
      <ChevronDown aria-hidden="true" style={{ color: color.pale }} className="pointer-events-none absolute right-1 top-1/2 h-3 w-3 -translate-y-1/2" />
    </div>
    {!exceedsSegmentLimit(leg) && !busy && changeStatus && <span
      data-testid={`leg-strategy-status-${index}`} title={changeStatus}
      className="shrink-0 text-[10px] text-amber-300">待重算</span>}
    {!leg.isDirectFallback && leg.parts?.some((part) => part.source === 'amap-cycling') &&
      <span className="shrink-0 text-[10px] text-neutral-400"
        data-testid={amapFallback ? `leg-amap-fallback-${index}` : undefined}
        title={amapFallback ? '高德普通自行车算路，采用高德的骑行策略' : undefined}>{amapFallback ? '高德兜底' : '高德'}</span>}
    {!leg.isDirectFallback && leg.parts?.some((part) => part.source === 'local-go') &&
      <span className="shrink-0 text-[10px] text-neutral-400" data-testid={`leg-local-go-${index}`}>本地 Go</span>}
  </>
}

function LegRetry({ legId, index }: { legId: string; index: number }) {
  const busy = useAppStore((s) => s.isLegRouting(legId))
  const stage = useAppStore((s) => s.routeProgress[legId])
  const retry = useAppStore((s) => s.retryLeg)
  const cancel = useAppStore((s) => s.cancelLegDownload)
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!busy) return
    const start = Date.now()
    setSeconds(0)
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [busy, legId, stage])
  const downloading = busy && stage === 'preparing-coverage'
  const text = downloading ? '下载路网' : stage === 'routing-online' ? '在线应急算路' : stage === 'routing' ? '接通路线' : '算路中'
  return <>{busy && <span role="status" data-testid={`leg-progress-${index}`}
    data-stage={stage} className="text-[11px] text-emerald-400 tabular-nums">
    {text}{seconds >= 3 ? <span aria-hidden="true"> {seconds} 秒</span> : '…'}
  </span>}{downloading ? <button type="button" data-testid={`cancel-leg-download-${index}`} title="取消瓦片下载"
    aria-label={`取消第 ${index + 1} 段瓦片下载`} onClick={() => cancel(legId)}
    className="grid h-6 w-6 shrink-0 place-items-center rounded text-neutral-400 hover:bg-neutral-700 hover:text-white focus-visible:outline">
    <X aria-hidden="true" className="h-3.5 w-3.5" />
  </button> : <button type="button" data-testid={`retry-leg-${index}`} title="重算本段"
    aria-label={`重算第 ${index + 1} 段`} aria-busy={busy} disabled={busy} onClick={() => void retry(legId)}
    className="grid h-6 w-6 shrink-0 place-items-center rounded text-neutral-400 hover:bg-neutral-700 hover:text-white focus-visible:outline disabled:opacity-50">
    <RotateCcw aria-hidden="true" className={'h-3.5 w-3.5' + (busy ? ' motion-safe:animate-spin' : '')} />
  </button>}</>
}

function LegTileProgress({ legId, index }: { legId: string; index: number }) {
  const progress = useAppStore((s) => s.routeTileProgress[legId])
  const useOnline = useAppStore((s) => s.useOnlineLegRouting)
  const [switching, setSwitching] = useState(false)
  if (!progress) return null
  const downloaded = (progress.downloadedBytes / (1024 * 1024)).toFixed(1)
  const total = progress.totalBytes === undefined ? null : (progress.totalBytes / (1024 * 1024)).toFixed(1)
  return <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
    <span data-testid={`leg-tile-progress-${index}`} className="tabular-nums text-neutral-300">
      {progress.tile} · {total === null ? downloaded : `${downloaded} / ${total}`} MiB
    </span>
    {progress.canUseOnline && <button type="button" data-testid={`use-online-leg-${index}`}
      title="途经点会发送给公共算路服务" disabled={switching}
      onClick={() => {
        setSwitching(true)
        void useOnline(legId).finally(() => setSwitching(false))
      }}
      className="rounded px-1 text-sky-300 underline underline-offset-2 hover:text-sky-100 focus-visible:outline disabled:opacity-50">
      改用在线应急
    </button>}
  </div>
}

export function LegRouteSource({ leg, index }: { leg: RouteLeg; index: number }) {
  const retry = useAppStore((s) => s.retryLeg)
  const busy = useAppStore((s) => s.isLegRouting(leg.id))
  if (leg.isPending) return null
  const providers = emergencyRouteProviders(leg)
  if (providers.length) return <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
    <span data-testid={`leg-online-source-${index}`} className="text-amber-300">
      全球在线应急（{providers.join(' / ')}）
    </span>
    <button type="button" data-testid={`retry-offline-leg-${index}`} disabled={busy}
      onClick={() => void retry(leg.id, 'never')}
      className="rounded text-sky-300 underline underline-offset-2 hover:text-sky-100 focus-visible:outline disabled:opacity-50">
      补离线瓦片并重算
    </button>
  </div>
  if (!leg.isDirectFallback && leg.parts?.length && leg.parts.every((part) => part.source === 'local-brouter')) {
    return <span className="text-[10px] text-neutral-400" data-testid={`leg-local-brouter-${index}`}>本地 BRouter 离线</span>
  }
  return null
}

export function LegNavigationHold({ leg, index }: { leg: RouteLeg; index: number }) {
  const hold = routeAccessHold(leg)
  if (!hold && !leg.risks?.some(crossingRequiresExportReview)) return null
  return <p data-testid={`leg-bridge-tunnel-hold-${index}`} role="status"
    className="flex items-start gap-1 rounded border border-orange-600/60 bg-orange-950/55 px-1.5 py-1 text-[11px] text-orange-200">
    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
    {hold === 'prohibited' ? '桥隧禁骑，请绕行。当前路径仅可保存草稿。' : hold === 'unverified'
      ? '桥隧骑行通行待核实，当前路径仅可保存草稿。'
      : '桥隧缺少骑行通行标签，导出导航时需逐项核验。'}
  </p>
}

export const PlannerSidebar: React.FC = () => {
  const routeName = useAppStore((s) => s.routeName)
  const setRouteName = useAppStore((s) => s.setRouteName)
  const defaultRoutingMode = useAppStore((s) => s.defaultRoutingMode)
  const setDefaultRoutingMode = useAppStore((s) => s.setDefaultRoutingMode)
  const setCyclingStrategy = useAppStore((s) => s.setCyclingStrategy)
  const climbPreference = useAppStore((s) => s.climbPreference)
  const setClimbPreference = useAppStore((s) => s.setClimbPreference)
  const [strategyScope, setStrategyScope] = useState<'all' | 'next'>('all')
  const nogoPoints = useAppStore((s) => s.nogoPoints)
  const addNogoPoint = useAppStore((s) => s.addNogoPoint)
  const removeNogoPoint = useAppStore((s) => s.removeNogoPoint)
  const clearNogoPoints = useAppStore((s) => s.clearNogoPoints)
  const dismissedRiskKeys = useAppStore((s) => s.dismissedRiskKeys)
  const restoreDismissedRisks = useAppStore((s) => s.restoreDismissedRisks)
  const waypoints = useAppStore((s) => s.waypoints)
  const legs = useAppStore((s) => s.legs)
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
  const isRouting = useAppStore((s) => s.isRouting)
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
  const focusRiskSegment = useAppStore((s) => s.focusRiskSegment)
  const focusedRisk = useAppStore((s) => s.focusedRisk)
  const dismissLegRisk = useAppStore((s) => s.dismissLegRisk)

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
  const [expandedSteepLegs, setExpandedSteepLegs] = useState<Record<string, boolean>>({})
  const [expandedBridgeLegs, setExpandedBridgeLegs] = useState<Record<string, boolean>>({})
  const [expandedTunnelLegs, setExpandedTunnelLegs] = useState<Record<string, boolean>>({})
  const [expandedContraflowLegs, setExpandedContraflowLegs] = useState<Record<string, boolean>>({})

  const measurements = measureCompletedRoutes(legs)
  const hasCompleted = measurements.legs.some((l) => l.hasPath)
  const incomplete = measurements.legs.some((l) => !l.complete)
  const hasUnverifiedWater = legs.some((leg) => {
    const status = ferryStatus(leg)
    return status === 'manual' || status === 'unknown'
  })
  const hasEmergencyRoute = legs.some((leg) => !leg.isPending && emergencyRouteProviders(leg).length > 0)
  const hasAccessHold = legs.some((leg) => routeAccessHold(leg))
  const hasCrossingReview = navigationExportReviewCrossings(legs).length > 0
  const exportRiskNote = hasAccessHold || hasCrossingReview ? 'navigation-export-hold-note' : undefined
  const partialElevation = incomplete || measurements.partialElevation
  const displayedRisks = React.useMemo(() => legs.map((leg, i) => {
    if (measurements.legs[i].complete) return leg.risks ?? []
    return (leg.risks ?? []).filter((risk) => risk.access || (measurements.legs[i].hasPath &&
      measuredRiskSpan({ ...resolveRiskDistanceSpan(legs, i, risk), legIndex: i }, measurements)))
  }), [legs, measurements])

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
        pushToast(`已导出 ${format.toUpperCase()} 至 ${res.savedPath}`, 'success')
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
            notes: [`从路书「${plan.name}」转入草线`, note].filter(Boolean).join(' · ')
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

  const flyToRiskSegment = (legIndex: number, risk: RouteRiskSegment) => {
    focusRiskSegment(legIndex, risk)
  }

  const avoidRiskSegment = (e: React.MouseEvent, risk: RouteRiskSegment) => {
    e.stopPropagation()
    const coords = risk.coordinates
    const mid = coords[Math.floor(coords.length / 2)]
    if (!mid) return
    const shortLabel = risk.label.replace(/\s*\(.*$/, '').slice(0, 14) || '绕开风险段'
    void addNogoPoint(mid[0], mid[1], `绕开·${shortLabel}`, 150)
  }

  const qualitySummary = React.useMemo(() => {
    let missingCoverageCount = 0
    let unconnectedCount = 0
    let directFallbackCount = 0
    let pendingCount = 0
    let incompleteAuditCount = 0
    let routingWarningCount = 0
    let contraflowCount = 0
    let tunnelCount = 0
    let bridgeCount = 0
    let steepCount = 0
    for (const [i, l] of legs.entries()) {
      if (!l.isPending && l.isDirectFallback && !exceedsSegmentLimit(l)) {
        if (lacksRoutingCoverage(l.routingIssue)) missingCoverageCount++
        else if (l.coordinates.length < 2) unconnectedCount++
        else directFallbackCount++
      }
      if (l.isPending) pendingCount++
      if (l.auditIncomplete && !l.isDirectFallback) incompleteAuditCount++
      if (l.warning && !l.isDirectFallback && !l.isPending) routingWarningCount++
      for (const r of displayedRisks[i]) {
        if (r.kind === 'contraflow') contraflowCount++
        else if (r.kind === 'tunnel') tunnelCount++
        else if (r.kind === 'bridge') bridgeCount++
        else if (r.kind === 'steep') steepCount++
      }
    }
    return { missingCoverageCount, unconnectedCount, directFallbackCount, pendingCount, incompleteAuditCount,
      routingWarningCount, contraflowCount, tunnelCount, bridgeCount, steepCount }
  }, [legs, displayedRisks])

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

  return (
    <div className="flex flex-col h-full text-xs">
      {/* Route Name & Summary */}
      <div className="p-3 border-b border-neutral-700/80 space-y-2.5">
        <div className="flex items-center gap-2">
          <Route className="w-4 h-4 text-emerald-400 shrink-0" />
          <input
            value={routeName}
            onChange={(e) => setRouteName(e.target.value)}
            className="w-full bg-neutral-900/80 border border-neutral-700 rounded px-2 py-1 text-xs font-medium focus:outline-none focus:border-emerald-500"
            placeholder="输入路书名称..."
          />
        </div>

        <div className="grid grid-cols-3 gap-1.5 bg-neutral-900/65 rounded-lg p-2 border border-neutral-700/80">
          <div>
            <div className="text-[10px] text-neutral-400">{incomplete ? '已算里程' : hasUnverifiedWater ? '草案里程' : '总里程'}</div>
            <div data-testid="plan-distance" className="text-sm font-semibold tabular-nums text-emerald-400">
              {hasCompleted ? `${(measurements.distanceM / 1000).toFixed(2)} km` : qualitySummary.pendingCount && isRouting ? '算路中…' : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-neutral-400">{partialElevation ? '已知爬升' : '累计爬升'}</div>
            <div data-testid="plan-ascent" className="text-sm font-semibold tabular-nums text-amber-400">
              {measurements.profiles.length ? '+' + measurements.ascentM + ' m' : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-neutral-400">{partialElevation ? '已知下降' : '累计下降'}</div>
            <div data-testid="plan-descent" className="text-sm font-semibold tabular-nums text-sky-400">
              {measurements.profiles.length ? '−' + measurements.descentM + ' m' : '—'}
            </div>
          </div>
        </div>

        {(Object.values(qualitySummary).some((count) => count > 0) || dismissedRiskKeys.length > 0) && (
          <div
            data-testid="route-quality-bar"
            className="flex flex-wrap items-center gap-1 px-2 py-1.5 rounded-lg bg-neutral-900/60 border border-neutral-700/75 text-[10px]"
          >
            {qualitySummary.pendingCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-sky-950/70 border border-sky-500/50 text-sky-300">
                待算 {qualitySummary.pendingCount} 段
              </span>
            )}
            {qualitySummary.incompleteAuditCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-500/50 text-amber-300">
                审计资料不全 {qualitySummary.incompleteAuditCount} 段
              </span>
            )}
            {qualitySummary.routingWarningCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-500/50 text-amber-300">
                算路提示 {qualitySummary.routingWarningCount} 段
              </span>
            )}
            {qualitySummary.missingCoverageCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-500/50 text-amber-300">
                缺少路网 {qualitySummary.missingCoverageCount} 段
              </span>
            )}
            {qualitySummary.unconnectedCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-rose-950/80 border border-rose-500/60 text-rose-300">
                未接通 {qualitySummary.unconnectedCount} 段
              </span>
            )}
            {qualitySummary.directFallbackCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-rose-950/80 border border-rose-500/60 text-rose-300 font-medium">
                直连 {qualitySummary.directFallbackCount} 段
              </span>
            )}
            {qualitySummary.contraflowCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-rose-950/70 border border-rose-500/50 text-rose-300">
                逆行 {qualitySummary.contraflowCount}
              </span>
            )}
            {qualitySummary.tunnelCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-500/50 text-amber-300">
                隧道 {qualitySummary.tunnelCount}
              </span>
            )}
            {qualitySummary.bridgeCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-500/50 text-amber-300">
                桥梁 {qualitySummary.bridgeCount}
              </span>
            )}
            {qualitySummary.steepCount > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-fuchsia-950/70 border border-fuchsia-500/50 text-fuchsia-300">
                陡坡 {qualitySummary.steepCount}
              </span>
            )}
            {dismissedRiskKeys.length > 0 && (
              <button
                type="button"
                data-testid="restore-dismissed-risks-btn"
                onClick={() => void restoreDismissedRisks()}
                title="清除已消除记忆并恢复全部路段风险提示"
                className="ml-auto px-1.5 py-0.5 rounded bg-neutral-700/80 hover:bg-neutral-600 text-neutral-200 transition"
              >
                恢复已消除 ({dismissedRiskKeys.length})
              </button>
            )}
          </div>
        )}

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-neutral-300">{strategyScope === 'all' && intendedModes.size > 1 ? '骑行策略 · 分段设置' : '骑行策略'}</span>
            <div role="group" aria-label="策略应用范围" className="inline-flex rounded border border-neutral-700/80 bg-neutral-900 p-0.5">
              {(['all', 'next'] as const).map((scope) => <button type="button" key={scope} data-strategy-scope={scope}
                aria-pressed={strategyScope === scope} onClick={() => setStrategyScope(scope)}
                className={'rounded px-2 py-0.5 text-[10px] font-medium focus-visible:outline ' +
                  (strategyScope === scope ? 'bg-neutral-600 text-white' : 'text-neutral-400 hover:text-white')}>
                {scope === 'all' ? '全程' : '下一段'}
              </button>)}
            </div>
          </div>
          <div role="group" aria-label="骑行路线策略" className="grid grid-cols-3 gap-1">
            {STRATEGIES.map(({ mode, label, icon: Icon }) => {
              const { active, outline, ink, pale } = CYCLING_ROUTE_PALETTE[mode]
              const selected = selectedStrategy === mode
              return <button type="button" key={mode} data-cycling-strategy={mode} aria-pressed={selected}
                disabled={allManual} title={allManual ? '当前路书没有可切换的骑行分段' : undefined}
                onClick={() => strategyScope === 'all' ? void setCyclingStrategy(mode) : setDefaultRoutingMode(mode)}
                style={{ color: selected ? ink : pale, borderColor: selected ? active : outline + '70', backgroundColor: selected ? pale : undefined }}
                className="flex min-h-7 items-center justify-center gap-1 rounded border bg-neutral-900 text-xs font-semibold hover:brightness-110 focus-visible:outline disabled:opacity-45">
                <Icon aria-hidden="true" className="h-3.5 w-3.5" />{label}
              </button>
            })}
          </div>
          <label className="flex items-center justify-between gap-2 text-[11px] text-neutral-300">
            骑行坡度偏好
            <select value={climbPreference} onChange={(event) => void setClimbPreference(event.target.value as ClimbPreference)}
              className="rounded border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-neutral-200 focus-visible:outline">
              <option value="flat">更偏平缓</option>
              <option value="balanced">均衡标准</option>
              <option value="climber">接受爬坡</option>
            </select>
          </label>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={undoPlanner}
            disabled={undoStack.length === 0}
            title="撤销 (Ctrl+Z)"
            className="flex-1 flex items-center justify-center gap-1 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 disabled:opacity-40"
          >
            <Undo2 className="w-3.5 h-3.5" /> 撤销
          </button>
          <button
            onClick={redoPlanner}
            disabled={redoStack.length === 0}
            title="重做 (Ctrl+Y)"
            className="flex-1 flex items-center justify-center gap-1 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 disabled:opacity-40"
          >
            <Redo2 className="w-3.5 h-3.5" /> 重做
          </button>
          <button
            onClick={() => void reverseRoute()}
            disabled={waypoints.length < 2}
            title="反转起终点"
            className="flex-1 flex items-center justify-center gap-1 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 disabled:opacity-40"
          >
            <ArrowUpDown className="w-3.5 h-3.5" /> 返程
          </button>
          <button
            onClick={clearRoute}
            disabled={waypoints.length === 0}
            title="清空路线"
            className="p-1.5 rounded bg-neutral-700/80 hover:bg-rose-900/60 text-rose-400 disabled:opacity-40"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>

        <button
          onClick={() => setDrawingFreehand(!isDrawingFreehand)}
          className={`w-full flex items-center justify-center gap-1.5 py-1.5 rounded font-medium border transition ${
            isDrawingFreehand
              ? 'bg-pink-600/20 border-pink-500 text-pink-300'
              : 'bg-neutral-700/70 border-neutral-600 hover:bg-neutral-600/80 text-neutral-100'
          }`}
        >
          <Pencil className="w-3.5 h-3.5" />
          {isDrawingFreehand ? '正在手绘折线（双击结束）' : '地图手绘无路网折线 (Survey)'}
        </button>
      </div>

      {/* Waypoints & Legs */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        <div>
          <div className="flex items-center justify-between gap-1 mb-1.5">
            <span className="font-semibold text-neutral-300">途经点 ({waypoints.length})</span>
            <div className="flex items-center gap-1">
              {isRouting && <span className="text-[11px] text-emerald-400 animate-pulse mr-1">算路中...</span>}
              {waypoints.length >= 2 && (
                <button
                  onClick={() => {
                    const next = !insertModeOpen
                    setInsertModeOpen(next)
                    if (!next) setPendingInsertLegIndex(null)
                    if (next) setMergeModeOpen(false)
                  }}
                  title="唤醒/隐藏分段插入途经点按钮"
                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium flex items-center gap-0.5 transition ${
                    insertModeOpen || pendingInsertLegIndex !== null
                      ? 'bg-sky-600 text-white'
                      : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                  }`}
                >
                  <Plus className="w-2.5 h-2.5" /> 插入途经点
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
                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium flex items-center gap-0.5 transition ${
                    mergeModeOpen
                      ? 'bg-emerald-600 text-white'
                      : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                  }`}
                >
                  <GitMerge className="w-2.5 h-2.5" /> 合并分段
                </button>
              )}
            </div>
          </div>

          {mergeModeOpen && legs.length >= 2 && (
            <div className="mb-2 p-2 rounded-lg bg-emerald-950/60 border border-emerald-600/60 text-[11px] text-emerald-200 space-y-1.5">
              <div>选择至少两个相邻路段</div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={handleMergeSelected}
                  disabled={selectedLegIndices.length < 2}
                  className="px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium disabled:opacity-40"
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
                  className="px-2 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-emerald-300 font-medium"
                >
                  全部合并 ({legs.length}→1)
                </button>
                <button
                  onClick={() => {
                    setMergeModeOpen(false)
                    setSelectedLegIndices([])
                  }}
                  className="px-2 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 ml-auto"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {pendingInsertLegIndex !== null && (
            <div className="mb-2 p-2 rounded-lg bg-sky-950/70 border border-sky-500/70 text-[11px] text-sky-200 space-y-1.5">
              <div>
                在地图选点，插入第 <span className="font-bold text-white">{pendingInsertLegIndex + 1}</span> 段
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
                  className="px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-500 text-white font-medium"
                >
                  中点插入
                </button>
                <button
                  onClick={() => setPendingInsertLegIndex(null)}
                  className="px-2 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {waypoints.length === 0 ? (
            <div className="p-3 rounded-lg bg-neutral-900/55 border border-dashed border-neutral-600 text-neutral-400 text-[11px] leading-relaxed">
              双击地图设起点，单击添加途经点
            </div>
          ) : (
            <div className="space-y-1.5">
              {waypoints.map((wp, idx) => (
                <div key={wp.id} className="space-y-1">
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
                    className={`flex items-center justify-between bg-neutral-900/75 border rounded px-2 py-1.5 transition ${
                      dragOverIndex === idx && dragIndex !== idx
                        ? 'border-sky-400 bg-sky-950/40'
                        : 'border-neutral-700/80'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <GripVertical
                        className="w-3.5 h-3.5 text-neutral-500 hover:text-neutral-300 cursor-grab shrink-0"
                        aria-label="拖拽排序"
                      />
                      <span
                        className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold text-white shrink-0 ${
                          idx === 0
                            ? 'bg-emerald-600'
                            : idx === waypoints.length - 1
                              ? 'bg-rose-600'
                              : 'bg-blue-600'
                        }`}
                      >
                        {idx === 0 ? '起' : idx === waypoints.length - 1 ? '终' : idx}
                      </span>
                      <div
                        onClick={() => flyToWaypoint(wp)}
                        title="点击定位到该途经点"
                        className="min-w-0 cursor-pointer hover:text-sky-300"
                      >
                        {wp.label && (
                          <div className="text-[11px] font-medium text-neutral-200 truncate">{wp.label}</div>
                        )}
                        <div className="tabular-nums text-[10px] text-neutral-400 truncate">
                          {wp.lat.toFixed(5)}, {wp.lon.toFixed(5)}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        onClick={() => void reorderWaypoints(idx, idx - 1)}
                        disabled={idx === 0}
                        title="上移一位"
                        className="text-neutral-400 hover:text-sky-400 p-0.5 disabled:opacity-25"
                      >
                        <ChevronUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => void reorderWaypoints(idx, idx + 1)}
                        disabled={idx === waypoints.length - 1}
                        title="下移一位"
                        className="text-neutral-400 hover:text-sky-400 p-0.5 disabled:opacity-25"
                      >
                        <ChevronDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => void removeWaypoint(idx)}
                        title="删除点位"
                        className="text-neutral-400 hover:text-rose-400 p-0.5"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {legs[idx] && (
                    <div className="ml-3 pl-2.5 border-l-2 border-neutral-600 space-y-1 py-0.5">
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {mergeModeOpen && (
                            <input
                              type="checkbox"
                              checked={selectedLegIndices.includes(idx)}
                              onChange={() => toggleLegForMerge(idx)}
                              title={`选择第 ${idx + 1} 段用于合并`}
                              className="accent-emerald-500 shrink-0 cursor-pointer"
                            />
                          )}
                          <LegStrategy leg={legs[idx]} index={idx} />
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {(insertModeOpen || pendingInsertLegIndex !== null) && (
                            <button
                              onClick={() =>
                                setPendingInsertLegIndex(pendingInsertLegIndex === idx ? null : idx)
                              }
                              title="在此两节点之间插入途经点"
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium flex items-center gap-0.5 transition ${
                                pendingInsertLegIndex === idx
                                  ? 'bg-sky-600 text-white'
                                  : 'bg-neutral-800 hover:bg-neutral-700 text-sky-400'
                              }`}
                            >
                              <Plus className="w-2.5 h-2.5" /> 插入
                            </button>
                          )}
                          <span title={legs[idx].warning || (legs[idx].auditIncomplete ? '道路标签或高程资料不全' : undefined)}
                            className={'tabular-nums text-[11px] ' + (legs[idx].isDirectFallback ? 'text-rose-300' : 'text-neutral-400')}>
                            {legStatus(legs[idx], measurements.legs[idx])}
                          </span>
                          <LegRetry legId={legs[idx].id} index={idx} />
                        </div>
                      </div>
                      <LegTileProgress legId={legs[idx].id} index={idx} />
                      <LegRouteSource leg={legs[idx]} index={idx} />
                      <LegNavigationHold leg={legs[idx]} index={idx} />
                      {!routeProgress[legs[idx].id] && canPrepareRoutingCoverage(legs[idx]) && (
                        <button type="button" onClick={() => setActiveModal('local-routing', legs[idx].id)}
                          className="self-start rounded text-[11px] text-sky-300 underline underline-offset-2 focus-visible:outline">
                          查看离线瓦片
                        </button>
                      )}
                      {(exceedsSegmentLimit(legs[idx]) || legs[idx].strategyIssue === ROUTE_LEG_LIMIT_MESSAGE) && <div data-testid={`leg-limit-${idx}`}
                        data-limit-exceeded-m={legs[idx].limitExceededM}
                        className="flex flex-wrap items-center gap-1 text-[11px] text-amber-300">
                        {legs[idx].strategyIssue === ROUTE_LEG_LIMIT_MESSAGE && !exceedsSegmentLimit(legs[idx]) && '所选策略'}
                        {ROUTE_LEG_LIMIT_MESSAGE}
                        <button type="button" onClick={() => setPendingInsertLegIndex(idx)} aria-label="就近添加途经点"
                          className="rounded underline underline-offset-2 focus-visible:outline">就近加点</button>
                      </div>}
                      {roadLabels[idx] && <span className="block text-[10px] text-emerald-400">{roadLabels[idx]}</span>}
                      <LegFerry leg={legs[idx]} index={idx} />
                      {!legs[idx].isPending && legs[idx].review && (
                        <RouteReviewCard legId={legs[idx].id} review={legs[idx].review!} />
                      )}
                      {displayedRisks[idx].length > 0 && (() => {
                        const legRisks = displayedRisks[idx]
                        const contraflowRisks = legRisks.filter((r) => r.kind === 'contraflow')
                        const tunnelRisks = legRisks.filter((r) => r.kind === 'tunnel')
                        const bridgeRisks = legRisks.filter((r) => r.kind === 'bridge')
                        const steepRisks = legRisks.filter((r) => r.kind === 'steep')
                        const legKey = legs[idx].id
                        const isContraflowOpen = Boolean(expandedContraflowLegs[legKey])
                        const isTunnelOpen = Boolean(expandedTunnelLegs[legKey])
                        const isBridgeOpen = Boolean(expandedBridgeLegs[legKey])
                        const isSteepOpen = Boolean(expandedSteepLegs[legKey])
                        const maxSteepPct = steepRisks.reduce(
                          (m, r) => Math.max(m, typeof r.maxGradePct === 'number' ? r.maxGradePct : 0),
                          0
                        )
                        return (
                          <div className="space-y-1">
                            {(contraflowRisks.length > 0 ||
                              tunnelRisks.length > 0 ||
                              bridgeRisks.length > 0 ||
                              steepRisks.length > 0) && (
                              <div className="flex flex-wrap gap-1">
                                {contraflowRisks.length > 0 && (
                                  <button
                                    type="button"
                                    data-testid="sidebar-contraflow-toggle"
                                    onClick={() =>
                                      setExpandedContraflowLegs((prev) => ({
                                        ...prev,
                                        [legKey]: !prev[legKey]
                                      }))
                                    }
                                    title="点击展开/收起本段逆行核实明细"
                                    className={`px-1.5 py-0.5 rounded border text-[10px] flex items-center gap-1 transition ${
                                      isContraflowOpen
                                        ? 'bg-rose-600/80 border-rose-400 text-white'
                                        : 'bg-rose-950/65 border-rose-500/45 text-rose-300 hover:bg-rose-900/60'
                                    }`}
                                  >
                                    <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                                    <span>逆行 {contraflowRisks.length} 处</span>
                                    {isContraflowOpen ? (
                                      <ChevronUp className="w-2.5 h-2.5 shrink-0" />
                                    ) : (
                                      <ChevronDown className="w-2.5 h-2.5 shrink-0" />
                                    )}
                                  </button>
                                )}
                                {tunnelRisks.length > 0 && (
                                  <button
                                    type="button"
                                    data-testid="sidebar-tunnel-toggle"
                                    onClick={() =>
                                      setExpandedTunnelLegs((prev) => ({
                                        ...prev,
                                        [legKey]: !prev[legKey]
                                      }))
                                    }
                                    title="点击展开/收起本段隧道核实明细"
                                    className={`px-1.5 py-0.5 rounded border text-[10px] flex items-center gap-1 transition ${
                                      isTunnelOpen
                                        ? 'bg-amber-600/80 border-amber-400 text-white'
                                        : 'bg-amber-950/60 border-amber-500/45 text-amber-300 hover:bg-amber-900/60'
                                    }`}
                                  >
                                    <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                                    <span>隧道 {tunnelRisks.length} 处</span>
                                    {isTunnelOpen ? (
                                      <ChevronUp className="w-2.5 h-2.5 shrink-0" />
                                    ) : (
                                      <ChevronDown className="w-2.5 h-2.5 shrink-0" />
                                    )}
                                  </button>
                                )}
                                {bridgeRisks.length > 0 && (
                                  <button
                                    type="button"
                                    data-testid="sidebar-bridge-toggle"
                                    onClick={() =>
                                      setExpandedBridgeLegs((prev) => ({
                                        ...prev,
                                        [legKey]: !prev[legKey]
                                      }))
                                    }
                                    title="点击展开/收起本段桥梁核实明细"
                                    className={`px-1.5 py-0.5 rounded border text-[10px] flex items-center gap-1 transition ${
                                      isBridgeOpen
                                        ? 'bg-amber-600/80 border-amber-400 text-white'
                                        : 'bg-amber-950/60 border-amber-500/45 text-amber-300 hover:bg-amber-900/60'
                                    }`}
                                  >
                                    <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                                    <span>桥梁 {bridgeRisks.length} 处</span>
                                    {isBridgeOpen ? (
                                      <ChevronUp className="w-2.5 h-2.5 shrink-0" />
                                    ) : (
                                      <ChevronDown className="w-2.5 h-2.5 shrink-0" />
                                    )}
                                  </button>
                                )}
                                {steepRisks.length > 0 && (
                                  <button
                                    type="button"
                                    data-testid="sidebar-steep-toggle"
                                    onClick={() =>
                                      setExpandedSteepLegs((prev) => ({
                                        ...prev,
                                        [legKey]: !prev[legKey]
                                      }))
                                    }
                                    title="点击展开/收起本段陡坡明细"
                                    className={`px-1.5 py-0.5 rounded border text-[10px] flex items-center gap-1 transition ${
                                      isSteepOpen
                                        ? 'bg-fuchsia-600/80 border-fuchsia-400 text-white'
                                        : 'bg-fuchsia-950/60 border-fuchsia-500/45 text-fuchsia-300 hover:bg-fuchsia-900/60'
                                    }`}
                                  >
                                    <Mountain className="w-2.5 h-2.5 shrink-0" />
                                    <span>
                                      陡坡 {steepRisks.length} 处
                                      {maxSteepPct > 0 ? ` (最大 ${maxSteepPct.toFixed(1)}%)` : ''}
                                    </span>
                                    {isSteepOpen ? (
                                      <ChevronUp className="w-2.5 h-2.5 shrink-0" />
                                    ) : (
                                      <ChevronDown className="w-2.5 h-2.5 shrink-0" />
                                    )}
                                  </button>
                                )}
                              </div>
                            )}
                            {isContraflowOpen && contraflowRisks.length > 0 && (
                              <div className="max-h-36 overflow-y-auto pr-0.5 space-y-1 pt-0.5">
                                {contraflowRisks.map((risk, rIdx) => {
                                  const isFocused =
                                    focusedRisk?.legIndex === idx &&
                                    focusedRisk.kind === 'contraflow' &&
                                    focusedRisk.label === risk.label
                                  return (
                                    <div
                                      key={`contraflow_${rIdx}`}
                                      className={`rounded border flex items-center gap-1 bg-rose-950/65 border-rose-500/45 text-rose-200 overflow-hidden ${
                                        isFocused ? 'ring-1 ring-white/80' : ''
                                      }`}
                                    >
                                      <button
                                        type="button"
                                        data-sidebar-risk="contraflow"
                                        onClick={() => flyToRiskSegment(idx, risk)}
                                        title="点击跳转到地图位置并在海拔剖面图上标记"
                                        className="flex-1 min-w-0 px-1.5 py-0.5 text-[10px] flex items-center gap-1 text-left hover:bg-rose-900/50 transition"
                                      >
                                        <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-rose-400" />
                                        <span className="truncate">{risk.label}</span>
                                      </button>
                                      <button
                                        type="button"
                                        data-avoid-risk="contraflow"
                                        onClick={(e) => avoidRiskSegment(e, risk)}
                                        title="一键在该路段设避让点并自动绕行"
                                        className="px-1.5 py-0.5 border-l border-rose-500/30 hover:bg-rose-600/80 text-rose-300 hover:text-white transition text-[10px] shrink-0"
                                      >
                                        绕开
                                      </button>
                                      <button
                                        type="button"
                                        data-dismiss-risk="contraflow"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          dismissLegRisk(idx, risk)
                                        }}
                                        title="核实已知悉，打勾消除此警示"
                                        aria-label="消除此逆行警示"
                                        className="px-1.5 py-0.5 border-l border-rose-500/30 hover:bg-emerald-600/80 text-rose-300 hover:text-white transition flex items-center gap-0.5 text-[10px] shrink-0"
                                      >
                                        <span className="w-3 h-3 rounded-sm border border-current/70 flex items-center justify-center">
                                          <Check className="w-2 h-2" />
                                        </span>
                                      </button>
                                    </div>
                                  )
                                })}
                              </div>
                            )}
                            {isTunnelOpen && tunnelRisks.length > 0 && (
                              <div className="max-h-36 overflow-y-auto pr-0.5 space-y-1 pt-0.5">
                                {tunnelRisks.map((risk, rIdx) => {
                                  const isFocused =
                                    focusedRisk?.legIndex === idx &&
                                    focusedRisk.kind === 'tunnel' &&
                                    focusedRisk.label === risk.label
                                  return (
                                    <div
                                      key={`tunnel_${rIdx}`}
                                      className={`rounded border flex items-center gap-1 bg-amber-950/60 border-amber-500/45 text-amber-200 overflow-hidden ${
                                        isFocused ? 'ring-1 ring-white/80' : ''
                                      }`}
                                    >
                                      <button
                                        type="button"
                                        data-sidebar-risk="tunnel"
                                        onClick={() => flyToRiskSegment(idx, risk)}
                                        title="点击跳转到地图位置并在海拔剖面图上标记"
                                        className="flex-1 min-w-0 px-1.5 py-0.5 text-[10px] flex items-center gap-1 text-left hover:bg-amber-900/50 transition"
                                      >
                                        <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-amber-400" />
                                        <span className="truncate">{risk.label}</span>
                                      </button>
                                      <button
                                        type="button"
                                        data-avoid-risk="tunnel"
                                        onClick={(e) => avoidRiskSegment(e, risk)}
                                        title="一键在该隧道设避让点并自动绕行"
                                        className="px-1.5 py-0.5 border-l border-amber-500/30 hover:bg-rose-600/80 text-amber-300 hover:text-white transition text-[10px] shrink-0"
                                      >
                                        绕开
                                      </button>
                                      {!risk.access && <button
                                        type="button"
                                        data-dismiss-risk="tunnel"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          dismissLegRisk(idx, risk)
                                        }}
                                        title="确认已知悉，打勾消除此警示"
                                        aria-label="消除此隧道警示"
                                        className="px-1.5 py-0.5 border-l border-amber-500/30 hover:bg-emerald-600/80 text-amber-300 hover:text-white transition flex items-center gap-0.5 text-[10px] shrink-0"
                                      >
                                        <span className="w-3 h-3 rounded-sm border border-current/70 flex items-center justify-center">
                                          <Check className="w-2 h-2" />
                                        </span>
                                      </button>}
                                      {risk.sourceUrl && <a href={risk.sourceUrl} target="_blank" rel="noreferrer" className="shrink-0 px-1.5 text-[10px] underline">通告</a>}
                                    </div>
                                  )
                                })}
                              </div>
                            )}
                            {isBridgeOpen && bridgeRisks.length > 0 && (
                              <div className="max-h-36 overflow-y-auto pr-0.5 space-y-1 pt-0.5">
                                {bridgeRisks.map((risk, rIdx) => {
                                  const isFocused =
                                    focusedRisk?.legIndex === idx &&
                                    focusedRisk.kind === 'bridge' &&
                                    focusedRisk.label === risk.label
                                  return (
                                    <div
                                      key={`bridge_${rIdx}`}
                                      className={`rounded border flex items-center gap-1 bg-amber-950/60 border-amber-500/45 text-amber-200 overflow-hidden ${
                                        isFocused ? 'ring-1 ring-white/80' : ''
                                      }`}
                                    >
                                      <button
                                        type="button"
                                        data-sidebar-risk="bridge"
                                        onClick={() => flyToRiskSegment(idx, risk)}
                                        title="点击跳转到地图位置并在海拔剖面图上标记"
                                        className="flex-1 min-w-0 px-1.5 py-0.5 text-[10px] flex items-center gap-1 text-left hover:bg-amber-900/50 transition"
                                      >
                                        <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-amber-400" />
                                        <span className="truncate">{risk.label}</span>
                                      </button>
                                      <button
                                        type="button"
                                        data-avoid-risk="bridge"
                                        onClick={(e) => avoidRiskSegment(e, risk)}
                                        title="一键在该桥梁设避让点并自动绕行"
                                        className="px-1.5 py-0.5 border-l border-amber-500/30 hover:bg-rose-600/80 text-amber-300 hover:text-white transition text-[10px] shrink-0"
                                      >
                                        绕开
                                      </button>
                                      {!risk.access && <button
                                        type="button"
                                        data-dismiss-risk="bridge"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          dismissLegRisk(idx, risk)
                                        }}
                                        title="确认已知悉，打勾消除此警示"
                                        aria-label="消除此桥梁警示"
                                        className="px-1.5 py-0.5 border-l border-amber-500/30 hover:bg-emerald-600/80 text-amber-300 hover:text-white transition flex items-center gap-0.5 text-[10px] shrink-0"
                                      >
                                        <span className="w-3 h-3 rounded-sm border border-current/70 flex items-center justify-center">
                                          <Check className="w-2 h-2" />
                                        </span>
                                      </button>}
                                      {risk.sourceUrl && <a href={risk.sourceUrl} target="_blank" rel="noreferrer" className="shrink-0 px-1.5 text-[10px] underline">通告</a>}
                                    </div>
                                  )
                                })}
                              </div>
                            )}
                            {isSteepOpen && steepRisks.length > 0 && (
                              <div className="max-h-36 overflow-y-auto pr-0.5 space-y-1 pt-0.5">
                                {steepRisks.map((risk, rIdx) => {
                                  const isFocused =
                                    focusedRisk?.legIndex === idx &&
                                    focusedRisk.kind === 'steep' &&
                                    focusedRisk.label === risk.label
                                  return (
                                    <div
                                      key={`steep_${rIdx}`}
                                      className={`rounded border flex items-center gap-1 bg-fuchsia-950/60 border-fuchsia-500/45 text-fuchsia-200 overflow-hidden ${
                                        isFocused ? 'ring-1 ring-white/80' : ''
                                      }`}
                                    >
                                      <button
                                        type="button"
                                        data-sidebar-risk="steep"
                                        onClick={() => flyToRiskSegment(idx, risk)}
                                        title="点击跳转到地图位置并在海拔剖面图上标记"
                                        className="flex-1 min-w-0 px-1.5 py-0.5 text-[10px] flex items-center gap-1 text-left hover:bg-fuchsia-900/50 transition"
                                      >
                                        <Mountain className="w-2.5 h-2.5 shrink-0 text-fuchsia-400" />
                                        <span className="truncate">{risk.label}</span>
                                      </button>
                                      <button
                                        type="button"
                                        data-dismiss-risk="steep"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          dismissLegRisk(idx, risk)
                                        }}
                                        title="确认已知悉，打勾消除此警示"
                                        aria-label="消除此陡坡警示"
                                        className="px-1.5 py-0.5 border-l border-fuchsia-500/30 hover:bg-emerald-600/80 text-fuchsia-300 hover:text-white transition flex items-center gap-0.5 text-[10px] shrink-0"
                                      >
                                        <span className="w-3 h-3 rounded-sm border border-current/70 flex items-center justify-center">
                                          <Check className="w-2 h-2" />
                                        </span>
                                      </button>
                                    </div>
                                  )
                                })}
                              </div>
                            )}
                          </div>
                        )
                      })()}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Nogo Blacklist Points */}
        {nogoPoints.length > 0 && (
          <div className="pt-2 border-t border-neutral-700/80">
            <div className="font-semibold text-neutral-300 mb-1.5 flex items-center justify-between">
              <span className="flex items-center gap-1">
                <Ban className="w-3.5 h-3.5 text-rose-400" /> 禁行绕开点 ({nogoPoints.length})
              </span>
              <button
                type="button"
                data-testid="clear-nogos-btn"
                onClick={() => void clearNogoPoints()}
                className="text-[10px] text-rose-400 hover:text-rose-300"
              >
                清空全部
              </button>
            </div>
            <div className="space-y-1">
              {nogoPoints.map((np) => (
                <div
                  key={np.id}
                  onClick={() => flyToWaypoint(np)}
                  title="点击定位至禁行绕开区"
                  className="flex items-center justify-between bg-rose-950/30 hover:bg-rose-950/50 border border-rose-800/40 rounded px-2 py-1 text-[11px] cursor-pointer transition"
                >
                  <div className="truncate text-rose-200">
                    {np.label || '禁行绕开'} · {np.lat.toFixed(4)}, {np.lon.toFixed(4)}
                  </div>
                  <button
                    type="button"
                    data-remove-nogo={np.id}
                    onClick={(e) => {
                      e.stopPropagation()
                      void removeNogoPoint(np.id)
                    }}
                    title="移除禁行点"
                    className="text-neutral-400 hover:text-rose-400 p-0.5 shrink-0"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Cue Points */}
        <div className="pt-2 border-t border-neutral-700/80">
          <div className="font-semibold text-neutral-300 mb-1.5 flex items-center justify-between">
            <span className="flex items-center gap-1">
              <Flag className="w-3.5 h-3.5 text-amber-400" /> 码表路点提示 ({cuePoints.length})
            </span>
          </div>
          <div className="flex gap-1 mb-2">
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
              className="flex-1 min-w-0 bg-neutral-900 border border-neutral-700 rounded px-2 py-1 text-[11px]"
            />
            <select
              value={cueType}
              onChange={(e) => {
                setCueType(e.target.value as CuePoint['type'])
                setManualCueType(true)
              }}
              className="bg-neutral-900 border border-neutral-700 rounded px-1 py-1 text-[11px]"
            >
              {(Object.keys(CUE_TYPE_META) as CuePoint['type'][]).map((t) => (
                <option key={t} value={t}>
                  {CUE_TYPE_META[t].label}
                </option>
              ))}
            </select>
            <button
              onClick={handleAddCueAtLastWaypoint}
              className="px-2 py-1 rounded bg-amber-600 hover:bg-amber-500 text-neutral-950 font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>
          {cuePoints.map((cp) => {
            const meta = CUE_TYPE_META[cp.type] ?? CUE_TYPE_META.generic
            if (editingCueId === cp.id) {
              return (
                <div
                  key={cp.id}
                  className="flex items-center gap-1 bg-neutral-900 border border-sky-500/60 rounded px-1.5 py-1 mb-1 text-[11px]"
                >
                  <input
                    value={editCueName}
                    onChange={(e) => setEditCueName(e.target.value)}
                    className="flex-1 min-w-0 bg-neutral-950 border border-neutral-700 rounded px-1.5 py-0.5 text-[11px]"
                  />
                  <select
                    value={editCueType}
                    onChange={(e) => setEditCueType(e.target.value as CuePoint['type'])}
                    className="bg-neutral-950 border border-neutral-700 rounded px-1 py-0.5 text-[10px]"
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
                    className="p-0.5 text-emerald-400 hover:text-emerald-300"
                    title="保存"
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => setEditingCueId(null)}
                    className="p-0.5 text-neutral-400 hover:text-white"
                    title="取消"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )
            }
            return (
              <div
                key={cp.id}
                onClick={() => flyToCuePoint(cp)}
                title="点击定位到地图位置"
                className="flex items-center justify-between bg-neutral-900/65 hover:bg-neutral-800/80 border border-transparent hover:border-neutral-700 rounded px-2 py-1 mb-1 text-[11px] cursor-pointer transition"
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    className="px-1.5 py-0.2 rounded text-[9px] font-semibold text-white shrink-0"
                    style={{ backgroundColor: meta.color }}
                  >
                    {meta.label}
                  </span>
                  {cp.name.trim() && cp.name.trim() !== meta.label && (
                    <span className="truncate text-neutral-200">{cp.name}</span>
                  )}
                  <span className="text-neutral-400 tabular-nums shrink-0">
                    ({(cp.distanceM / 1000).toFixed(1)} km)
                  </span>
                </div>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      setEditingCueId(cp.id)
                      setEditCueName(cp.name)
                      setEditCueType(cp.type)
                    }}
                    title="编辑提示"
                    className="text-neutral-400 hover:text-sky-400 p-0.5"
                  >
                    <Edit3 className="w-3 h-3" />
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      removeCuePoint(cp.id)
                    }}
                    title="删除提示"
                    className="text-neutral-400 hover:text-rose-400 p-0.5"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Export Footer */}
      <div className="p-3 border-t border-neutral-700/80 space-y-2 bg-neutral-900/55">
        {hasEmergencyRoute && <div data-testid="online-route-notice"
          className="space-y-1 rounded border border-amber-600/40 bg-amber-950/35 px-2 py-1.5 text-[11px] text-amber-200">
          <p>应急算路会向公共服务发送途经点。导出 FIT 或 GPX 前需人工核验跨水桥隧和禁非路段的骑行通行条件。</p>
          <div className="flex flex-wrap gap-x-2 gap-y-1 text-neutral-300">
            <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer" className="underline">© OpenStreetMap 贡献者</a>
            <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noopener noreferrer" className="underline">修正地图</a>
            <a href="https://routing.openstreetmap.de/about.html#usage-policy" target="_blank" rel="noopener noreferrer" className="underline">公共服务说明</a>
          </div>
        </div>}
        {exportRiskNote && <p id={exportRiskNote} data-testid="navigation-export-access-hold"
          className="text-[11px] text-orange-200">{hasAccessHold ? '请处理桥隧通行风险后再导出 FIT 或 GPX。可用 GeoJSON 保存草稿。'
            : '导出 FIT 或 GPX 时会列出待核桥隧，确认实际可骑后才继续本次导出。'}</p>}
        <div className="grid grid-cols-3 gap-1.5">
          <button
            onClick={() => void handleExport('fit')}
            disabled={hasAccessHold}
            aria-describedby={exportRiskNote}
            className="flex items-center justify-center gap-1 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" /> FIT 路书
          </button>
          <button
            onClick={() => void handleExport('gpx')}
            disabled={hasAccessHold}
            aria-describedby={exportRiskNote}
            className="flex items-center justify-center gap-1 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 text-neutral-200 font-medium disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" /> GPX
          </button>
          <button
            onClick={() => void handleExport('geojson')}
            className="flex items-center justify-center gap-1 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 text-neutral-200 font-medium"
          >
            <Download className="w-3.5 h-3.5" /> GeoJSON
          </button>
        </div>
        <button
          onClick={() => void handleConvertToFootprintDraft()}
          disabled={!hasCompleted}
          className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded bg-purple-600/20 hover:bg-purple-600/30 border border-purple-500/50 text-purple-300 font-medium disabled:opacity-40"
        >
          <Sparkles className="w-3.5 h-3.5" /> 转为历史足迹“待核草线”
        </button>
      </div>
    </div>
  )
}
