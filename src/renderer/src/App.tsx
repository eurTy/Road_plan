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
import { movablePanel, resetMapTools } from './components/movable-panel'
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
  const alternativesAction = showAlternatives ? '隐藏备选' : '显示备选'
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
    <div data-theme={theme} className="flex h-screen w-screen flex-col overflow-hidden bg-workspace text-ink">
      {/* Top Studio Header */}
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-white/[0.07] px-3 py-1.5">
        <div className="flex shrink-0 items-center gap-3 xl:gap-5">
          <div className="flex items-center gap-2 text-sm font-semibold tracking-tight">
            <Compass size={18} />
            <span className="hidden lg:inline">RoadPlan Studio</span>
            <span className="hidden text-[11px] font-normal text-muted xl:inline">迹路工作台</span>
          </div>

          {/* Dual-Mode Switcher */}
          <nav className="ui-segmented" aria-label="工作区">
            <button
              onClick={() => setMode('planner')}
              aria-pressed={mode === 'planner'}
              className="px-3 aria-pressed:[&>svg]:text-[#50cb9d]"
            >
              <Route className="w-3.5 h-3.5" /> 路书规划
            </button>
            <button
              onClick={() => setMode('footprint')}
              aria-pressed={mode === 'footprint'}
              className="px-3 aria-pressed:[&>svg]:text-[#50cb9d]"
            >
              <Layers className="w-3.5 h-3.5" /> 历史足迹台账
            </button>
          </nav>
        </div>

        {/* Center/Right Controls */}
        <div className="flex min-w-0 items-center gap-1 text-xs max-lg:flex-1 max-lg:justify-end">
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
            className="ui-tool"
          >
            <FolderOpen size={15} /><span className="max-lg:sr-only">打开 .gpkg</span>
          </button>
          <button
            title="新建主档"
            onClick={async () => {
              const res = await window.roadplan.createProjectDialog()
              if (res) {
                setProject(res)
                pushToast(`已新建主档 ${res.filePath}`, 'success')
              }
            }}
            className="ui-tool"
          >
            <PlusSquare size={15} /><span className="max-lg:sr-only">新建</span>
          </button>

          {/* Basemap Switcher */}
          <div className="relative mx-1 flex h-7 min-w-28 items-center rounded-md border border-white/[0.07] bg-panel hover:bg-hover">
            <MapIcon size={14} className="pointer-events-none absolute left-2 text-muted" />
            <select
              aria-label="底图"
              value={basemapId}
              onChange={(e) => setBasemapId(e.target.value as BasemapId)}
              title={BASEMAPS[basemapId].name}
              className="h-full min-w-0 appearance-none rounded-md bg-transparent px-7 text-xs [field-sizing:content]"
            >
              {(Object.keys(BASEMAPS) as BasemapId[]).map((id) => (
                <option key={id} value={id} className="bg-panel text-ink">
                  {BASEMAPS[id].name}
                </option>
              ))}
            </select>
            <ChevronDown size={13} className="pointer-events-none absolute right-2 text-muted" />
          </div>

          {basemapId === 'custom' && (
            <input
              aria-label="自定义底图瓦片 URL"
              aria-invalid={Boolean(customTileUrl.trim()) && !isValidXyzUrl(customTileUrl)}
              title="请输入包含 {z}、{x} 和 {y} 的 HTTP(S) 瓦片地址。留空恢复默认底图。"
              value={customTileUrl}
              onChange={(e) => setCustomTileUrl(e.target.value)}
              placeholder="输入 XYZ 瓦片 URL..."
              className="h-7 w-32 min-w-24 rounded-md border border-white/[0.07] bg-panel px-2 text-xs xl:w-44"
            />
          )}

          <button
            onClick={() => setActiveModal('local-routing')}
            title="算路与缓存"
            className="ui-tool"
          >
            <Cpu size={15} /><span className="max-lg:sr-only">算路与缓存</span>
          </button>

          <button
            onClick={toggleTheme}
            title="切换深/浅灰界面亮度"
            className="ui-icon-btn"
          >
            {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Main Split Body */}
      <div className="flex-1 flex min-h-0">
        {/* Left Workbench Sidebar */}
        <aside className="flex min-h-0 w-[312px] shrink-0 flex-col border-r border-white/[0.07] xl:w-[336px]">
          {mode === 'planner' ? (
            <PlannerSidebar />
          ) : (
            <Suspense fallback={<div className="p-3 text-xs text-muted">加载足迹台账…</div>}>
              <FootprintSidebar />
            </Suspense>
          )}
        </aside>

        {/* Right Map + Elevation Area */}
        <main className="flex-1 flex flex-col min-w-0 relative">
          <div data-map-surface="" className="flex-1 relative min-h-0">
            <MapCanvas />
            <SearchBox />

            {/* Floating Layer Controls (Top-Left of Map) */}
            <div ref={movablePanel} data-map-widget="layers" data-map-toolbar="" className="pointer-events-none absolute top-3 left-3 z-[25] flex max-h-[calc(100%-24px)] flex-col items-start gap-2 max-md:top-14 max-md:z-10 max-md:max-h-[calc(100%-68px)] [&>*]:pointer-events-auto">
              <button
                data-move-handle=""
                onClick={() => setShowLayerMenu(!showLayerMenu)}
                aria-expanded={showLayerMenu}
                aria-label="图层叠加控制" title="图层叠加控制"
                className="ui-glass ui-map-tool"
              >
                <Layers size={17} aria-hidden="true" />
              </button>
              {showLayerMenu && (
                <div className={`ui-glass min-h-0 w-64 space-y-1.5 overflow-y-auto overscroll-contain p-3 text-xs [&>label]:min-h-6 ${mode === 'planner' && hasAlternatives ? 'mt-11' : ''}`}>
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
                  <div className="space-y-1.5 border-t border-white/[0.07] pt-2">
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
                      className="ui-tool w-full bg-white/[0.07] hover:bg-white/15"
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
                        className="w-full rounded-md border border-white/15 bg-black/20 px-2 py-1 text-xs"
                      />
                    )}
                    <button type="button" className="ui-tool w-full"
                      onClick={(e) => {
                        resetMapTools(e.currentTarget)
                        setShowLayerMenu(false)
                      }}>
                      恢复地图控件位置
                    </button>
                  </div>
                </div>
              )}
            </div>
            {mode === 'planner' && hasAlternatives && (
              <div ref={movablePanel} data-map-widget="alternatives" data-map-toolbar="" className="absolute top-14 left-3 z-20 max-md:top-[100px] max-md:z-10">
                <button type="button" data-testid="toggle-route-alternatives" data-move-handle=""
                  aria-label={alternativesAction} title={alternativesAction}
                  onClick={() => toggleLayer('showRouteAlternatives')}
                  className="ui-glass ui-map-tool">
                  {showAlternatives ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
                </button>
              </div>
            )}

            {/* Section 9 Legend (Bottom-Left of Map) */}
            {showLegend && (hasFootprints || hasDrafts) && (
              <div ref={movablePanel} data-map-widget="legend" data-move-handle="" className="ui-glass absolute bottom-3 left-3 z-10 space-y-1 p-2.5 text-[11px]">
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
            <div ref={movablePanel} data-map-widget="notifications" aria-live="polite" className="absolute top-14 right-16 z-20 flex max-w-[min(24rem,calc(100%-76px))] flex-col gap-1.5 xl:top-3 xl:max-w-[min(24rem,calc(100%-650px))]">
              {toasts.map((t) => (
                <button
                  key={t.id}
                  data-move-handle=""
                  title="关闭提示"
                  onClick={() => dismissToast(t.id)}
                  className="ui-glass flex items-start gap-2 px-3 py-2 text-left text-xs leading-5 [overflow-wrap:anywhere]"
                >
                  <span aria-hidden="true" className={`ui-dot mt-[7px] ${t.type === 'error' ? 'is-danger' : t.type === 'warning' ? 'is-warning' : ''}`} />
                  {t.message}
                </button>
              ))}
            </div>
          </div>

          {/* Collapsible Elevation Drawer (Planner Mode) */}
          {mode === 'planner' && (
            <div
              className={`shrink-0 border-t border-white/[0.07] bg-workspace ${showElevationDrawer ? 'h-40' : 'h-8'}`}
            >
              <div className="relative flex h-8 items-center justify-between gap-2 px-3 text-xs">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span className="shrink-0 font-medium text-ink">
                    海拔与坡度
                  </span>
                  <ElevationHeaderBadges />
                </div>
                <button
                  onClick={() => toggleLayer('showElevationDrawer')}
                  aria-expanded={showElevationDrawer}
                  className="ui-tool text-muted"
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
