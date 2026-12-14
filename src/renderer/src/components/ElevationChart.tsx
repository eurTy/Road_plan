/**
 * @file src/renderer/src/components/ElevationChart.tsx
 * @description 基于 Chart.js 的连续海拔与坡度剖面图组件。
 * 悬停读取数据，按下或拖动时联动地图，点击陡坡风险区间可跳转聚焦。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Filler,
  Tooltip,
  type Chart,
  type Plugin,
  type ScriptableLineSegmentContext,
  type Scale
} from 'chart.js'
import { Line } from 'react-chartjs-2'
import { Check, ChevronDown, ChevronUp, X } from 'lucide-react'
import { detectSteepGradeRisks, resolveRiskDistanceSpan, unknownGradeEdges } from '@shared/geo'
import { measureCompletedRoutes, measuredRiskSpan } from '@shared/route-measurements'
import type { ElevationSample, FocusedRiskHighlight, RouteLeg, RouteRiskSegment } from '@shared/types'
import { selectMeasuredLegs, selectTerrainLegs, useAppStore } from '../store/useAppStore'
import { elevationDomain, sampleRouteElevation, steepRiskDetails, type ProfilePoint } from './elevation-profile'
import { draggedPastThreshold } from './route-hit'

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Filler, Tooltip)

function chartPalette() {
  const style = getComputedStyle(document.documentElement)
  const token = (name: string) => style.getPropertyValue(name).trim()
  return {
    profileColor: token('--profile'), focusColor: token('--color-ink'), gradeColor: token('--warn'),
    text: token('--color-muted'), surface: token('--color-workspace'), grid: token('--key-edge')
  }
}

export function ElevationHeading() {
  const legs = useAppStore(s => s.legs)
  const distanceM = measureCompletedRoutes(legs).distanceM
  return <span className="shrink-0 text-[13px] font-semibold tabular-nums">
    海拔与坡度{distanceM > 0 && ` (${(distanceM / 1000).toFixed(1)} km)`}
  </span>
}

export interface SteepBandItem {
  legIndex: number
  risk: RouteRiskSegment
  startDistM: number
  endDistM: number
  midLon: number
  midLat: number
  isClimb: boolean
  gradeText: string
}

export function collectSteepBands(legs: RouteLeg[]): SteepBandItem[] {
  const items: SteepBandItem[] = []
  const measurements = measureCompletedRoutes(legs)
  legs.forEach((leg, legIndex) => {
    if (!measurements.legs[legIndex].hasPath) return
    const legRisks =
      leg.risks !== undefined ? leg.risks : detectSteepGradeRisks(leg.coordinates, unknownGradeEdges(leg.parts))
    for (const r of legRisks) {
      if (r.kind !== 'steep') continue
      const span = measuredRiskSpan({ ...resolveRiskDistanceSpan(legs, legIndex, r), legIndex }, measurements)
      if (!span) continue
      const isClimb = r.elevationChangeM == null ? !r.label.includes('下坡') : r.elevationChangeM >= 0
      const pct = r.averageGradePct == null ? '' : `${r.averageGradePct.toFixed(1)}%`
      items.push({
        legIndex,
        risk: r,
        startDistM: span.startDistM,
        endDistM: span.endDistM,
        midLon: span.midLon,
        midLat: span.midLat,
        isClimb,
        gradeText: pct ? `${isClimb ? '▲' : '▼'}${pct}` : isClimb ? '陡上坡' : '陡下坡'
      })
    }
  })
  return items
}

function interpolateEleAtDist(samples: ElevationSample[], distM: number): number {
  if (samples.length === 0) return 0
  if (distM <= samples[0].distanceM) return samples[0].ele
  const last = samples[samples.length - 1]
  if (distM >= last.distanceM) return last.ele
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]
    const b = samples[i]
    if (distM <= b.distanceM) {
      const span = b.distanceM - a.distanceM
      if (span <= 0) return b.ele
      const t = (distM - a.distanceM) / span
      return a.ele + (b.ele - a.ele) * t
    }
  }
  return last.ele
}

interface OverlayPluginData {
  steepBands: SteepBandItem[]
  focusedRisk: FocusedRiskHighlight | null
  profiles: ElevationSample[][]
  palette: ReturnType<typeof chartPalette>
}

export const ElevationHeaderBadges: React.FC = () => {
  const legs = useAppStore(selectMeasuredLegs)
  const focus = useAppStore((s) => s.focusedRisk)
  const focusedRisk = focus ? measuredRiskSpan(focus, measureCompletedRoutes(legs)) : undefined
  const focusRiskSegment = useAppStore((s) => s.focusRiskSegment)
  const clearFocusedRisk = useAppStore((s) => s.clearFocusedRisk)
  const dismissLegRisk = useAppStore((s) => s.dismissLegRisk)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const steepBands = useMemo(() => collectSteepBands(legs), [legs])

  useEffect(() => {
    if (!popoverOpen) return
    const onDocMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [popoverOpen])

  useEffect(() => {
    if (steepBands.length === 0) setPopoverOpen(false)
  }, [steepBands.length])

  if (steepBands.length === 0 && !focusedRisk) return null

  return (
    <div ref={containerRef} className="relative flex items-center gap-1.5 min-w-0">
      {steepBands.length > 0 && (
        <>
          <button
            type="button"
            data-testid="elevation-steep-toggle"
            onClick={() => setPopoverOpen((v) => !v)}
            title="点击展开或收起全部陡坡明细列表"
            aria-expanded={popoverOpen}
            className="flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-panel px-2 text-[11px] tabular-nums text-ink/80 hover:bg-hover aria-expanded:bg-hover aria-expanded:text-ink"
          >
            <span className="ui-dot is-warning" aria-hidden="true" />
            <span>陡坡 {steepBands.length} 处</span>
            {popoverOpen ? (
              <ChevronDown className="w-3 h-3 shrink-0" />
            ) : (
              <ChevronUp className="w-3 h-3 shrink-0" />
            )}
          </button>

          {popoverOpen && (
            <div
              data-testid="elevation-steep-popover"
              className="ui-glass absolute bottom-full left-0 z-40 mb-2 flex max-h-60 w-80 flex-col overflow-hidden max-md:w-64"
            >
              <div className="flex items-center justify-between border-b border-line py-1 pl-3 pr-1 text-xs font-medium">
                <span>陡坡明细 <span className="ml-1 text-muted">{steepBands.length} 处</span></span>
                <button
                  type="button"
                  onClick={() => setPopoverOpen(false)}
                  className="ui-icon-btn"
                  aria-label="关闭陡坡明细"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="overflow-y-auto p-1">
                {steepBands.map((band, idx) => {
                  const details = steepRiskDetails(band.risk)
                  const isActive =
                    focusedRisk?.kind === 'steep' &&
                    focusedRisk.legIndex === band.legIndex &&
                    Math.abs(focusedRisk.startDistM - band.startDistM) < 5
                  return (
                    <div
                      key={`elev_steep_${band.legIndex}_${idx}`}
                      className={`flex items-center rounded-md pr-0.5 ${
                        isActive ? 'bg-hover' : 'hover:bg-hover'
                      }`}
                    >
                      <button
                        type="button"
                        data-testid="elevation-steep-badge"
                        onClick={() => {
                          focusRiskSegment(band.legIndex, band.risk)
                          setPopoverOpen(false)
                        }}
                        title={[`定位到${band.risk.label}`, details].filter(Boolean).join(' · ')}
                        className="flex min-h-8 min-w-0 flex-1 items-center justify-between gap-2 px-2 py-1.5 text-left text-xs"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="ui-dot is-warning" aria-hidden="true" />
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {band.risk.label}
                            {details && <span className="mt-0.5 block text-[11px] tabular-nums text-muted">{details}</span>}
                          </span>
                        </span>
                        <span className="shrink-0 text-[11px] tabular-nums text-muted">
                          {(band.startDistM / 1000).toFixed(1)} km
                        </span>
                      </button>
                      <button
                        type="button"
                        data-dismiss-risk="steep"
                        onClick={(e) => {
                          e.stopPropagation()
                          dismissLegRisk(band.legIndex, band.risk)
                        }}
                        title="确认已知悉，打勾消除此警示"
                        aria-label="消除此陡坡警示"
                        className="ui-icon-btn hover:bg-hover"
                      >
                        <Check size={14} />
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </>
      )}
      {focusedRisk && (
        <span
          data-testid="elevation-focused-pill"
          className="flex h-6 min-w-0 max-w-sm items-center gap-1.5 rounded-full bg-panel pl-2 text-[11px] tabular-nums text-ink/80"
        >
          <span className={`ui-dot ${focusedRisk.kind === 'contraflow' ? 'is-danger' : 'is-warning'}`} aria-hidden="true" />
          <span className="truncate" title={[focusedRisk.label, focusedRisk.kind === 'steep' && steepRiskDetails(focusedRisk)].filter(Boolean).join(' · ')}>
            {focusedRisk.label} · {(focusedRisk.startDistM / 1000).toFixed(1)}–
            {(focusedRisk.endDistM / 1000).toFixed(1)} km
          </span>
          <button
            type="button"
            onClick={() => clearFocusedRisk()}
            title="清除剖面与地图标记"
            className="ui-icon-btn size-6 rounded-full"
          >
            <X size={13} />
          </button>
        </span>
      )}
    </div>
  )
}

type ChartPointer = React.PointerEvent<HTMLCanvasElement>

export function elevationPointerControls(
  sampleAt: (event: ChartPointer) => ProfilePoint | null | undefined,
  locate: (coord: [number, number] | null) => void,
  focusAt: (distanceM: number) => void
) {
  let press: { id: number; x: number; y: number; dragged: boolean } | undefined
  let cursor: ProfilePoint | undefined
  const reset = () => {
    press = undefined
    if (cursor) locate(null)
    cursor = undefined
  }
  const cancel = (event: ChartPointer) => {
    if (event.isPrimary && (!press || event.pointerId === press.id)) reset()
  }
  const track = (event: ChartPointer) => {
    const point = sampleAt(event)
    if (!point) return reset()
    if (point !== cursor) locate([point.lon, point.lat])
    cursor = point
  }
  return {
    reset,
    handlers: {
      onPointerDown(event: ChartPointer) {
        if (!event.isPrimary || event.button !== 0 || press) return
        press = { id: event.pointerId, x: event.clientX, y: event.clientY, dragged: false }
        track(event)
      },
      onPointerMove(event: ChartPointer) {
        if (!press || event.pointerId !== press.id) return
        if (!(event.buttons & 1)) return reset()
        press.dragged ||= draggedPastThreshold(event.clientX - press.x, event.clientY - press.y)
        track(event)
      },
      onPointerUp(event: ChartPointer) {
        if (!press || event.pointerId !== press.id) return
        const click = !press.dragged && !draggedPastThreshold(event.clientX - press.x, event.clientY - press.y)
        press = undefined
        if (click && cursor && !cursor.estimated) focusAt(cursor.distanceM)
      },
      onPointerLeave: cancel,
      onPointerCancel: cancel,
      onLostPointerCapture: cancel
    }
  }
}

export const ElevationChart: React.FC = () => {
  const roads = useAppStore(selectMeasuredLegs)
  const terrain = useAppStore(selectTerrainLegs)
  const legs = terrain ?? roads
  const theme = useAppStore((s) => s.theme)
  const palette = useMemo(chartPalette, [theme])
  const { profileColor, focusColor, gradeColor } = palette
  const focus = useAppStore((s) => s.focusedRisk)
  const measurements = measureCompletedRoutes(legs)
  const focusedRisk = focus && measuredRiskSpan(focus, measurements) || null
  const setHoverCoord = useAppStore((s) => s.setHoverCoord)
  const focusRiskSegment = useAppStore((s) => s.focusRiskSegment)

  const steepBands = useMemo(() => collectSteepBands(roads), [roads])

  const [plotWidth, setPlotWidth] = useState(600)
  const domain = useMemo(() => elevationDomain(measurements.profiles), [measurements])
  const last = measurements.ranges.at(-1)
  const roadEndM = last ? last.startM + (last.originalEndM - last.originalStartM) : 0
  const distanceM = Math.max(measurements.distanceM, domain?.endM ?? 0, roadEndM)
  const sampled = useMemo(() => {
    const boundaries = measurements.ranges.flatMap(r => [r.startM, r.startM + (r.originalEndM - r.originalStartM)])
    for (const band of steepBands) boundaries.push(band.startDistM, band.endDistM)
    return sampleRouteElevation(legs, plotWidth, distanceM, boundaries, terrain && roads)
  }, [legs, measurements, plotWidth, distanceM, steepBands, terrain, roads])

  const controls = useMemo(() => elevationPointerControls(event => {
    const chart = ChartJS.getChart(event.currentTarget)
    const hit = chart?.getElementsAtEventForMode(event.nativeEvent, 'nearest', { axis: 'x', intersect: false }, false)[0]
    return hit && sampled[hit.index]
  }, setHoverCoord, distance => {
    const hit = steepBands.find(b => distance >= b.startDistM - 150 && distance <= b.endDistM + 150)
    if (hit) focusRiskSegment(hit.legIndex, hit.risk)
  }), [sampled, setHoverCoord, steepBands, focusRiskSegment])

  useEffect(() => {
    window.addEventListener('blur', controls.reset)
    return () => {
      window.removeEventListener('blur', controls.reset)
      controls.reset()
    }
  }, [controls])

  const overlayRef = useRef<OverlayPluginData>({
    steepBands,
    focusedRisk,
    profiles: measurements.profiles,
    palette
  })
  overlayRef.current = { steepBands, focusedRisk, profiles: measurements.profiles, palette }

  const overlayPlugin = useMemo<Plugin<'line'>>(
    () => ({
      id: 'roadplanSteepAndFocusOverlay',
      afterLayout(chart) {
        setPlotWidth(Math.max(1, Math.floor(chart.chartArea.width)))
      },
      beforeDatasetsDraw(chart: Chart<'line'>) {
        const { steepBands: bands, focusedRisk: focused } = overlayRef.current
        const { ctx, chartArea, scales } = chart
        const xScale = scales.x
        if (!chartArea || !xScale) return

        ctx.save()
        for (const band of bands) {
          const px1 = xScale.getPixelForValue(band.startDistM / 1000)
          const px2 = xScale.getPixelForValue(band.endDistM / 1000)
          const left = Math.max(chartArea.left, Math.min(px1, px2))
          const right = Math.min(chartArea.right, Math.max(px1, px2))
          const width = Math.max(6, right - left)
          const drawLeft = Math.min(chartArea.right - width, left)
          ctx.fillStyle = 'rgba(226, 173, 93, 0.12)'
          ctx.fillRect(drawLeft, chartArea.top, width, chartArea.bottom - chartArea.top)
        }

        if (focused) {
          const fx1 = xScale.getPixelForValue(focused.startDistM / 1000)
          const fx2 = xScale.getPixelForValue(focused.endDistM / 1000)
          const rawLeft = Math.min(fx1, fx2)
          const rawRight = Math.max(fx1, fx2)
          const minWidth = 10
          const center = (rawLeft + rawRight) / 2
          const fLeft = Math.max(chartArea.left, Math.min(rawLeft, center - minWidth / 2))
          const fRight = Math.min(chartArea.right, Math.max(rawRight, center + minWidth / 2))
          const fWidth = Math.max(8, fRight - fLeft)
          ctx.fillStyle = overlayRef.current.palette.grid
          ctx.fillRect(fLeft, chartArea.top, fWidth, chartArea.bottom - chartArea.top)
        }
        ctx.restore()
      },
      afterDatasetsDraw(chart: Chart<'line'>) {
        const {
          steepBands: bands,
          focusedRisk: focused,
          profiles, palette: { focusColor, surface, grid }
        } = overlayRef.current
        const { ctx, chartArea, scales } = chart
        const xScale = scales.x
        const yScale = scales.y
        if (!chartArea || !xScale || !yScale) return

        ctx.save()
        // Only draw inline top % pills when steep segments are sparse (<= 5); dense mountain routes stay clean via curve color + expandable popover
        if (bands.length <= 5) {
          let lastTagRight = -Infinity
          ctx.font = '500 10px system-ui, sans-serif'
          for (const band of bands) {
            const px1 = xScale.getPixelForValue(band.startDistM / 1000)
            const px2 = xScale.getPixelForValue(band.endDistM / 1000)
            const midX = Math.max(chartArea.left + 20, Math.min(chartArea.right - 20, (px1 + px2) / 2))
            const textW = ctx.measureText(band.gradeText).width + 8
            const pillLeft = midX - textW / 2
            if (pillLeft <= lastTagRight + 16) continue
            lastTagRight = pillLeft + textW

            ctx.fillStyle = surface
            ctx.beginPath()
            ctx.roundRect(pillLeft, chartArea.top + 2, textW, 16, 4)
            ctx.fill()

            ctx.fillStyle = focusColor
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.fillText(band.gradeText, midX, chartArea.top + 10)
          }
        }

        if (focused) {
          const midDistM = (focused.startDistM + focused.endDistM) / 2
          const pts = profiles.find((p) => p[0].distanceM <= midDistM && p[p.length - 1].distanceM >= midDistM)
          if (!pts) { ctx.restore(); return }
          const fx1 = xScale.getPixelForValue(focused.startDistM / 1000)
          const fx2 = xScale.getPixelForValue(focused.endDistM / 1000)
          const midX = Math.max(
            chartArea.left + 4,
            Math.min(chartArea.right - 4, (fx1 + fx2) / 2)
          )
          const midEle = interpolateEleAtDist(pts, midDistM)
          const midY = Math.max(
            chartArea.top + 6,
            Math.min(chartArea.bottom - 6, yScale.getPixelForValue(midEle))
          )

          // Vertical dashed focus line
          ctx.strokeStyle = focusColor
          ctx.lineWidth = 1.5
          ctx.setLineDash([4, 3])
          ctx.beginPath()
          ctx.moveTo(midX, chartArea.top)
          ctx.lineTo(midX, chartArea.bottom)
          ctx.stroke()
          ctx.setLineDash([])

          // Glowing point directly on the elevation profile curve
          ctx.fillStyle = 'rgba(243, 244, 246, 0.18)'
          ctx.beginPath()
          ctx.arc(midX, midY, 8, 0, Math.PI * 2)
          ctx.fill()

          ctx.fillStyle = surface
          ctx.strokeStyle = focusColor
          ctx.lineWidth = 2
          ctx.beginPath()
          ctx.arc(midX, midY, 4.5, 0, Math.PI * 2)
          ctx.fill()
          ctx.stroke()

          // Floating callout tag
          const tagText = focused.label
          ctx.font = '500 11px system-ui, sans-serif'
          const tagW = Math.min(180, ctx.measureText(tagText).width + 12)
          const tagX = Math.max(
            chartArea.left + 4,
            Math.min(chartArea.right - tagW - 4, midX - tagW / 2)
          )
          const tagY = midY - 24 > chartArea.top + 2 ? midY - 24 : Math.min(chartArea.bottom - 20, midY + 10)

          ctx.fillStyle = surface
          ctx.strokeStyle = grid
          ctx.lineWidth = 1
          ctx.beginPath()
          ctx.roundRect(tagX, tagY, tagW, 17, 4)
          ctx.fill()
          ctx.stroke()

          ctx.fillStyle = focusColor
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
          ctx.fillText(tagText, tagX + tagW / 2, tagY + 8.5, tagW - 6)
        }
        ctx.restore()
      }
    }),
    []
  )

  if (!domain || !sampled.length) {
    return (
      <div data-testid="elevation-empty" className="flex h-full items-center justify-center text-xs text-muted">
        {legs.some((leg) => leg.isPending) ? '等待算路' : legs.length ? '暂无可用海拔' : '添加途经点后显示海拔'}
      </div>
    )
  }

  const maxDistKm = distanceM / 1000
  const estimated = (i: number) => sampled[i]?.estimated || sampled[i]?.terrain
  const estimatedEdge = ({ p0DataIndex, p1DataIndex }: ScriptableLineSegmentContext) =>
    estimated(p0DataIndex) || estimated(p1DataIndex)

  const data = {
    datasets: [
      {
        label: '海拔 (m)',
        data: sampled.map((s, i) => ({
          x: (s?.distanceM ?? sampled[i - 1]?.distanceM ?? 0) / 1000,
          y: s?.ele ?? Number.NaN
        })),
        fill: true,
        borderColor: profileColor,
        backgroundColor: ({ chart }: { chart: Chart }) => {
          const area = chart.chartArea
          if (!area) return 'transparent'
          const gradient = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom)
          gradient.addColorStop(0, profileColor + '99')
          gradient.addColorStop(1, profileColor + '05')
          return gradient
        },
        borderWidth: 2,
        pointRadius: ({ dataIndex }: { dataIndex: number }) =>
          sampled[dataIndex] && !sampled[dataIndex - 1] && !sampled[dataIndex + 1] ? 3 : 0,
        pointHoverRadius: 4,
        pointHoverBackgroundColor: ({ dataIndex }: { dataIndex: number }) =>
          estimated(dataIndex) ? palette.text : profileColor,
        cubicInterpolationMode: 'monotone' as const,
        spanGaps: false,
        segment: {
          backgroundColor: (ctx: ScriptableLineSegmentContext) => estimatedEdge(ctx) ? palette.text + '30' : undefined,
          borderColor: (ctx: ScriptableLineSegmentContext) => {
            if (estimatedEdge(ctx)) return palette.text
            const a = sampled[ctx.p0DataIndex]
            const b = sampled[ctx.p1DataIndex]
            if (!a || !b) return profileColor
            const midDistM = (a.distanceM + b.distanceM) / 2
            if (
              focusedRisk &&
              midDistM >= focusedRisk.startDistM &&
              midDistM <= focusedRisk.endDistM
            ) {
              return focusColor
            }
            if (steepBands.some((sb) => midDistM >= sb.startDistM && midDistM <= sb.endDistM)) {
              return gradeColor
            }
            return profileColor
          }
        }
      }
    ]
  }

  const options = {
    responsive: true,
    maintainAspectRatio: false,
    layout: { padding: { bottom: 3 } },
    animation: false as const,
    interaction: { mode: 'nearest' as const, axis: 'x' as const, intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: palette.surface,
        titleColor: focusColor,
        bodyColor: palette.text,
        borderColor: palette.grid,
        borderWidth: 1,
        displayColors: false,
        padding: 8,
        callbacks: {
          title: (items: { dataIndex: number }[]) => {
            const idx = items[0]?.dataIndex ?? 0
            const s = sampled[idx]
            return s ? `里程 ${(s.distanceM / 1000).toFixed(2)} km` : ''
          },
          label: (ctx: { dataIndex: number }) => {
            const s = sampled[ctx.dataIndex]
            if (!s) return ''
            if (s.terrain) return `地形估算 ${Math.round(s.ele)} m · 道路坡度未知`
            if (s.estimated) return `估算海拔 ${Math.round(s.ele)} m · 坡度未知`
            const steepHit = steepBands.find(
              (b) => s.distanceM >= b.startDistM && s.distanceM <= b.endDistM
            )
            const grade = s.gradePct === null ? '坡度未知' : `坡度 ${s.gradePct.toFixed(1)}%`
            const base = `海拔 ${Math.round(s.ele)} m · ${grade}`
            return steepHit ? [base, steepHit.risk.label, steepRiskDetails(steepHit.risk)].filter(Boolean) : base
          }
        }
      }
    },
    scales: {
      x: {
        type: 'linear' as const,
        min: 0,
        max: maxDistKm > 0 ? maxDistKm : 1,
        ticks: {
          maxTicksLimit: 5,
          maxRotation: 0,
          align: 'inner' as const,
          padding: 6,
          callback: (val: string | number) => `${Number(val).toFixed(1)} km`,
          color: palette.text,
          font: { size: 10 }
        },
        grid: { color: palette.grid, drawTicks: false },
        border: { dash: [3, 4] }
      },
      y: {
        min: domain.min,
        max: domain.max,
        bounds: 'data' as const,
        afterBuildTicks: (scale: Scale) => { scale.ticks = domain.ticks.map(value => ({ value })) },
        ticks: {
          maxTicksLimit: 5,
          callback: (val: string | number) => `${val}m`,
          color: palette.text,
          font: { size: 10 }
        },
        grid: {
          color: palette.grid, drawTicks: false
        }
      }
    }
  }

  return (
    <div data-testid="elevation-chart-container" className="w-full h-full px-3 py-1">
      <Line {...controls.handlers} className="touch-none cursor-crosshair" data={data} options={options} plugins={[overlayPlugin]} />
    </div>
  )
}
