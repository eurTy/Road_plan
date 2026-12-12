/**
 * @file src/renderer/src/App.tsx
 * @description RoadPlan Studio 顶层应用外壳组件。
 * 负责顶部工具栏（模式切换、底图与图层面板、项目打开/新建/保存、本地路网入口）、
 * 全局快捷键（`Ctrl+Z` / `Ctrl+Y` 撤销重做）绑定，以及左侧边栏、主地图画布与底部海拔抽屉布局。
 */
import React, { Suspense, lazy, useEffect, useState } from 'react'
import {
  ChevronDown,
  ChevronUp,
  Compass,
  Cpu,
  Eye,
  EyeOff,
  FolderOpen,
  Layers,
  Map as MapIcon,
  Moon,
  PlusSquare,
  Route,
  Sun
} from 'lucide-react'
import { gcj02ToWgs84Coord } from '@shared/coords'
import { BASEMAPS } from '@shared/opacity'
import type { BasemapId } from '@shared/types'
import { ElevationChart, ElevationHeaderBadges } from './components/ElevationChart'
import { MapCanvas } from './components/MapCanvas'
import { PlannerSidebar } from './components/PlannerSidebar'
import { SearchBox } from './components/SearchBox'
import { useAppStore } from './store/useAppStore'
import { isValidXyzUrl } from '@shared/map-style'

const FootprintSidebar = lazy(() =>
  import('./components/FootprintSidebar').then((m) => ({ default: m.FootprintSidebar }))
)
const Modals = lazy(() => import('./components/Modals').then((m) => ({ default: m.Modals })))

export const App: React.FC = () => {
  const mode = useAppStore((s) => s.mode)
  const setMode = useAppStore((s) => s.setMode)
  const theme = useAppStore((s) => s.theme)
  const toggleTheme = useAppStore((s) => s.toggleTheme)
  const basemapId = useAppStore((s) => s.basemapId)
  const setBasemapId = useAppStore((s) => s.setBasemapId)
  const customTileUrl = useAppStore((s) => s.customTileUrl)
  const setCustomTileUrl = useAppStore((s) => s.setCustomTileUrl)
  const heatmapTileUrl = useAppStore((s) => s.heatmapTileUrl)
  const setHeatmapTileUrl = useAppStore((s) => s.setHeatmapTileUrl)
  const getActiveBasemap = useAppStore((s) => s.getActiveBasemap)

  const showOfficialFootprints = useAppStore((s) => s.showOfficialFootprints)
  const showDraftLayer = useAppStore((s) => s.showDraftLayer)
  const showRawTracks = useAppStore((s) => s.showRawTracks)
  const showLegend = useAppStore((s) => s.showLegend)
  const showElevationDrawer = useAppStore((s) => s.showElevationDrawer)
  const showHeatmapOverlay = useAppStore((s) => s.showHeatmapOverlay)
  const showAlternatives = useAppStore((s) => s.showRouteAlternatives)
  const hasAlternatives = useAppStore((s) => s.legs.some((leg) =>
    !leg.isPending && !leg.isDirectFallback && Boolean(leg.review?.alternatives?.length)))
  const toggleLayer = useAppStore((s) => s.toggleLayer)

  const project = useAppStore((s) => s.project)
  const hasFootprints = showOfficialFootprints && project?.segments.some((s) => s.status === 'accepted' && s.coordinates.length >= 2)
  const hasDrafts = showDraftLayer && project?.segments.some((s) => s.status === 'draft' && s.coordinates.length >= 2)
  const setProject = useAppStore((s) => s.setProject)
  const setActiveModal = useAppStore((s) => s.setActiveModal)
  const setLocalRoutingStatus = useAppStore((s) => s.setLocalRoutingStatus)
  const undoPlanner = useAppStore((s) => s.undoPlanner)
  const redoPlanner = useAppStore((s) => s.redoPlanner)
  const toasts = useAppStore((s) => s.toasts)
  const dismissToast = useAppStore((s) => s.dismissToast)
  const pushToast = useAppStore((s) => s.pushToast)

  const [showLayerMenu, setShowLayerMenu] = useState(false)

  // Open default footprints.gpkg on startup
  useEffect(() => {
    void window.roadplan
      .openDefaultProject()
      .then((proj) => {
        setProject(proj)
      })
      .catch((err) => {
        pushToast(`加载默认主档失败: ${(err as Error).message}`, 'error')
      })
  }, [])

  useEffect(() => {
    void window.roadplan.getLocalRoutingStatus().then((status) => {
      if (!useAppStore.getState().localRoutingStatus) setLocalRoutingStatus(status)
    }).catch(() => { /* The offline-routing panel reports status errors. */ })
  }, [setLocalRoutingStatus])

  // Keyboard shortcuts Ctrl+Z / Ctrl+Y
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault()
        undoPlanner()
      } else if ((e.ctrlKey && e.key.toLowerCase() === 'y') || (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'z')) {
        e.preventDefault()
        redoPlanner()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const isDark = theme === 'dark'

  return (
    <div
      className={`w-screen h-screen flex flex-col overflow-hidden ${
        isDark ? 'bg-[#1e1f22] text-neutral-100' : 'bg-[#2c2e33] text-neutral-100'
      }`}
    >
      {/* Top Studio Header */}
      <header
        className={`h-12 px-3 flex items-center justify-between border-b shrink-0 ${
          isDark ? 'bg-[#262729] border-neutral-700/80' : 'bg-[#323438] border-neutral-600'
        }`}
      >
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2 font-semibold text-sm tracking-tight">
            <Compass className="w-5 h-5 text-emerald-400" />
            <span>RoadPlan Studio</span>
            <span className="text-[11px] font-normal text-neutral-400 hidden sm:inline">迹路工作台</span>
          </div>

          {/* Dual-Mode Switcher */}
          <div className="flex items-center bg-neutral-900/80 p-0.5 rounded-lg border border-neutral-700 text-xs">
            <button
              onClick={() => setMode('planner')}
              className={`flex items-center gap-1.5 px-3 py-1 rounded-md font-medium transition ${
                mode === 'planner'
                  ? 'bg-emerald-600 text-white shadow'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Route className="w-3.5 h-3.5" /> 路书规划
            </button>
            <button
              onClick={() => setMode('footprint')}
              className={`flex items-center gap-1.5 px-3 py-1 rounded-md font-medium transition ${
                mode === 'footprint'
                  ? 'bg-orange-600 text-white shadow'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Layers className="w-3.5 h-3.5" /> 历史足迹台账
            </button>
          </div>
        </div>

        {/* Center/Right Controls */}
        <div className="flex items-center gap-2 text-xs">
          {/* GPKG Project Actions */}
          <button
            onClick={async () => {
              const res = await window.roadplan.openProjectDialog()
              if (res) {
                setProject(res)
                pushToast(`已打开主档 ${res.filePath}`, 'success')
              }
            }}
            title={project?.filePath ?? '打开 GeoPackage'}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 text-neutral-200"
          >
            <FolderOpen className="w-3.5 h-3.5 text-sky-400" /> 打开 .gpkg
          </button>
          <button
            onClick={async () => {
              const res = await window.roadplan.createProjectDialog()
              if (res) {
                setProject(res)
                pushToast(`已新建主档 ${res.filePath}`, 'success')
              }
            }}
            className="flex items-center gap-1 px-2 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 text-neutral-200"
          >
            <PlusSquare className="w-3.5 h-3.5 text-emerald-400" /> 新建
          </button>

          {/* Basemap Switcher */}
          <div className="flex items-center gap-1 bg-neutral-800 border border-neutral-700 rounded px-2 py-1">
            <MapIcon className="w-3.5 h-3.5 text-neutral-400" />
            <select
              aria-label="底图"
              value={basemapId}
              onChange={(e) => setBasemapId(e.target.value as BasemapId)}
              className="bg-transparent text-xs text-neutral-200 focus-visible:outline focus-visible:outline-sky-400"
            >
              {(Object.keys(BASEMAPS) as BasemapId[]).map((id) => (
                <option key={id} value={id} className="bg-neutral-800 text-neutral-100">
                  {BASEMAPS[id].name}
                </option>
              ))}
            </select>
          </div>

          {basemapId === 'custom' && (
            <input
              aria-label="自定义底图瓦片 URL"
              aria-invalid={Boolean(customTileUrl.trim()) && !isValidXyzUrl(customTileUrl)}
              title="请输入包含 {z}、{x} 和 {y} 的 HTTP(S) 瓦片地址。留空恢复默认底图。"
              value={customTileUrl}
              onChange={(e) => setCustomTileUrl(e.target.value)}
              placeholder="输入 XYZ 瓦片 URL..."
              className="w-44 bg-neutral-800 border border-neutral-700 rounded px-2 py-1 text-xs"
            />
          )}

          <button
            onClick={() => setActiveModal('local-routing')}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 text-neutral-200"
          >
            <Cpu className="w-3.5 h-3.5 text-emerald-400" /> 算路与缓存
          </button>

          <button
            onClick={toggleTheme}
            title="切换深/浅灰界面亮度"
            className="p-1.5 rounded bg-neutral-700/80 hover:bg-neutral-600/80 text-neutral-300"
          >
            {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Main Split Body */}
      <div className="flex-1 flex min-h-0">
        {/* Left Workbench Sidebar */}
        <aside
          className={`w-80 shrink-0 border-r text-neutral-100 flex flex-col min-h-0 ${
            isDark ? 'bg-[#262729] border-neutral-700/80' : 'bg-[#323438] border-neutral-600'
          }`}
        >
          {mode === 'planner' ? (
            <PlannerSidebar />
          ) : (
            <Suspense fallback={<div className="p-3 text-xs text-neutral-400">加载足迹台账...</div>}>
              <FootprintSidebar />
            </Suspense>
          )}
        </aside>

        {/* Right Map + Elevation Area */}
        <main className="flex-1 flex flex-col min-w-0 relative">
          <div className="flex-1 relative min-h-0">
            <MapCanvas />
            <SearchBox />

            {/* Floating Layer Controls (Top-Left of Map) */}
            <div data-map-toolbar="" className="absolute top-3 left-3 z-10 flex flex-col items-start gap-1.5">
              <button
                onClick={() => setShowLayerMenu(!showLayerMenu)}
                className="px-2.5 py-1.5 rounded-lg bg-[#262729]/95 backdrop-blur border border-neutral-700 text-xs font-medium text-neutral-200 shadow-lg flex items-center gap-1.5"
              >
                <Layers className="w-3.5 h-3.5 text-orange-400" /> 图层叠加控制
              </button>
              {mode === 'planner' && hasAlternatives && (
                <button type="button" data-testid="toggle-route-alternatives"
                  onClick={() => toggleLayer('showRouteAlternatives')}
                  className="flex items-center gap-1.5 rounded-lg border border-neutral-700 bg-[#262729]/95 px-2.5 py-1.5 text-xs font-medium text-neutral-200 shadow-lg hover:bg-neutral-700 focus-visible:outline-2">
                  {showAlternatives ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                  {showAlternatives ? '隐藏备选' : '显示备选'}
                </button>
              )}

              {showLayerMenu && (
                <div className="p-2.5 rounded-lg bg-[#262729]/95 backdrop-blur border border-neutral-700 text-xs space-y-2 shadow-xl w-64">
                  <label className="flex items-center justify-between cursor-pointer">
                    <span>正式足迹底图</span>
                    <input
                      type="checkbox"
                      checked={showOfficialFootprints}
                      onChange={() => toggleLayer('showOfficialFootprints')}
                    />
                  </label>
                  <label className="flex items-center justify-between cursor-pointer">
                    <span>待核草线 / Hold 层</span>
                    <input
                      type="checkbox"
                      checked={showDraftLayer}
                      onChange={() => toggleLayer('showDraftLayer')}
                    />
                  </label>
                  <label className="flex items-center justify-between cursor-pointer">
                    <span>原始 GPS 参考线</span>
                    <input
                      type="checkbox"
                      checked={showRawTracks}
                      onChange={() => toggleLayer('showRawTracks')}
                    />
                  </label>
                  <label className="flex items-center justify-between cursor-pointer">
                    <span>叠加骑行历史热图 (Strava 蓝)</span>
                    <input
                      type="checkbox"
                      checked={showHeatmapOverlay}
                      onChange={() => toggleLayer('showHeatmapOverlay')}
                    />
                  </label>
                  <label className="flex items-center justify-between cursor-pointer">
                    <span>显示图例面板</span>
                    <input
                      type="checkbox"
                      checked={showLegend}
                      onChange={() => toggleLayer('showLegend')}
                    />
                  </label>
                  <div className="pt-1.5 border-t border-neutral-700/80 space-y-1.5">
                    <button
                      onClick={() => {
                        const mapObj = (
                          window as unknown as {
                            __roadplanMap?: {
                              getCenter: () => { lng: number; lat: number }
                              getZoom: () => number
                            }
                          }
                        ).__roadplanMap
                        const rawCenter: [number, number] = mapObj
                          ? [mapObj.getCenter().lng, mapObj.getCenter().lat]
                          : [116.397, 39.908]
                        const wgsCenter =
                          getActiveBasemap().crs === 'GCJ02'
                            ? gcj02ToWgs84Coord(rawCenter)
                            : rawCenter
                        const zoom = mapObj ? mapObj.getZoom() : 11
                        void window.roadplan.openStravaHeatmapWindow({
                          lon: wgsCenter[0],
                          lat: wgsCenter[1],
                          zoom
                        })
                        pushToast('已同步当前视野打开 Strava 官方全球热图窗口（登录后可看街道级骑友热力）', 'info')
                      }}
                      className="w-full py-1.5 px-2 rounded bg-blue-600 hover:bg-blue-500 text-white font-medium text-[11px] transition"
                    >
                      联动打开 Strava 官方全球热图
                    </button>
                    {showHeatmapOverlay && (
                      <input
                        aria-label="自定义热图瓦片 URL"
                        aria-invalid={Boolean(heatmapTileUrl.trim()) && !isValidXyzUrl(heatmapTileUrl)}
                        value={heatmapTileUrl}
                        onChange={(e) => setHeatmapTileUrl(e.target.value)}
                        placeholder="自定义热图 XYZ URL (选填)"
                        className="w-full bg-neutral-900 border border-neutral-700 rounded px-2 py-1 text-[10px] text-neutral-200 focus:outline-none focus:border-blue-500"
                      />
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Section 9 Legend (Bottom-Left of Map) */}
            {showLegend && (hasFootprints || hasDrafts) && (
              <div className="absolute bottom-3 left-3 z-10 p-2.5 rounded-lg bg-[#262729]/92 backdrop-blur border border-neutral-700 text-[11px] text-neutral-200 shadow-lg space-y-1 pointer-events-none">
                {hasFootprints && <div className="flex items-center gap-1.5">
                  <span>足迹</span>
                  <span className="w-3 h-1 rounded bg-orange-600 opacity-[0.625]" /> 1 次
                  <span className="w-3 h-1 rounded bg-orange-600 opacity-[0.75]" /> 2 次
                  <span className="w-3 h-1 rounded bg-orange-600 opacity-[0.875]" /> 3+ 次
                </div>}
                {hasDrafts && <div className="flex items-center gap-2">
                  <span className="w-5 h-0.5 border-t-2 border-dashed border-purple-400" />
                  <span>待核草线</span>
                </div>}
              </div>
            )}

            {/* Toast Notifications */}
            <div className="absolute top-3 right-14 z-20 flex flex-col gap-1.5 max-w-sm">
              {toasts.map((t) => (
                <div
                  key={t.id}
                  onClick={() => dismissToast(t.id)}
                  className={`px-3 py-2 rounded-lg text-xs shadow-lg border cursor-pointer backdrop-blur ${
                    t.type === 'error'
                      ? 'bg-rose-950/90 border-rose-700 text-rose-200'
                      : t.type === 'warning'
                        ? 'bg-amber-950/90 border-amber-700 text-amber-200'
                        : t.type === 'success'
                          ? 'bg-emerald-950/90 border-emerald-700 text-emerald-200'
                          : 'bg-[#262729]/95 border-neutral-700 text-neutral-200'
                  }`}
                >
                  {t.message}
                </div>
              ))}
            </div>
          </div>

          {/* Collapsible Elevation Drawer (Planner Mode) */}
          {mode === 'planner' && (
            <div
              className={`border-t transition-all shrink-0 ${
                isDark ? 'bg-[#262729] border-neutral-700/80' : 'bg-[#323438] border-neutral-600'
              } ${showElevationDrawer ? 'h-40' : 'h-8'}`}
            >
              <div className="h-8 px-3 flex items-center justify-between gap-2 border-b border-neutral-700/70 text-xs relative">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span className="font-medium text-neutral-300 shrink-0">
                    海拔与坡度
                  </span>
                  <ElevationHeaderBadges />
                </div>
                <button
                  onClick={() => toggleLayer('showElevationDrawer')}
                  className="text-neutral-400 hover:text-white flex items-center gap-1 shrink-0"
                >
                  {showElevationDrawer ? (
                    <>
                      收起 <ChevronDown className="w-3.5 h-3.5" />
                    </>
                  ) : (
                    <>
                      展开 <ChevronUp className="w-3.5 h-3.5" />
                    </>
                  )}
                </button>
              </div>
              {showElevationDrawer && (
                <div className="h-32">
                  <ElevationChart />
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      <Suspense fallback={null}>
        <Modals />
      </Suspense>
    </div>
  )
}

export default App
