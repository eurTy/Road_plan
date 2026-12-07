import React, { useMemo } from 'react'
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Filler,
  Tooltip
} from 'chart.js'
import { Line } from 'react-chartjs-2'
import { computeElevationStats } from '@shared/geo'
import type { Coord } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Filler, Tooltip)

export const ElevationChart: React.FC = () => {
  const legs = useAppStore((s) => s.legs)
  const theme = useAppStore((s) => s.theme)
  const setHoverCoord = useAppStore((s) => s.setHoverCoord)

  const stats = useMemo(() => {
    let totalLen = 0
    for (const l of legs) totalLen += l.coordinates.length
    const stride = totalLen > 3600 ? Math.ceil(totalLen / 3600) : 1
    const allCoords: Coord[] = []
    for (const l of legs) {
      const coords = l.coordinates
      for (let i = 0; i < coords.length; i += stride) {
        allCoords.push(coords[i])
      }
      if (stride > 1 && coords.length > 0) {
        allCoords.push(coords[coords.length - 1])
      }
    }
    return computeElevationStats(allCoords)
  }, [legs])

  if (stats.samples.length < 2) {
    return (
      <div className="h-full flex items-center justify-center text-xs text-slate-400">
        添加两个以上途经点生成路线后，此处将显示海拔与坡度剖面图
      </div>
    )
  }

  // Downsample to <= 180 points for smooth chart interaction
  const step = Math.max(1, Math.floor(stats.samples.length / 180))
  const sampled = stats.samples.filter((_, idx) => idx % step === 0 || idx === stats.samples.length - 1)

  const data = {
    labels: sampled.map((s) => `${(s.distanceM / 1000).toFixed(1)} km`),
    datasets: [
      {
        label: '海拔 (m)',
        data: sampled.map((s) => Math.round(s.ele)),
        fill: true,
        borderColor: '#10b981',
        backgroundColor: 'rgba(16, 185, 129, 0.16)',
        borderWidth: 2,
        pointRadius: 0,
        pointHoverRadius: 4,
        tension: 0.25
      }
    ]
  }

  const options = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    onHover: (_event: unknown, elements: { index: number }[]) => {
      if (elements.length > 0) {
        const pt = sampled[elements[0].index]
        if (pt) setHoverCoord([pt.lon, pt.lat])
      } else {
        setHoverCoord(null)
      }
    },
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          label: (ctx: { dataIndex: number }) => {
            const s = sampled[ctx.dataIndex]
            return `海拔 ${Math.round(s.ele)} m · 坡度 ${s.gradePct.toFixed(1)}%`
          }
        }
      }
    },
    scales: {
      x: {
        ticks: {
          maxTicksLimit: 8,
          color: theme === 'dark' ? '#94a3b8' : '#475569',
          font: { size: 10 }
        },
        grid: { display: false }
      },
      y: {
        ticks: {
          color: theme === 'dark' ? '#94a3b8' : '#475569',
          font: { size: 10 }
        },
        grid: {
          color: theme === 'dark' ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.08)'
        }
      }
    }
  }

  return (
    <div className="w-full h-full px-3 py-1" onMouseLeave={() => setHoverCoord(null)}>
      <Line data={data} options={options} />
    </div>
  )
}
