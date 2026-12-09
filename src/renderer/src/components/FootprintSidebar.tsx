/**
 * @file src/renderer/src/components/FootprintSidebar.tsx
 * @description 个人历史足迹台账侧边栏面板。
 * 支撑 FIT/GPX/TCX/ZIP 轨迹导入与异常查看、待核草线生成、采纳/挂起/撤回核验队列操作、
 * 平行路网检索与隐私裁切脱敏交付包导出。
 */
import React, { useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  FileUp,
  History,
  Layers,
  PauseCircle,
  Search,
  Shield,
  Sparkles,
  Trash2,
  XCircle
} from 'lucide-react'
import type { ParsedTrack, TrackAnomaly } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

export const FootprintSidebar: React.FC = () => {
  const project = useAppStore((s) => s.project)
  const importedRawTracks = useAppStore((s) => s.importedRawTracks)
  const selectedSegmentId = useAppStore((s) => s.selectedSegmentId)
  const roadCandidates = useAppStore((s) => s.roadCandidates)

  const setProject = useAppStore((s) => s.setProject)
  const addImportedTracks = useAppStore((s) => s.addImportedTracks)
  const setSelectedSegmentId = useAppStore((s) => s.setSelectedSegmentId)
  const setRoadCandidates = useAppStore((s) => s.setRoadCandidates)
  const setActiveModal = useAppStore((s) => s.setActiveModal)
  const setLastAuditReport = useAppStore((s) => s.setLastAuditReport)
  const pushToast = useAppStore((s) => s.pushToast)

  const [preferMode, setPreferMode] = useState<'cycle-frontage' | 'cycle-main'>('cycle-frontage')
  const [busy, setBusy] = useState(false)
  const [holdReason, setHoldReason] = useState('')

  const segments = project?.segments ?? []
  const drafts = segments.filter((s) => s.status === 'draft')
  const holds = segments.filter((s) => s.status === 'hold')
  const accepted = segments.filter((s) => s.status === 'accepted')
  const withdrawn = segments.filter((s) => s.status === 'withdrawn')
  const verifiedKm = accepted.reduce((sum, s) => sum + s.lengthM, 0) / 1000
  const selectedSeg = segments.find((s) => s.segmentId === selectedSegmentId) ?? null

  const handleImportTracks = async () => {
    setBusy(true)
    try {
      const report = await window.roadplan.importTracksDialog()
      if (!report) {
        setBusy(false)
        return
      }
      addImportedTracks(report.parsedTracks)
      const updated = await window.roadplan.openDefaultProject()
      setProject(updated)
      const dupMsg =
        report.duplicateFiles.length > 0 ? `，已去重跳过 ${report.duplicateFiles.length} 个重复导出` : ''
      if (report.importedRecords.length > 0 || report.duplicateFiles.length > 0) {
        pushToast(`成功导入 ${report.importedRecords.length} 条记录${dupMsg}`, 'success')
      }
      if (report.errors && report.errors.length > 0) {
        pushToast(`部分文件导入异常: ${report.errors[0]}`, 'warning')
      }
    } catch (err) {
      pushToast(`导入失败: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleGenerateDrafts = async (track: ParsedTrack) => {
    setBusy(true)
    try {
      const res = await window.roadplan.generateDraftsFromTrack(track, preferMode)
      setProject(res.state)
      const skipMsg =
        res.skippedWithdrawnCount > 0
          ? `（已跳过 ${res.skippedWithdrawnCount} 段历史撤回线，防复活锁定生效）`
          : ''
      pushToast(`生成 ${res.createdDrafts.length} 条待核草线${skipMsg}`, 'success')
    } catch (err) {
      pushToast(`生成草线失败: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleBatchAcceptClearDrafts = async () => {
    if (drafts.length === 0) return
    // Prioritize longer clear segments (>= 300m) or all drafts if user clicks
    const ids = drafts.map((d) => d.segmentId)
    const updated = await window.roadplan.acceptSegments(ids)
    setProject(updated)
    pushToast(`已批量采纳 ${ids.length} 段草线并更新通过次数`, 'success')
  }

  const handleInspectRoadCandidates = async () => {
    const map = (window as unknown as { __roadplanMap?: { getBounds: () => { getWest: () => number; getSouth: () => number; getEast: () => number; getNorth: () => number } } }).__roadplanMap
    if (!map) return
    const b = map.getBounds()
    setBusy(true)
    try {
      const cands = await window.roadplan.fetchRoadCandidates([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()])
      setRoadCandidates(cands)
      pushToast(`已加载当前视野 ${cands.length} 条 OSM 道路/辅路候选（绿=辅路/自行车道，红=主路）`, 'info')
    } catch (err) {
      pushToast(`拉取 OSM 候选失败: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleExportSanitized = async () => {
    setBusy(true)
    try {
      const summary = await window.roadplan.exportSanitizedFootprints()
      if (summary) {
        setLastAuditReport(summary)
        setActiveModal('audit')
        pushToast('脱敏足迹与校验报告导出完成', 'success')
      }
    } catch (err) {
      pushToast(`导出失败: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col h-full text-xs">
      {/* Ledger Stats */}
      <div className="p-3 border-b border-neutral-700/80 space-y-2.5">
        <div className="grid grid-cols-2 gap-1.5 bg-neutral-900/65 rounded-lg p-2 border border-neutral-700/80">
          <div>
            <div className="text-[10px] text-slate-400">已核验里程</div>
            <div className="text-sm font-semibold tabular-nums text-orange-400">
              {verifiedKm.toFixed(2)} km
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400">正式段 / 独立通过</div>
            <div className="text-sm font-semibold tabular-nums text-slate-200">
              {accepted.length} 段 / {project?.visits.length ?? 0} 次
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400">草线 / 待核 / 撤回</div>
            <div className="text-[11px] font-medium tabular-nums text-purple-300">
              {drafts.length} / {holds.length} / {withdrawn.length}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400">原轨记录数</div>
            <div className="text-[11px] font-medium tabular-nums text-cyan-300">
              {project?.records.length ?? 0} 条
            </div>
          </div>
        </div>

        <div className="flex gap-1.5">
          <button
            onClick={() => void handleImportTracks()}
            disabled={busy}
            className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded bg-cyan-600 hover:bg-cyan-500 text-white font-medium disabled:opacity-50"
          >
            <FileUp className="w-3.5 h-3.5" /> 导入 FIT/GPX/ZIP
          </button>
          <button
            onClick={() => void handleInspectRoadCandidates()}
            disabled={busy}
            title="拉取当前视野 OSM 主路/并行辅路候选"
            className="px-2.5 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 text-neutral-200 flex items-center gap-1"
          >
            <Search className="w-3.5 h-3.5" /> 查辅路
          </button>
        </div>

        {roadCandidates.length > 0 && (
          <div className="flex items-center justify-between bg-emerald-950/50 border border-emerald-800/60 rounded px-2 py-1 text-[11px] text-emerald-300">
            <span>已显示 {roadCandidates.length} 条 OSM 道路候选</span>
            <button onClick={() => setRoadCandidates([])} className="underline text-slate-300">
              清除
            </button>
          </div>
        )}
      </div>

      {/* Scrollable Queue */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {/* Raw Imported Tracks ready for Draft Generation */}
        {importedRawTracks.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-cyan-300">本次导入原轨 ({importedRawTracks.length})</span>
              <select
                value={preferMode}
                onChange={(e) => setPreferMode(e.target.value as typeof preferMode)}
                className="bg-neutral-900 border border-neutral-700 rounded px-1.5 py-0.5 text-[11px]"
              >
                <option value="cycle-frontage">辅路优先拟合</option>
                <option value="cycle-main">主路拟合</option>
              </select>
            </div>
            {importedRawTracks.map((tr) => (
              <div
                key={tr.fileSha256}
                className="p-2 rounded bg-neutral-900/75 border border-neutral-700/80 space-y-1.5"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-200 truncate">{tr.fileName}</span>
                  <span className="tabular-nums text-[11px] text-slate-400">
                    {(tr.rawDistanceM / 1000).toFixed(2)} km
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>{tr.subTracks.length} 个连续段 · {tr.anomalies.length} 处异常</span>
                  <button
                    onClick={() => void handleGenerateDrafts(tr)}
                    disabled={busy}
                    className="px-2 py-0.5 rounded bg-purple-600 hover:bg-purple-500 text-white font-medium flex items-center gap-1"
                  >
                    <Sparkles className="w-3 h-3" /> 生成草线
                  </button>
                </div>
                {tr.anomalies.length > 0 && (
                  <div className="space-y-0.5 pt-1 border-t border-slate-800/80">
                    {tr.anomalies.slice(0, 3).map((a: TrackAnomaly, idx: number) => (
                      <div key={idx} className="flex items-start gap-1 text-[10px] text-amber-300">
                        <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                        <span>{a.message}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Selected Segment Inspector */}
        {selectedSeg && (
          <div className="p-2.5 rounded-lg bg-neutral-900 border border-purple-500/60 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-purple-300">
                当前选中线段 ({selectedSeg.status.toUpperCase()})
              </span>
              <span className="tabular-nums text-neutral-300">
                {(selectedSeg.lengthM / 1000).toFixed(2)} km · {selectedSeg.passes} 次
              </span>
            </div>
            <div className="text-[11px] text-neutral-400">
              类型：{selectedSeg.kind} / 路幅：{selectedSeg.roadRole}
              {selectedSeg.notes && <div className="mt-0.5 text-neutral-300">{selectedSeg.notes}</div>}
            </div>
            <input
              value={holdReason}
              onChange={(e) => setHoldReason(e.target.value)}
              placeholder="待核(Hold)或撤回理由..."
              className="w-full bg-neutral-800 border border-neutral-700 rounded px-2 py-1 text-[11px]"
            />
            <div className="grid grid-cols-3 gap-1">
              {selectedSeg.status !== 'accepted' && (
                <button
                  onClick={async () => {
                    setProject(await window.roadplan.acceptSegments([selectedSeg.segmentId]))
                    pushToast('已采纳该段入正式库', 'success')
                  }}
                  className="flex items-center justify-center gap-1 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white"
                >
                  <CheckCircle2 className="w-3 h-3" /> 采纳
                </button>
              )}
              <button
                onClick={async () => {
                  setProject(await window.roadplan.holdSegment(selectedSeg.segmentId, holdReason || '待补核证据'))
                  setHoldReason('')
                  pushToast('已标为待核 (Hold)', 'warning')
                }}
                className="flex items-center justify-center gap-1 py-1 rounded bg-amber-600 hover:bg-amber-500 text-slate-950 font-medium"
              >
                <PauseCircle className="w-3 h-3" /> 待核
              </button>
              <button
                onClick={async () => {
                  setProject(await window.roadplan.withdrawSegment(selectedSeg.segmentId, holdReason || '人工撤回'))
                  setHoldReason('')
                  setSelectedSegmentId(null)
                  pushToast('已撤回并写入防复活锁', 'info')
                }}
                className="flex items-center justify-center gap-1 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white"
              >
                <XCircle className="w-3 h-3" /> 撤回
              </button>
            </div>
          </div>
        )}

        {/* Draft Queue */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-slate-300 flex items-center gap-1">
              <Layers className="w-3.5 h-3.5 text-purple-400" /> 待核草线队列 ({drafts.length})
            </span>
            {drafts.length > 0 && (
              <button
                onClick={() => void handleBatchAcceptClearDrafts()}
                className="text-[11px] text-emerald-400 hover:underline font-medium"
              >
                全部采纳
              </button>
            )}
          </div>
          {drafts.length === 0 ? (
            <div className="text-[11px] text-slate-500">暂无待核草线，可导入轨迹生成或从路书转入。</div>
          ) : (
            drafts.map((d) => (
              <div
                key={d.segmentId}
                onClick={() => setSelectedSegmentId(d.segmentId)}
                className={`p-2 rounded border cursor-pointer flex items-center justify-between ${
                  d.segmentId === selectedSegmentId
                    ? 'bg-purple-950/40 border-purple-500'
                    : 'bg-neutral-900/65 border-neutral-700/80 hover:border-neutral-600'
                }`}
              >
                <div className="min-w-0">
                  <div className="font-medium text-slate-200 truncate">
                    {d.roadRole === 'frontage' ? '并行辅路' : '道路'} ·{' '}
                    <span className="tabular-nums">{(d.lengthM / 1000).toFixed(2)} km</span>
                  </div>
                  <div className="text-[10px] text-slate-400 truncate">{d.notes}</div>
                </div>
                <button
                  onClick={async (e) => {
                    e.stopPropagation()
                    setProject(await window.roadplan.deleteDraftSegment(d.segmentId))
                  }}
                  className="text-slate-500 hover:text-rose-400 p-1"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Footer Actions */}
      <div className="p-3 border-t border-neutral-700/80 space-y-1.5 bg-neutral-900/55">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            onClick={() => setActiveModal('privacy')}
            className="flex items-center justify-center gap-1 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 text-neutral-200"
          >
            <Shield className="w-3.5 h-3.5 text-rose-400" /> 隐私裁切区 ({project?.privacyZones.length ?? 0})
          </button>
          <button
            onClick={() => setActiveModal('snapshots')}
            className="flex items-center justify-center gap-1 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 text-neutral-200"
          >
            <History className="w-3.5 h-3.5 text-sky-400" /> 快照与回滚 ({project?.releases.length ?? 0})
          </button>
        </div>
        <button
          onClick={() => void handleExportSanitized()}
          disabled={busy}
          className="w-full py-1.5 rounded bg-orange-600 hover:bg-orange-500 text-white font-medium"
        >
          导出脱敏足迹 (geojson + gpkg + 校验报告)
        </button>
      </div>
    </div>
  )
}
