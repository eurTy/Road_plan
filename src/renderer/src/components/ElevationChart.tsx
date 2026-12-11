/**
 * @file src/renderer/src/components/ElevationChart.tsx
 * @description 基于 Chart.js 的连续海拔与坡度剖面图组件。
 * 支持鼠标悬停实时联动地图光标位置、陡坡风险区间（>=8%）背景高亮着色及点击跳转聚焦。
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
  type Plugin
} from 'chart.js'
import { Line } from 'react-chartjs-2'
import { AlertTriangle, Check, ChevronDown, ChevronUp, Mountain, X } from 'lucide-react'
import { detectSteepGradeRisks, resolveRiskDistanceSpan, unknownGradeEdges } from '@shared/geo'
import { measureCompletedRoutes, measuredRiskSpan } from '@shared/route-measurements'
import type { ElevationSample, FocusedRiskHighlight, RouteLeg, RouteRiskSegment } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Filler, Tooltip)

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
      const isClimb = !r.label.includes('下坡')
      const pct = typeof r.maxGradePct === 'number' ? `${r.maxGradePct.toFixed(1)}%` : ''
      items.push({
        legIndex,
        risk: r,
        startDistM: span.startDistM,
        endDistM: span.endDistM,
        midLon: span.midLon,
        midLat: span.midLat,
        isClimb,
        gradeText: pct ? `${isClimb ? '▲' : '▼'}${pct}` : r.label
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
  theme: 'dark' | 'light'
}

export const ElevationHeaderBadges: React.FC = () => {
  const legs = useAppStore((s) => s.legs)
  const focus = useAppStore((s) => s.focusedRisk)
  const focusedRisk = focus ? measuredRiskSpan(focus, measureCompletedRoutes(legs)) : undefined
  const focusRiskSegment = useAppStore((s) => s.focusRiskSegment)
  const clearFocusedRisk = useAppStore((s) => s.clearFocusedRisk)
  const dismissLegRisk = useAppStore((s) => s.dismissLegRisk)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const steepBands = useMemo(() => collectSteepBands(legs), [legs])
  const maxGradePct = useMemo(
    () =>
      steepBands.reduce(
        (m, b) => Math.max(m, typeof b.risk.maxGradePct === 'number' ? b.risk.maxGradePct : 0),
        0
      ),
    [steepBands]
  )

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
            className={`px-2 py-0.5 rounded border text-[10px] font-medium flex items-center gap-1 shrink-0 transition ${
              popoverOpen
                ? 'bg-fuchsia-600 border-fuchsia-300 text-white shadow-sm'
                : 'bg-fuchsia-950/80 border-fuchsia-500/60 text-fuchsia-300 hover:bg-fuchsia-900/70'
            }`}
          >
            <Mountain className="w-3 h-3 shrink-0" />
            <span>
              陡坡 {steepBands.length} 处{maxGradePct > 0 ? ` · 最大 ${maxGradePct.toFixed(1)}%` : ''}
            </span>
            {popoverOpen ? (
              <ChevronDown className="w-3 h-3 shrink-0" />
            ) : (
              <ChevronUp className="w-3 h-3 shrink-0" />
            )}
          </button>

          {popoverOpen && (
            <div
              data-testid="elevation-steep-popover"
              className="absolute left-0 bottom-full mb-1.5 z-40 w-80 max-h-60 flex flex-col rounded-lg bg-[#262729]/95 backdrop-blur border border-fuchsia-500/50 shadow-2xl overflow-hidden"
            >
              <div className="px-2.5 py-1.5 border-b border-neutral-700/80 flex items-center justify-between text-[11px] text-fuchsia-200 font-medium">
                <span>陡坡明细 ({steepBands.length} 处 · 点击定位 / 打勾消除)</span>
                <button
                  type="button"
                  onClick={() => setPopoverOpen(false)}
                  className="text-neutral-400 hover:text-white"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="overflow-y-auto p-1.5 space-y-1">
                {steepBands.map((band, idx) => {
                  const isActive =
                    focusedRisk?.kind === 'steep' &&
                    focusedRisk.legIndex === band.legIndex &&
                    Math.abs(focusedRisk.startDistM - band.startDistM) < 5
                  return (
                    <div
                      key={`elev_steep_${band.legIndex}_${idx}`}
                      className={`rounded border flex items-center overflow-hidden transition ${
                        isActive
                          ? 'bg-fuchsia-600 border-fuchsia-300 text-white'
                          : 'bg-neutral-800/80 border-neutral-700/80 text-fuchsia-200 hover:border-fuchsia-500/60'
                      }`}
                    >
                      <button
                        type="button"
                        data-testid="elevation-steep-badge"
                        onClick={() => {
                          focusRiskSegment(band.legIndex, band.risk)
                          setPopoverOpen(false)
                        }}
                        className="flex-1 min-w-0 text-left px-2 py-1 text-[11px] flex items-center justify-between gap-2 hover:bg-fuchsia-950/60 transition"
                      >
                        <span className="flex items-center gap-1 truncate">
                          <Mountain className="w-3 h-3 shrink-0 text-fuchsia-400" />
                          <span className="truncate">{band.risk.label}</span>
                        </span>
                        <span className="tabular-nums text-[10px] text-neutral-400 shrink-0">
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
                        className="px-2 py-1.5 border-l border-neutral-700/80 hover:bg-emerald-600/80 text-neutral-300 hover:text-white transition flex items-center shrink-0"
                      >
                        <span className="w-3.5 h-3.5 rounded-sm border border-current/70 flex items-center justify-center">
                          <Check className="w-2.5 h-2.5" />
                        </span>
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
          className="px-1.5 py-0.5 rounded bg-rose-600/25 border border-rose-400/70 text-rose-200 text-[10px] font-medium flex items-center gap-1 shrink-0 max-w-xs truncate"
        >
          <AlertTriangle className="w-2.5 h-2.5 text-rose-400 shrink-0" />
          <span className="truncate">
            已标记: {focusedRisk.label} ({(focusedRisk.startDistM / 1000).toFixed(1)}~
            {(focusedRisk.endDistM / 1000).toFixed(1)}km)
          </span>
          <button
            type="button"
            onClick={() => clearFocusedRisk()}
            title="清除剖面与地图标记"
            className="text-rose-300 hover:text-white ml-0.5 shrink-0"
          >
            <X className="w-2.5 h-2.5" />
          </button>
        </span>
      )}
    </div>
  )
}

export const ElevationChart: React.FC = () => {
  const legs = useAppStore((s) => s.legs)
  const theme = useAppStore((s) => s.theme)
  const focus = useAppStore((s) => s.focusedRisk)
  const measurements = measureCompletedRoutes(legs)
  const focusedRisk = focus && measuredRiskSpan(focus, measurements) || null
  const setHoverCoord = useAppStore((s) => s.setHoverCoord)
  const focusRiskSegment = useAppStore((s) => s.focusRiskSegment)

  const steepBands = useMemo(() => collectSteepBands(legs), [legs])

  // Downsample elevation after measuring the full road. Preserve both ends and
  // an explicit break between disjoint or missing-elevation stretches.
  const sampled = useMemo(() => {
    const count = measurements.profiles.reduce((sum, profile) => sum + profile.length, 0)
    const stride = Math.max(1, Math.ceil(count / 180))
    return measurements.profiles.flatMap((profile, i): (ElevationSample | null)[] => [
      ...(i ? [null] : []), ...profile.filter((_, j) => j % stride === 0 || j === profile.length - 1)
    ])
  }, [measurements])

  const overlayRef = useRef<OverlayPluginData>({
    steepBands,
    focusedRisk,
    profiles: measurements.profiles,
    theme
  })
  overlayRef.current = { steepBands, focusedRisk, profiles: measurements.profiles, theme }

  const overlayPlugin = useMemo<Plugin<'line'>>(
    () => ({
      id: 'roadplanSteepAndFocusOverlay',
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
          ctx.fillStyle = 'rgba(217, 70, 239, 0.16)'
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
          ctx.fillStyle = 'rgba(244, 63, 94, 0.24)'
          ctx.fillRect(fLeft, chartArea.top, fWidth, chartArea.bottom - chartArea.top)
        }
        ctx.restore()
      },
      afterDatasetsDraw(chart: Chart<'line'>) {
        const {
          steepBands: bands,
          focusedRisk: focused,
          profiles
        } = overlayRef.current
        const { ctx, chartArea, scales } = chart
        const xScale = scales.x
        const yScale = scales.y
        if (!chartArea || !xScale || !yScale) return

        ctx.save()
        // Only draw inline top % pills when steep segments are sparse (<= 5); dense mountain routes stay clean via curve color + expandable popover
        if (bands.length <= 5) {
          let lastTagRight = -Infinity
          ctx.font = 'bold 9px system-ui, sans-serif'
          for (const band of bands) {
            const px1 = xScale.getPixelForValue(band.startDistM / 1000)
            const px2 = xScale.getPixelForValue(band.endDistM / 1000)
            const midX = Math.max(chartArea.left + 20, Math.min(chartArea.right - 20, (px1 + px2) / 2))
            const textW = ctx.measureText(band.gradeText).width + 8
            const pillLeft = midX - textW / 2
            if (pillLeft <= lastTagRight + 16) continue
            lastTagRight = pillLeft + textW

            ctx.fillStyle = 'rgba(88, 28, 135, 0.88)'
            ctx.strokeStyle = 'rgba(232, 121, 249, 0.85)'
            ctx.lineWidth = 1
            ctx.beginPath()
            ctx.roundRect(pillLeft, chartArea.top + 3, textW, 14, 4)
            ctx.fill()
            ctx.stroke()

            ctx.fillStyle = '#fae8ff'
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
          ctx.strokeStyle = '#fb7185'
          ctx.lineWidth = 1.5
          ctx.setLineDash([4, 3])
          ctx.beginPath()
          ctx.moveTo(midX, chartArea.top)
          ctx.lineTo(midX, chartArea.bottom)
          ctx.stroke()
          ctx.setLineDash([])

          // Glowing point directly on the elevation profile curve
          ctx.fillStyle = 'rgba(244, 63, 94, 0.35)'
          ctx.beginPath()
          ctx.arc(midX, midY, 8, 0, Math.PI * 2)
          ctx.fill()

          ctx.fillStyle = '#f43f5e'
          ctx.strokeStyle = '#ffffff'
          ctx.lineWidth = 2
          ctx.beginPath()
          ctx.arc(midX, midY, 4.5, 0, Math.PI * 2)
          ctx.fill()
          ctx.stroke()

          // Floating callout tag
          const tagText = `★ ${focused.label}`
          ctx.font = 'bold 10px system-ui, sans-serif'
          const tagW = Math.min(180, ctx.measureText(tagText).width + 12)
          const tagX = Math.max(
            chartArea.left + 4,
            Math.min(chartArea.right - tagW - 4, midX - tagW / 2)
          )
          const tagY = midY - 24 > chartArea.top + 2 ? midY - 24 : Math.min(chartArea.bottom - 20, midY + 10)

          ctx.fillStyle = 'rgba(136, 19, 55, 0.94)'
          ctx.strokeStyle = '#fda4af'
          ctx.lineWidth = 1
          ctx.beginPath()
          ctx.roundRect(tagX, tagY, tagW, 17, 4)
          ctx.fill()
          ctx.stroke()

          ctx.fillStyle = '#fff1f2'
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
          ctx.fillText(tagText, tagX + tagW / 2, tagY + 8.5, tagW - 6)
        }
        ctx.restore()
      }
    }),
    []
  )

  if (!sampled.length) {
    return (
      <div data-testid="elevation-empty" className="h-full flex items-center justify-center text-xs text-slate-400">
        {legs.some((leg) => leg.isPending) ? '等待算路' : legs.length ? '暂无可用海拔' : '添加途经点后显示海拔'}
      </div>
    )
  }

  const maxDistKm = measurements.distanceM / 1000

  const data = {
    datasets: [
      {
        label: '海拔 (m)',
        data: sampled.map((s, i) => ({
          x: (s?.distanceM ?? sampled[i - 1]?.distanceM ?? 0) / 1000,
          y: s?.ele ?? Number.NaN
        })),
        fill: true,
        borderColor: '#10b981',
        backgroundColor: 'rgba(16, 185, 129, 0.16)',
        borderWidth: 2,
        pointRadius: ({ dataIndex }: { dataIndex: number }) =>
          sampled[dataIndex] && !sampled[dataIndex - 1] && !sampled[dataIndex + 1] ? 3 : 0,
        pointHoverRadius: 4,
        tension: 0,
        spanGaps: false,
        segment: {
          borderColor: (ctx: { p0DataIndex: number; p1DataIndex: number }) => {
            const a = sampled[ctx.p0DataIndex]
            const b = sampled[ctx.p1DataIndex]
            if (!a || !b) return '#10b981'
            const midDistM = (a.distanceM + b.distanceM) / 2
            if (
              focusedRisk &&
              midDistM >= focusedRisk.startDistM &&
              midDistM <= focusedRisk.endDistM
            ) {
              return '#f43f5e'
            }
            if (steepBands.some((sb) => midDistM >= sb.startDistM && midDistM <= sb.endDistM)) {
              return '#e879f9'
            }
            return '#10b981'
          }
        }
      }
    ]
  }

  const options = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false as const,
    interaction: { mode: 'nearest' as const, axis: 'x' as const, intersect: false },
    onHover: (_event: unknown, elements: { index: number }[]) => {
      if (elements.length > 0) {
        const pt = sampled[elements[0].index]
        if (pt) setHoverCoord([pt.lon, pt.lat])
      } else {
        setHoverCoord(null)
      }
    },
    onClick: (_event: unknown, elements: { index: number }[], chart: Chart) => {
      let clickDistM: number | null = null
      if (elements.length > 0) {
        const pt = sampled[elements[0].index]
        if (pt) clickDistM = pt.distanceM
      } else {
        const ev = _event as { x?: number } | undefined
        const xScale = chart?.scales?.x
        if (typeof ev?.x === 'number' && xScale) {
          const valKm = xScale.getValueForPixel(ev.x)
          if (typeof valKm === 'number' && Number.isFinite(valKm)) {
            clickDistM = valKm * 1000
          }
        }
      }
      if (clickDistM === null || steepBands.length === 0) return
      const hit = steepBands.find(
        (b) => clickDistM! >= b.startDistM - 150 && clickDistM! <= b.endDistM + 150
      )
      if (hit) {
        focusRiskSegment(hit.legIndex, hit.risk)
      }
    },
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          title: (items: { dataIndex: number }[]) => {
            const idx = items[0]?.dataIndex ?? 0
            const s = sampled[idx]
            return s ? `里程 ${(s.distanceM / 1000).toFixed(2)} km` : ''
          },
          label: (ctx: { dataIndex: number }) => {
            const s = sampled[ctx.dataIndex]
            if (!s) return ''
            const steepHit = steepBands.find(
              (b) => s.distanceM >= b.startDistM && s.distanceM <= b.endDistM
            )
            const grade = s.gradePct === null ? '坡度未知' : `坡度 ${s.gradePct.toFixed(1)}%`
            const base = `海拔 ${Math.round(s.ele)} m · ${grade}`
            return steepHit ? `${base} · ⚠ ${steepHit.risk.label}` : base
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
          maxTicksLimit: 8,
          callback: (val: string | number) => `${Number(val).toFixed(1)} km`,
          color: theme === 'dark' ? '#a3a3a3' : '#525252',
          font: { size: 10 }
        },
        grid: { display: false }
      },
      y: {
        ticks: {
          color: theme === 'dark' ? '#a3a3a3' : '#525252',
          font: { size: 10 }
        },
        grid: {
          color: theme === 'dark' ? 'rgba(212,212,212,0.10)' : 'rgba(23,23,23,0.10)'
        }
      }
    }
  }

  return (
    <div
      data-testid="elevation-chart-container"
      className="w-full h-full px-3 py-1"
      onMouseLeave={() => setHoverCoord(null)}
    >
      <Line data={data} options={options} plugins={[overlayPlugin]} />
    </div>
  )
}
