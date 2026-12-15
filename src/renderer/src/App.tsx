import React, { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ChevronDown, ChevronRight, ChevronUp, Compass, Eye, EyeOff, FilePlus, FolderOpen,
  Layers, Moon, PanelLeftClose, SlidersHorizontal, Sun
} from 'lucide-react'
import { gcj02ToWgs84Coord } from '@shared/coords'
import { BasemapPicker } from './components/BasemapPicker'
import { ElevationChart, ElevationHeading, ElevationHeaderBadges } from './components/ElevationChart'
import { MapCanvas } from './components/MapCanvas'
import { MapFullscreen } from './components/MapFullscreen'
import { WindowControls } from './components/WindowControls'
import { PlannerSidebar } from './components/PlannerSidebar'
import { SearchBox } from './components/SearchBox'
import { controlsMoved, movablePanel, resetMapTools } from './components/movable-panel'
import { useAppStore } from './store/useAppStore'
import { openPlannerProject, watchPlannerDraft } from './store/planner-draft'
import { isValidXyzUrl } from '@shared/map-style'

const FootprintSidebar = lazy(() =>
  import('./components/FootprintSidebar').then((m) => ({ default: m.FootprintSidebar }))
)
const Modals = lazy(() => import('./components/Modals').then((m) => ({ default: m.Modals })))

export const App: React.FC<{ onReady?: () => void }> = ({ onReady }) => {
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
  const chartVisible = useAppStore((s) => s.showElevationDrawer)
  const [smallChart, setSmallChart] = useState(false)
  const [short, setShort] = useState(() => window.innerHeight < 520)
  const showElevationDrawer = short ? smallChart : chartVisible
  const showHeatmapOverlay = useAppStore((s) => s.showHeatmapOverlay)
  const showContours = useAppStore((s) => s.showContours)
  const showAlternatives = useAppStore((s) => s.showRouteAlternatives)
  const alternativesAction = showAlternatives ? '隐藏备选' : '显示备选'
  const hasAlternatives = useAppStore((s) => s.legs.some((leg) =>
    !leg.isPending && !leg.isDirectFallback && Boolean(leg.review?.alternatives?.length)))
  const toggleLayer = useAppStore((s) => s.toggleLayer)

  const project = useAppStore((s) => s.project)
  const hasFootprints = showOfficialFootprints && project?.segments.some((s) => s.status === 'accepted' && s.coordinates.length >= 2)
  const hasDrafts = showDraftLayer && project?.segments.some((s) => s.status === 'draft' && s.coordinates.length >= 2)
  const setActiveModal = useAppStore((s) => s.setActiveModal)
  const setLocalRoutingStatus = useAppStore((s) => s.setLocalRoutingStatus)
  const undoPlanner = useAppStore((s) => s.undoPlanner)
  const redoPlanner = useAppStore((s) => s.redoPlanner)
  const toasts = useAppStore((s) => s.toasts)
  const dismissToast = useAppStore((s) => s.dismissToast)
  const pushToast = useAppStore((s) => s.pushToast)

  const [showLayerMenu, setShowLayerMenu] = useState(false)
  const [terrainActive, setTerrainActive] = useState(false)
  const [terrainContours, setTerrainContours] = useState(() => {
    try { return localStorage.getItem('meridian_terrain_contours') !== '0' } catch { return true }
  })

  const [compact, setCompact] = useState(() => window.innerWidth < 920)
  const [drawer, setDrawer] = useState(false)
  const [folded, setFolded] = useState(false)
  const collapsed = compact ? !drawer : folded
  const setCollapsed = (value: boolean) => compact ? setDrawer(!value) : setFolded(value)
  const swipe = useRef<{ x: number; y: number } | null>(null)
  const drawerGesture = {
    onPointerDown(e: React.PointerEvent<HTMLButtonElement>) {
      if (!e.isPrimary || e.button !== 0) return
      swipe.current = { x: e.clientX, y: e.clientY }
      e.currentTarget.setPointerCapture(e.pointerId)
    },
    onPointerUp(e: React.PointerEvent<HTMLButtonElement>) {
      const start = swipe.current
      swipe.current = null
      if (!start) return
      const dx = e.clientX - start.x
      if (Math.abs(dx) > 32 && Math.abs(dx) > Math.abs(e.clientY - start.y)) setCollapsed(dx < 0)
    },
    onPointerCancel() { swipe.current = null }
  }
  useEffect(() => {
    const narrow = window.matchMedia('(width < 920px)')
    const low = window.matchMedia('(height < 520px)')
    const resize = () => {
      setDrawer(false)
      setCompact(narrow.matches)
      setShort(low.matches)
      setSmallChart(false)
    }
    narrow.addEventListener('change', resize)
    low.addEventListener('change', resize)
    return () => {
      narrow.removeEventListener('change', resize)
      low.removeEventListener('change', resize)
    }
  }, [])
  const [mapFullscreen, setMapFullscreen] = useState(false)
  const [edgeTools, setEdgeTools] = useState(false)
  const [projectLoaded, setProjectLoaded] = useState(false)
  const [mapRendered, setMapRendered] = useState(false)
  const firstFrame = React.useCallback(() => setMapRendered(true), [])
  useEffect(() => {
    if (projectLoaded && mapRendered) onReady?.()
  }, [projectLoaded, mapRendered, onReady])
  const surface = useRef<HTMLElement>(null)
  const layerButton = useRef<HTMLButtonElement>(null)

  useLayoutEffect(() => {
    if (mapFullscreen) {
      setShowLayerMenu(false)
      surface.current?.querySelector<HTMLElement>('.maplibregl-canvas')?.focus({ preventScroll: true })
    }
  }, [mapFullscreen])

  useLayoutEffect(() => {
    surface.current?.dispatchEvent(new Event(controlsMoved))
  }, [collapsed, showElevationDrawer, showLayerMenu, mode, mapFullscreen, edgeTools])

  useLayoutEffect(() => {
    if (mapFullscreen && !edgeTools) setShowLayerMenu(false)
  }, [mapFullscreen, edgeTools])

  useEffect(() => {
    if (!showLayerMenu) return
    const outside = (e: PointerEvent) => {
      if (!layerButton.current?.parentElement?.contains(e.target as Node)) setShowLayerMenu(false)
    }
    const dismiss = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      setShowLayerMenu(false)
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', dismiss)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', dismiss)
    }
  }, [showLayerMenu])

  useEffect(watchPlannerDraft, [])

  // Open default footprints.gpkg on startup
  useEffect(() => {
    let active = true
    void window.roadplan
      .openDefaultProject()
      .then(proj => active ? openPlannerProject(proj) : undefined)
      .catch((err) => {
        if (active) pushToast(`加载默认主档失败: ${(err as Error).message}`, 'error')
      })
      .finally(() => { if (active) setProjectLoaded(true) })
    return () => { active = false }
  }, [])

  useEffect(() => {
    const stop = window.roadplan.onRoutingStartupChecked(() => {
      void window.roadplan.getLocalRoutingStatus().then(setLocalRoutingStatus).catch(() => undefined)
    })
    void window.roadplan.getLocalRoutingStatus().then((status) => {
      if (!useAppStore.getState().localRoutingStatus) setLocalRoutingStatus(status)
    }).catch(() => { /* The offline-routing panel reports status errors. */ })
    return stop
  }, [setLocalRoutingStatus])

  // Keyboard shortcuts Ctrl+Z / Ctrl+Y
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest('.search-island')) return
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
    <main ref={surface} data-map-surface="" className="atlas" data-collapsed={collapsed} data-map-fullscreen={mapFullscreen}
      data-edge-tools={mapFullscreen && edgeTools || undefined}>
      <MapCanvas onInitialFrame={onReady && !mapRendered ? firstFrame : undefined}
        terrainContours={terrainContours} onTerrainChange={setTerrainActive} />
      {window.roadplan.windowAction && <WindowControls />}

      {compact && !collapsed && !mapFullscreen && <button aria-label="返回地图" className="absolute inset-0 z-[27] cursor-default bg-transparent"
        onClick={() => setDrawer(false)} />}
      <aside id="workbench" className="ui-glass workbench" data-map-toolbar={collapsed ? undefined : ''} inert={collapsed}
        onTransitionEnd={e => {
          if (e.target === e.currentTarget && e.propertyName === 'transform') surface.current?.dispatchEvent(new Event(controlsMoved))
        }}>
        <header className="workbench-head">
          <button type="button" className="brand" {...drawerGesture} onClick={() => setCollapsed(true)}
            title="收起侧栏" aria-label="收起侧栏" aria-expanded="true" aria-controls="workbench">
            <span className="brand-icon"><Compass size={21} /><PanelLeftClose size={17} /></span>
            <span className="brand-lockup"><strong>Meridian</strong><span>子午线</span></span>
          </button>
          <nav className="ui-segmented mode-switch" aria-label="工作区">
            <button onClick={() => setMode('planner')} aria-pressed={mode === 'planner'}>路书规划</button>
            <button onClick={() => setMode('footprint')} aria-label="历史足迹台账" aria-pressed={mode === 'footprint'}>历史足迹</button>
          </nav>
        </header>
        <div key={mode} className="min-h-0 flex-1 island-enter">
          {mode === 'planner' ? <PlannerSidebar /> : (
            <Suspense fallback={<div className="p-3 text-xs text-muted">加载足迹台账…</div>}>
              <FootprintSidebar />
            </Suspense>
          )}
        </div>
      </aside>
      {collapsed && <button type="button" className="workbench-tab" data-map-toolbar="" {...drawerGesture}
        title="展开侧栏" aria-label="展开侧栏" aria-expanded="false" aria-controls="workbench"
        onClick={() => setCollapsed(false)}><ChevronRight size={17} aria-hidden="true" /></button>}

      <div className="map-bar">
        <SearchBox suspended={mapFullscreen} />
        <div className="project-tools" data-map-toolbar="" role="group" aria-label="项目与地图">
          {/* GPKG Project Actions */}
          <button
            onClick={async () => {
              const res = await window.roadplan.openProjectDialog()
              if (res) {
                await openPlannerProject(res)
                pushToast(`已打开主档 ${res.filePath}`, 'success')
              }
            }}
            title={project?.filePath ?? '打开 GeoPackage'}
            className="ui-glass project-action"
          >
            <FolderOpen size={16} /><span className="project-label">打开 .gpkg</span>
          </button>
          <button
            title="新建主档"
            onClick={async () => {
              const res = await window.roadplan.createProjectDialog()
              if (res) {
                await openPlannerProject(res, true)
                pushToast(`已新建主档 ${res.filePath}`, 'success')
              }
            }}
            className="ui-glass project-action"
          >
            <FilePlus size={16} /><span className="project-label">新建</span>
          </button>

          <BasemapPicker key={mapFullscreen ? 'immersive' : 'workspace'} value={basemapId} onChange={setBasemapId} />
          {basemapId === 'custom' && (
            <input
              aria-label="自定义底图瓦片 URL"
              aria-invalid={Boolean(customTileUrl.trim()) && !isValidXyzUrl(customTileUrl)}
              title="请输入包含 {z}、{x} 和 {y} 的 HTTP(S) 瓦片地址。留空恢复默认底图。"
              value={customTileUrl}
              onChange={(e) => setCustomTileUrl(e.target.value)}
              placeholder="输入 XYZ 瓦片 URL..."
              className="ui-glass custom-map-url"
            />
          )}

          <button onClick={() => setActiveModal('local-routing')} title="算路与缓存" className="ui-glass project-action">
            <SlidersHorizontal size={16} /><span className="routing-label">算路与缓存</span>
          </button>
          <button onClick={toggleTheme} title="切换深/浅灰界面亮度" data-testid="theme-toggle"
            aria-label={isDark ? '切换日间模式' : '切换深色模式'} className="ui-glass ui-map-tool theme-toggle">
            {isDark ? <Sun size={19} /> : <Moon size={19} />}
          </button>
        </div>
      </div>

      <div ref={movablePanel} data-map-widget="layers" data-map-toolbar="" className="layer-tools">
        <button ref={layerButton} data-move-handle="" onClick={() => setShowLayerMenu(!showLayerMenu)}
          aria-expanded={showLayerMenu} aria-label="图层叠加控制" title="图层叠加控制" className="ui-glass ui-map-tool">
          <Layers size={18} aria-hidden="true" />
        </button>
        {showLayerMenu && (
          <div className="ui-glass layer-menu island-enter">
            {mode === 'planner' && hasAlternatives && (
              <button type="button" data-testid="toggle-route-alternatives" aria-label={alternativesAction}
                title={alternativesAction} onClick={() => toggleLayer('showRouteAlternatives')}
                className="flex w-full items-center justify-between rounded-md py-1 hover:text-accent">
                {alternativesAction}路线
                {showAlternatives ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            )}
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
            {(terrainActive || basemapId === 'cyclosm') && (
              <label className="flex items-center justify-between cursor-pointer">
                <span>精简等高线</span>
                <input type="checkbox" checked={terrainActive ? terrainContours : showContours}
                  onChange={event => {
                    if (!terrainActive) return toggleLayer('showContours')
                    const visible = event.currentTarget.checked
                    setTerrainContours(visible)
                    try { localStorage.setItem('meridian_terrain_contours', visible ? '1' : '0') } catch {}
                  }} />
              </label>
            )}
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
            <div className="space-y-1.5 border-t border-line pt-2">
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
                className="ui-tool w-full bg-panel hover:bg-hover"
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
                  className="w-full rounded-md border border-line bg-panel px-2 py-1 text-xs"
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

      <MapFullscreen active={mapFullscreen} setActive={setMapFullscreen} onEdgeTools={setEdgeTools} />

      {showLegend && (hasFootprints || hasDrafts) && (
        <div ref={movablePanel} data-map-widget="legend" data-move-handle="" className="ui-glass legend-island absolute z-10 space-y-1 p-2.5 text-[11px]">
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

      <div ref={movablePanel} data-map-widget="notifications" aria-live="polite" className="map-notices absolute right-16 z-20 flex flex-col gap-1.5">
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

      {mode === 'planner' && (
        <section data-map-toolbar="" data-testid="elevation-island" className="ui-glass elevation-island"
          data-open={showElevationDrawer}>
          <div className="flex h-9 items-center gap-2 px-3.5 text-xs">
            <ElevationHeading />
            {showElevationDrawer && <ElevationHeaderBadges />}
            <button onClick={() => short ? setSmallChart(value => !value) : toggleLayer('showElevationDrawer')} aria-expanded={showElevationDrawer}
              className="ui-tool -mr-1.5 ml-auto text-muted">
              {showElevationDrawer ? <>收起 <ChevronDown size={13} /></> : <>展开 <ChevronUp size={13} /></>}
            </button>
          </div>
          {showElevationDrawer && <div className="elevation-body island-enter"><ElevationChart /></div>}
        </section>
      )}
      <Suspense fallback={null}><Modals /></Suspense>
    </main>
  )
}

export default App
