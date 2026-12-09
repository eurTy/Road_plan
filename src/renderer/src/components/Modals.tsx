/**
 * @file src/renderer/src/components/Modals.tsx
 * @description 全局模态弹窗集合：隐私禁区（圆形/多边形）管理、版本快照与回滚、
 * 离线 BRouter 引擎/网格包下载与服务启停控制台，以及脱敏审计交付报告弹窗。
 */
import React, { useEffect, useState } from 'react'
import { CheckCircle2, Cpu, Download, History, Play, Shield, Square, Trash2, X } from 'lucide-react'
import type { PrivacyZone } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

const CHINA_COMMON_SEGMENTS = [
  { name: 'E115_N35.rd5', label: '华北 / 京津冀 (E115_N35)' },
  { name: 'E120_N30.rd5', label: '长三角 / 江浙沪 (E120_N30)' },
  { name: 'E110_N20.rd5', label: '珠三角 / 广深 (E110_N20)' },
  { name: 'E100_N30.rd5', label: '川渝 / 成都 (E100_N30)' }
]

export const Modals: React.FC = () => {
  const activeModal = useAppStore((s) => s.activeModal)
  const setActiveModal = useAppStore((s) => s.setActiveModal)
  const project = useAppStore((s) => s.project)
  const setProject = useAppStore((s) => s.setProject)
  const brouterStatus = useAppStore((s) => s.brouterStatus)
  const setBRouterStatus = useAppStore((s) => s.setBRouterStatus)
  const lastAuditReport = useAppStore((s) => s.lastAuditReport)
  const setDrawingPrivacyPolygon = useAppStore((s) => s.setDrawingPrivacyPolygon)
  const pushToast = useAppStore((s) => s.pushToast)

  const [zoneName, setZoneName] = useState('家庭/起点隐私圈')
  const [zoneLon, setZoneLon] = useState('116.3970')
  const [zoneLat, setZoneLat] = useState('39.9080')
  const [zoneRadius, setZoneRadius] = useState('500')
  const [snapNote, setSnapNote] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (activeModal === 'brouter') {
      void window.roadplan.getBRouterStatus().then(setBRouterStatus)
    }
  }, [activeModal])

  if (activeModal === 'none') return null

  const handleSaveCircleZone = async () => {
    const lon = Number(zoneLon)
    const lat = Number(zoneLat)
    const rad = Number(zoneRadius)
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || !Number.isFinite(rad)) {
      pushToast('请输入有效的经纬度与半径', 'warning')
      return
    }
    const zone: PrivacyZone = {
      zoneId: `pz_${Date.now()}`,
      name: zoneName.trim() || '隐私保护区',
      shapeType: 'circle',
      coordinates: [[lon, lat]],
      radiusM: Math.max(50, rad),
      exitGates: [],
      enabled: true,
      createdAt: new Date().toISOString()
    }
    setProject(await window.roadplan.savePrivacyZone(zone))
    pushToast('已添加圆形隐私裁切区', 'success')
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-[#262729] border border-neutral-700 rounded-xl shadow-2xl overflow-hidden text-xs">
        <div className="flex items-center justify-between px-4 py-3 border-b border-neutral-700/80">
          <div className="font-semibold text-sm flex items-center gap-2">
            {activeModal === 'privacy' && (
              <>
                <Shield className="w-4 h-4 text-rose-400" /> 隐私区配置与整段几何裁切
              </>
            )}
            {activeModal === 'snapshots' && (
              <>
                <History className="w-4 h-4 text-sky-400" /> GeoPackage 版本快照与 SHA-256 回滚
              </>
            )}
            {activeModal === 'brouter' && (
              <>
                <Cpu className="w-4 h-4 text-emerald-400" /> 本地 BRouter 离线算路引擎 (Java 17)
              </>
            )}
            {activeModal === 'audit' && (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-400" /> 脱敏交付与校验报告
              </>
            )}
          </div>
          <button onClick={() => setActiveModal('none')} className="text-slate-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 max-h-[70vh] overflow-y-auto space-y-3">
          {activeModal === 'privacy' && (
            <>
              <div className="p-2.5 rounded bg-neutral-900/70 border border-neutral-700/80 space-y-2">
                <div className="font-medium text-neutral-300">新增圆形隐私区（导出时整段裁切并留白）</div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={zoneName}
                    onChange={(e) => setZoneName(e.target.value)}
                    placeholder="区域名称"
                    className="bg-neutral-800 border border-neutral-700 rounded px-2 py-1"
                  />
                  <input
                    value={zoneRadius}
                    onChange={(e) => setZoneRadius(e.target.value)}
                    placeholder="半径 (m)"
                    className="bg-neutral-800 border border-neutral-700 rounded px-2 py-1 tabular-nums"
                  />
                  <input
                    value={zoneLon}
                    onChange={(e) => setZoneLon(e.target.value)}
                    placeholder="经度 WGS-84"
                    className="bg-neutral-800 border border-neutral-700 rounded px-2 py-1 tabular-nums"
                  />
                  <input
                    value={zoneLat}
                    onChange={(e) => setZoneLat(e.target.value)}
                    placeholder="纬度 WGS-84"
                    className="bg-neutral-800 border border-neutral-700 rounded px-2 py-1 tabular-nums"
                  />
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => void handleSaveCircleZone()}
                    className="flex-1 py-1.5 rounded bg-rose-600 hover:bg-rose-500 text-white font-medium"
                  >
                    添加圆形隐私区
                  </button>
                  <button
                    onClick={() => {
                      setDrawingPrivacyPolygon(true)
                      setActiveModal('none')
                      pushToast('请在地图上点击绘制多边形隐私区（双击闭合）', 'info')
                    }}
                    className="flex-1 py-1.5 rounded bg-neutral-700 hover:bg-neutral-600 text-neutral-200 font-medium"
                  >
                    在地图上手绘多边形隐私区
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                {(project?.privacyZones ?? []).map((z) => (
                  <div
                    key={z.zoneId}
                    className="flex items-center justify-between p-2 rounded bg-neutral-800/70 border border-neutral-700"
                  >
                    <div>
                      <div className="font-medium text-neutral-200">{z.name}</div>
                      <div className="text-[11px] text-neutral-400">
                        {z.shapeType === 'circle' ? `圆形 · 半径 ${z.radiusM} m` : `多边形 · ${z.coordinates.length} 顶点`}
                      </div>
                    </div>
                    <button
                      onClick={async () => {
                        setProject(await window.roadplan.deletePrivacyZone(z.zoneId))
                      }}
                      className="text-neutral-400 hover:text-rose-400 p-1"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}

          {activeModal === 'snapshots' && (
            <>
              <div className="flex gap-2">
                <input
                  value={snapNote}
                  onChange={(e) => setSnapNote(e.target.value)}
                  placeholder="快照备注（如：完成朝阳段辅路核验）"
                  className="flex-1 bg-neutral-900 border border-neutral-700 rounded px-2.5 py-1.5"
                />
                <button
                  onClick={async () => {
                    setBusy(true)
                    try {
                      setProject(await window.roadplan.createSnapshot(snapNote))
                      setSnapNote('')
                      pushToast('已创建 SHA-256 校验快照', 'success')
                    } finally {
                      setBusy(false)
                    }
                  }}
                  disabled={busy}
                  className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white font-medium"
                >
                  创建快照
                </button>
              </div>
              <div className="space-y-1.5">
                {(project?.releases ?? []).map((r) => (
                  <div
                    key={r.releaseId}
                    className="p-2.5 rounded bg-neutral-900/70 border border-neutral-700/80 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-neutral-200 truncate">{r.note}</div>
                      <div className="text-[10px] text-neutral-400 tabular-nums">
                        {r.acceptedSegmentsCount} 段 · {(r.acceptedLengthM / 1000).toFixed(2)} km · SHA:{' '}
                        {r.fileSha256.slice(0, 12)}...
                      </div>
                    </div>
                    <button
                      onClick={async () => {
                        setBusy(true)
                        try {
                          setProject(await window.roadplan.rollbackSnapshot(r.releaseId))
                          pushToast('已校验 SHA-256 并回滚到该版本（已保留撤回锁）', 'success')
                        } catch (err) {
                          pushToast((err as Error).message, 'error')
                        } finally {
                          setBusy(false)
                        }
                      }}
                      disabled={busy}
                      className="px-2.5 py-1 rounded bg-neutral-700 hover:bg-amber-600 hover:text-neutral-950 font-medium shrink-0"
                    >
                      回滚此版
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}

          {activeModal === 'brouter' && brouterStatus && (
            <>
              <div className="p-3 rounded bg-neutral-900/70 border border-neutral-700/80 space-y-1.5">
                <div>
                  Java 环境：
                  <span className={brouterStatus.javaAvailable ? 'text-emerald-400' : 'text-rose-400'}>
                    {brouterStatus.javaAvailable ? `已就绪 (${brouterStatus.javaVersion})` : '未检测到 Java'}
                  </span>
                </div>
                <div>
                  BRouter 引擎包：
                  <span className={brouterStatus.jarInstalled ? 'text-emerald-400' : 'text-amber-400'}>
                    {brouterStatus.jarInstalled ? '已安装 (brouter.jar)' : '未安装'}
                  </span>
                </div>
                <div>
                  本地服务状态 (127.0.0.1:17777)：
                  <span className={brouterStatus.localRunning ? 'text-emerald-400' : 'text-slate-400'}>
                    {brouterStatus.localRunning ? '运行中（离线算路已接管）' : '未启动（当前使用在线 BRouter）'}
                  </span>
                </div>
              </div>

              <div className="flex gap-2">
                {!brouterStatus.jarInstalled && (
                  <button
                    onClick={async () => {
                      setBusy(true)
                      try {
                        setBRouterStatus(await window.roadplan.installBRouterJar())
                        pushToast('BRouter v1.7.10 引擎下载完成', 'success')
                      } catch (err) {
                        pushToast((err as Error).message, 'error')
                      } finally {
                        setBusy(false)
                      }
                    }}
                    disabled={busy}
                    className="flex-1 flex items-center justify-center gap-1 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
                  >
                    <Download className="w-3.5 h-3.5" /> 下载官方 BRouter 引擎 (6.7 MB)
                  </button>
                )}

                {brouterStatus.jarInstalled && !brouterStatus.localRunning && (
                  <button
                    onClick={async () => {
                      setBusy(true)
                      try {
                        setBRouterStatus(await window.roadplan.startLocalBRouter())
                        pushToast('本地离线 BRouter 已启动', 'success')
                      } catch (err) {
                        pushToast((err as Error).message, 'error')
                      } finally {
                        setBusy(false)
                      }
                    }}
                    disabled={busy}
                    className="flex-1 flex items-center justify-center gap-1 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
                  >
                    <Play className="w-3.5 h-3.5" /> 启动本地离线引擎
                  </button>
                )}

                {brouterStatus.localRunning && (
                  <button
                    onClick={async () => {
                      setBRouterStatus(await window.roadplan.stopLocalBRouter())
                      pushToast('已停止本地离线引擎', 'info')
                    }}
                    className="flex-1 flex items-center justify-center gap-1 py-1.5 rounded bg-rose-600 hover:bg-rose-500 text-white font-medium"
                  >
                    <Square className="w-3.5 h-3.5" /> 停止本地引擎
                  </button>
                )}
              </div>

              <div className="space-y-1.5 pt-2 border-t border-neutral-700/80">
                <div className="font-medium text-neutral-300">下载国内常用离线 .rd5 路由网格</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {CHINA_COMMON_SEGMENTS.map((seg) => {
                    const installed = brouterStatus.installedSegments.includes(seg.name)
                    return (
                      <button
                        key={seg.name}
                        disabled={busy || installed}
                        onClick={async () => {
                          setBusy(true)
                          try {
                            setBRouterStatus(await window.roadplan.downloadBRouterSegment(seg.name))
                            pushToast(`已下载 ${seg.name}`, 'success')
                          } catch (err) {
                            pushToast((err as Error).message, 'error')
                          } finally {
                            setBusy(false)
                          }
                        }}
                        className={`p-2 rounded border text-left ${
                          installed
                            ? 'bg-emerald-950/40 border-emerald-700 text-emerald-300'
                            : 'bg-neutral-800/80 border-neutral-700 hover:bg-neutral-700'
                        }`}
                      >
                        <div className="font-medium">{seg.label}</div>
                        <div className="text-[10px] opacity-75">{installed ? '已就绪' : '点击下载'}</div>
                      </button>
                    )
                  })}
                </div>
              </div>
            </>
          )}

          {activeModal === 'audit' && lastAuditReport && (
            <div className="space-y-2 text-[11px]">
              <div className="p-2.5 rounded bg-emerald-950/40 border border-emerald-800 text-emerald-200">
                已严格按白名单导出脱敏足迹（仅含 2D 坐标与 kind / passes 属性）及完整校验报告。
              </div>
              <div className="space-y-1 bg-neutral-900/75 p-2.5 rounded border border-neutral-700/80 tabular-nums">
                <div>正式线段：{lastAuditReport.acceptedSegmentsCount} 段</div>
                <div>核验里程：{(lastAuditReport.verifiedLengthM / 1000).toFixed(2)} km</div>
                <div>隐私裁切影响：{lastAuditReport.clippedSegmentsCount} 段</div>
                <div className="truncate text-slate-400">GeoJSON: {lastAuditReport.geojsonPath}</div>
                <div className="truncate text-slate-400">SHA-256: {lastAuditReport.geojsonSha256}</div>
                <div className="truncate text-slate-400">校验报告: {lastAuditReport.reportPath}</div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
