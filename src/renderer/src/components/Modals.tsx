/**
 * @file src/renderer/src/components/Modals.tsx
 * @description 全局模态弹窗集合：隐私禁区（圆形/多边形）管理、版本快照与回滚、
 * 本地 BRouter 瓦片状态，以及脱敏审计交付报告弹窗。
 */
import React, { useEffect, useState } from 'react'
import { CheckCircle2, Cpu, Download, History, Shield, Trash2, X } from 'lucide-react'
import { canPrepareRoutingCoverage } from '@shared/route-choices'
import type { LocalRoutingStatus, PrivacyZone, RoutingCacheLimitMiB } from '@shared/types'
import { OnlineProbe, PassageSettings, RoutingLogs, RoutingPreference } from './RoutingDetails'
import { movablePanel } from './movable-panel'
import { useAppStore } from '../store/useAppStore'

export const Modals: React.FC = () => {
  const activeModal = useAppStore((s) => s.activeModal)
  const coverageLegId = useAppStore((s) => s.coverageLegId)
  const setActiveModal = useAppStore((s) => s.setActiveModal)
  const project = useAppStore((s) => s.project)
  const setProject = useAppStore((s) => s.setProject)
  const localRouting = useAppStore((s) => s.localRoutingStatus)
  const setLocalRoutingStatus = useAppStore((s) => s.setLocalRoutingStatus)
  const legs = useAppStore((s) => s.legs)
  const downloading = useAppStore((s) => Object.values(s.routeProgress).includes('preparing-coverage'))
  const routingActive = useAppStore((s) => s.isRouting)
  const lastAuditReport = useAppStore((s) => s.lastAuditReport)
  const setDrawingPrivacyPolygon = useAppStore((s) => s.setDrawingPrivacyPolygon)
  const pushToast = useAppStore((s) => s.pushToast)

  const [zoneName, setZoneName] = useState('家庭/起点隐私圈')
  const [zoneLon, setZoneLon] = useState('116.3970')
  const [zoneLat, setZoneLat] = useState('39.9080')
  const [zoneRadius, setZoneRadius] = useState('500')
  const [snapNote, setSnapNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [tileStatusError, setTileStatusError] = useState(false)
  const [routingBusy, setRoutingBusy] = useState(false)
  const [backupDraft, setBackupDraft] = useState<string>()
  const dialog = React.useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    if (!element) return
    const origin = document.activeElement
    element.showModal()
    const release = movablePanel(element)
    return () => {
      release?.()
      element.close()
      if (origin instanceof HTMLElement && origin !== document.body && origin.isConnected) {
        origin.focus({ preventScroll: true })
      }
    }
  }, [activeModal])

  useEffect(() => {
    if (activeModal !== 'local-routing') {
      setBackupDraft(undefined)
      return
    }
    if (routingBusy) return
    let active = true
    setTileStatusError(false)
    void window.roadplan.getLocalRoutingStatus().then((status) => {
      if (active) setLocalRoutingStatus(status)
    }).catch(() => { if (active) setTileStatusError(true) })
    return () => { active = false }
  }, [activeModal, downloading, routingActive, routingBusy, setLocalRoutingStatus])

  if (activeModal === 'none') return null
  const retryLegs = activeModal === 'local-routing'
    ? legs.filter((leg) => canPrepareRoutingCoverage(leg) && (!coverageLegId || leg.id === coverageLegId))
    : []
  const retryCoverage = () => {
    setActiveModal('none')
    const { retryLeg } = useAppStore.getState()
    for (const leg of retryLegs) void retryLeg(leg.id)
  }
  const runRoutingAction = async (action: () => Promise<LocalRoutingStatus>) => {
    setRoutingBusy(true)
    try {
      setLocalRoutingStatus(await action())
      return true
    } catch (error) {
      pushToast((error as Error).message, 'error')
      return false
    } finally {
      setRoutingBusy(false)
    }
  }
  const backupUrl = backupDraft ?? localRouting?.onlineBackupUrl ?? ''
  const cache = localRouting?.cache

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
    <dialog ref={dialog} aria-labelledby="studio-dialog-title" onCancel={() => setActiveModal('none')}
      className={`ui-glass m-auto w-full max-w-xl overflow-hidden rounded-2xl text-xs${activeModal === 'local-routing' ? ' routing-dialog' : ''}`}>
      <div data-move-handle="" className="flex items-center justify-between px-4 py-2 border-b border-line">
        <h2 id="studio-dialog-title" className="font-semibold text-sm flex items-center gap-2">
          {activeModal === 'privacy' && (
            <>
              <Shield className="w-4 h-4 text-ink" /> 隐私区配置与整段几何裁切
            </>
          )}
          {activeModal === 'snapshots' && (
            <>
              <History className="w-4 h-4 text-ink" /> GeoPackage 版本快照与 SHA-256 回滚
            </>
          )}
          {activeModal === 'local-routing' && (
            <>
              <Cpu className="w-4 h-4 text-ink" /> 本地 BRouter 算路与缓存
            </>
          )}
          {activeModal === 'audit' && (
            <>
              <CheckCircle2 className="w-4 h-4 text-ink" /> 脱敏交付与校验报告
            </>
          )}
        </h2>
        <button type="button" aria-label="关闭弹窗" onClick={() => setActiveModal('none')} className="ui-icon-btn">
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-4 max-h-[74vh] overflow-y-auto overscroll-contain space-y-3">
        {activeModal === 'privacy' && (
          <>
            <div className="p-2.5 rounded-md bg-panel border border-line space-y-2">
              <div className="font-medium text-ink">新增圆形隐私区（导出时整段裁切并留白）</div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  aria-label="区域名称" value={zoneName}
                  onChange={(e) => setZoneName(e.target.value)}
                  placeholder="区域名称"
                  className="bg-workspace border border-line rounded-md px-2 py-1"
                />
                <input
                  aria-label="半径 (m)" value={zoneRadius}
                  onChange={(e) => setZoneRadius(e.target.value)}
                  placeholder="半径 (m)"
                  className="bg-workspace border border-line rounded-md px-2 py-1 tabular-nums"
                />
                <input
                  aria-label="经度 WGS-84" value={zoneLon}
                  onChange={(e) => setZoneLon(e.target.value)}
                  placeholder="经度 WGS-84"
                  className="bg-workspace border border-line rounded-md px-2 py-1 tabular-nums"
                />
                <input
                  aria-label="纬度 WGS-84" value={zoneLat}
                  onChange={(e) => setZoneLat(e.target.value)}
                  placeholder="纬度 WGS-84"
                  className="bg-workspace border border-line rounded-md px-2 py-1 tabular-nums"
                />
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => void handleSaveCircleZone()}
                  className="ui-key flex-1 py-1.5 rounded-md bg-panel hover:bg-hover text-ink font-medium"
                >
                  添加圆形隐私区
                </button>
                <button
                  onClick={() => {
                    setDrawingPrivacyPolygon(true)
                    setActiveModal('none')
                    pushToast('请在地图上点击绘制多边形隐私区（双击闭合）', 'info')
                  }}
                  className="ui-key flex-1 py-1.5 rounded-md bg-panel hover:bg-hover text-ink font-medium"
                >
                  在地图上手绘多边形隐私区
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              {(project?.privacyZones ?? []).map((z) => (
                <div
                  key={z.zoneId}
                  className="flex items-center justify-between p-2 rounded-md bg-workspace border border-line"
                >
                  <div>
                    <div className="font-medium text-ink">{z.name}</div>
                    <div className="text-[11px] text-muted">
                      {z.shapeType === 'circle' ? `圆形 · 半径 ${z.radiusM} m` : `多边形 · ${z.coordinates.length} 顶点`}
                    </div>
                  </div>
                  <button
                    onClick={async () => {
                      setProject(await window.roadplan.deletePrivacyZone(z.zoneId))
                    }}
                    aria-label={`删除隐私区 ${z.name}`} className="ui-icon-btn"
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
                aria-label="快照备注" value={snapNote}
                onChange={(e) => setSnapNote(e.target.value)}
                placeholder="快照备注（如：完成朝阳段辅路核验）"
                className="flex-1 bg-panel border border-line rounded-md px-2.5 py-1.5"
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
                className="ui-key px-3 py-1.5 rounded-md bg-panel hover:bg-hover text-ink font-medium"
              >
                创建快照
              </button>
            </div>
            <div className="space-y-1.5">
              {(project?.releases ?? []).map((r) => (
                <div
                  key={r.releaseId}
                  className="p-2.5 rounded-md bg-panel border border-line flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-ink [overflow-wrap:anywhere]">{r.note}</div>
                    <div className="text-[11px] text-muted tabular-nums">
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
                    className="ui-key px-2.5 py-1 rounded-md bg-panel hover:bg-hover hover:text-ink font-medium shrink-0"
                  >
                    回滚此版
                  </button>
                </div>
              ))}
            </div>
          </>
        )}

        {activeModal === 'local-routing' && (
          <div className="space-y-3">
            <RoutingPreference />
            <PassageSettings />
            <div className="space-y-1.5 rounded-md border border-line bg-panel p-3">
              <div data-testid="local-road-map-status" role="status"
                className="flex items-center gap-2 font-medium">
                <span aria-hidden="true" className={localRouting && localRouting.state !== 'ready' ? 'ui-dot is-warning' : 'ui-dot'} />
                {localRouting ? {
                  ready: localRouting.running ? '本地引擎正在运行' : '本地引擎就绪',
                  missing: '尚无本地瓦片',
                  invalid: '本地 BRouter 资源不完整',
                  unavailable: '内置 Java 运行时不可用'
                }[localRouting.state] : tileStatusError ? '无法读取本地状态' : '正在读取路网…'}
              </div>
              {localRouting?.segments && <div className="space-y-0.5">
                <p className="text-ink">内置 {localRouting.segments.bundled.length} 块</p>
                {localRouting.segments.bundled.length > 0 && <p className="break-words text-muted">
                  {localRouting.segments.bundled.join('、')}
                </p>}
                {!cache && <p className="text-ink">已缓存 {localRouting.segments.cached.length} 块</p>}
              </div>}
              <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer"
                className="text-muted underline-offset-2 hover:underline">© OpenStreetMap contributors</a>
            </div>
            <form className="space-y-1.5 rounded-md border border-line bg-panel p-3" onSubmit={(event) => {
              event.preventDefault()
              void runRoutingAction(() => window.roadplan.setOnlineRoutingBackup(backupUrl.trim())).then((saved) => {
                if (saved) setBackupDraft(undefined)
              })
            }}>
              <label htmlFor="online-routing-backup" className="font-medium text-ink">备用 BRouter 地址</label>
              <div className="flex gap-2">
                <input id="online-routing-backup" type="url" value={backupUrl} disabled={routingBusy}
                  onChange={(event) => setBackupDraft(event.target.value)}
                  placeholder="https://routing.example.org/brouter" aria-describedby="online-routing-backup-help"
                  className="min-w-0 flex-1 rounded-md border border-line bg-workspace px-2 py-1.5" />
                <button type="submit" disabled={routingBusy || backupUrl.trim() === (localRouting?.onlineBackupUrl ?? '')}
                  className="ui-key shrink-0 rounded-md bg-panel px-2.5 py-1.5 text-ink hover:bg-hover disabled:opacity-50">
                  保存地址
                </button>
              </div>
              <p id="online-routing-backup-help" className="text-muted">支持社区 BRouter 服务，留空关闭备用服务。</p>
            </form>
            {localRouting?.online && <OnlineProbe key={localRouting.online.backupUrl ?? ''}
              online={localRouting.online} disabled={routingBusy} />}
            <RoutingLogs />
            {cache && <div className="space-y-2 rounded-md border border-line bg-panel p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium tabular-nums text-ink">非内置缓存 {formatCacheSize(cache.usageBytes)}</p>
                <label className="flex items-center gap-1.5 text-ink">
                  容量上限
                  <select value={cache.limitMiB} disabled={routingBusy}
                    onChange={(event) => {
                      const limit = Number(event.target.value) as RoutingCacheLimitMiB
                      void runRoutingAction(() => window.roadplan.setTileCacheLimit(limit))
                    }} className="rounded border border-line bg-workspace px-1.5 py-1">
                    <option value={512}>512 MiB</option>
                    <option value={1024}>1 GiB</option>
                    <option value={2048}>2 GiB</option>
                  </select>
                </label>
              </div>
              {cache.entries.length ? <ul className="max-h-36 divide-y divide-line overflow-y-auto">
                {cache.entries.map((entry) => <li key={entry.name} className="flex items-center justify-between gap-2 py-1.5">
                  <span className="min-w-0 break-words text-ink">{entry.name}</span>
                  <div className="flex shrink-0 items-center gap-2 text-muted">
                    <span className="tabular-nums">{formatCacheSize(entry.sizeBytes)}</span>
                    {entry.active ? <span>使用中</span> : <button type="button" disabled={routingBusy}
                      aria-label={`删除 ${entry.name}`} onClick={() => void runRoutingAction(() => window.roadplan.deleteCachedTile(entry.name))}
                      className="ui-icon-btn">
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>}
                  </div>
                </li>)}
              </ul> : <p className="text-muted">暂无已下载瓦片。</p>}
              <button type="button" disabled={routingBusy || !cache.entries.some((entry) => !entry.active)}
                onClick={() => void runRoutingAction(() => window.roadplan.clearCachedTiles())}
                className="ui-key rounded bg-panel px-2.5 py-1.5 text-ink hover:bg-hover disabled:opacity-50">
                一键清理非内置缓存
              </button>
            </div>}
            <p className="text-muted">切换到本地算路时，缺少的 5° × 5° 路网瓦片会按需下载。</p>
            {downloading && <p role="status" className="text-ink">正在下载瓦片。可在规划侧栏查看进度或取消。</p>}
            {tileStatusError && localRouting && <p role="alert" className="text-ink"><span className="ui-dot is-danger mr-2" />未能刷新瓦片状态，请重新打开算路与缓存。</p>}
            {retryLegs.length > 0 && (
              <button type="button" disabled={localRouting?.state === 'unavailable' || localRouting?.state === 'invalid'}
                data-testid="retry-local-coverage"
                className="ui-key flex items-center gap-1.5 rounded-md bg-panel px-3 py-1.5 text-ink hover:bg-hover disabled:opacity-50"
                onClick={retryCoverage}>
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                {coverageLegId ? '重试本段算路' : '重试未接通的分段'}
              </button>
            )}
          </div>
        )}

        {activeModal === 'audit' && lastAuditReport && (
          <div className="space-y-2 text-[11px]">
            <div className="p-2.5 rounded-md bg-panel border border-line text-ink">
              已严格按白名单导出脱敏足迹（仅含 2D 坐标与 kind / passes 属性）及完整校验报告。
            </div>
            <div className="space-y-1 bg-panel p-2.5 rounded-md border border-line tabular-nums">
              <div>正式线段：{lastAuditReport.acceptedSegmentsCount} 段</div>
              <div>核验里程：{(lastAuditReport.verifiedLengthM / 1000).toFixed(2)} km</div>
              <div>隐私裁切影响：{lastAuditReport.clippedSegmentsCount} 段</div>
              <div className="break-all text-muted">GeoJSON: {lastAuditReport.geojsonPath}</div>
              <div className="break-all text-muted">SHA-256: {lastAuditReport.geojsonSha256}</div>
              <div className="break-all text-muted">校验报告: {lastAuditReport.reportPath}</div>
            </div>
          </div>
        )}
      </div>
    </dialog>
  )
}

function formatCacheSize(bytes: number): string {
  const mib = bytes / (1024 * 1024)
  return mib >= 1024 ? `${(mib / 1024).toFixed(2)} GiB` : `${mib.toFixed(mib > 0 && mib < 1 ? 2 : 1)} MiB`
}
