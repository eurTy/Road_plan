import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Expand, Maximize, Minimize, Pencil } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { movablePanel } from './movable-panel'
import { SearchBox } from './SearchBox'
import './FocusControls.css'

type Mode = 'windowed' | 'native'
type Toggle = (value: boolean) => void
const sideSelector = '.project-tools, .layer-tools, .maplibregl-ctrl-group, .map-fullscreen'

export function MapFullscreen({ active, setActive, onEdgeTools }: { active: boolean; setActive: Toggle; onEdgeTools: Toggle }) {
  const [mode, setMode] = useState<Mode>('native')
  const [keepTrigger, setKeepTrigger] = useState(false)
  const transition = useRef(0)
  useLayoutEffect(() => {
    if (!keepTrigger) return
    const moved = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.map-fullscreen'))) setKeepTrigger(false)
    }
    window.addEventListener('pointermove', moved, true)
    return () => window.removeEventListener('pointermove', moved, true)
  }, [keepTrigger])
  const enter = useCallback((next: Mode, underPointer = false) => {
    const id = ++transition.current
    setKeepTrigger(underPointer)
    setMode(next)
    setActive(true)
    if (next === 'native') {
      void window.roadplan.setMapFullscreen(true).catch(() => false).then(entered => {
        if (!entered && transition.current === id) setMode('windowed')
      })
    }
  }, [setActive])

  const exit = useCallback(() => {
    transition.current++
    setKeepTrigger(false)
    setActive(false)
    if (mode === 'native') void window.roadplan.setMapFullscreen(false).catch(() => {})
  }, [mode, setActive])

  useLayoutEffect(() => {
    if (!active || mode !== 'native') return
    return window.roadplan.onMapFullscreenExit(() => {
      transition.current++
      setActive(false)
    })
  }, [active, mode, setActive])

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey ||
          event.metaKey || event.ctrlKey) return
      const escape = active && event.key === 'Escape'
      if (!escape && event.key.toLowerCase() !== 'f') return
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]')) return
      const state = useAppStore.getState()
      if (state.activeModal !== 'none' || document.querySelector('dialog[open]')) return
      event.preventDefault()
      if (escape && state.isDrawingFreehand) return state.setDrawingFreehand(false)
      if (escape && state.isDrawingPrivacyPolygon) return state.setDrawingPrivacyPolygon(false)
      if (escape && state.pendingInsertLegIndex !== null) return state.setPendingInsertLegIndex(null)
      if (escape || (active && (event.shiftKey || mode === 'native'))) exit()
      else enter(event.shiftKey ? 'windowed' : 'native')
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [active, enter, exit, mode])

  return <>
    <button type="button" ref={movablePanel} data-map-widget="fullscreen" data-testid="map-fullscreen"
      data-map-toolbar={active && keepTrigger ? undefined : ''} data-move-handle={active ? undefined : ''}
      className="map-fullscreen fullscreen-trigger ui-glass ui-map-tool" data-mode={active ? mode : 'normal'}
      aria-label={active ? '进入全屏' : '地图全屏'} aria-keyshortcuts="Shift+F F"
      title={active ? '再点进入全屏（F）' : '单击半全屏（Shift+F），再点全屏（F）'}
      onPointerLeave={() => setKeepTrigger(false)}
      onClick={event => active ? enter('native') : enter('windowed', event.detail > 0)}>
      {active ? <Expand size={17} aria-hidden="true" /> : <Maximize size={17} aria-hidden="true" />}
    </button>
    {active && <FullscreenActions key={mode} exit={exit} onEdgeTools={onEdgeTools}
      expand={mode === 'windowed' ? () => enter('native') : undefined} />}
  </>
}

function FullscreenActions({ exit, expand, onEdgeTools }: { exit: () => void; expand?: () => void; onEdgeTools: Toggle }) {
  const [tray, setTray] = useState<'top' | 'side' | null>(null)
  const side = tray === 'side'
  const windowed = Boolean(expand)
  const toolbar = useRef<HTMLDivElement>(null)
  const engaged = useRef(false)
  const canDraw = useAppStore(s => s.mode === 'planner' && !s.isDrawingPrivacyPolygon && s.pendingInsertLegIndex === null)
  const drawing = useAppStore(s => s.isDrawingFreehand)
  const setDrawing = useAppStore(s => s.setDrawingFreehand)
  const dismiss = useCallback(() => {
    if (engaged.current) useAppStore.getState().clearSearch()
    engaged.current = false
    setTray(null)
  }, [])

  useLayoutEffect(() => {
    if (!side) return
    onEdgeTools(true)
    return () => onEdgeTools(false)
  }, [side, onEdgeTools])

  useLayoutEffect(() => {
    let edgeArmed = true
    let wake: number | undefined
    let retract: number | undefined
    const stopWake = () => { window.clearTimeout(wake); wake = undefined }
    const stay = () => { window.clearTimeout(retract); retract = undefined }
    const leave = () => {
      stopWake()
      if (!side || retract !== undefined) return
      retract = window.setTimeout(() => {
        retract = undefined
        if (engaged.current || document.querySelector('.layer-menu, .basemap-options, [data-moving], .project-tools input:focus, .project-tools select:open')) return
        dismiss()
      }, 1100)
    }
    const reveal = (event: PointerEvent) => {
      const target = event.target as Element
      const right = windowed && event.clientX >= innerWidth - 10 && event.clientY > 12
      if (side) {
        if (right || event.buttons || event.clientY < 90 || target.closest(sideSelector) || toolbar.current?.contains(target)) stay()
        else leave()
        return
      }
      if (right && !event.buttons && !engaged.current && useAppStore.getState().activeModal === 'none') {
        wake ??= window.setTimeout(() => setTray('side'), 120)
      } else stopWake()
      if (event.clientY > 24) edgeArmed = true
      if (event.clientY <= 12 && edgeArmed) {
        edgeArmed = false
        if (!event.buttons && useAppStore.getState().activeModal === 'none') setTray('top')
      } else if (event.clientY > 68 && !engaged.current && toolbar.current && !toolbar.current.contains(event.target as Node)) {
        setTray(null)
      }
    }
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || !engaged.current) return
      event.preventDefault()
      event.stopPropagation()
      dismiss()
    }
    const outside = (event: MouseEvent) => {
      stopWake()
      if (!toolbar.current || toolbar.current.contains(event.target as Node)) return
      if (event.target instanceof Element && event.target.closest('[data-search-marker]')) return
      if (side && event.target instanceof Element && event.target.closest(sideSelector)) {
        stay()
        return
      }
      if (engaged.current && event.target instanceof HTMLCanvasElement) {
        // A click to dismiss search must not also add a waypoint.
        event.preventDefault()
        event.stopPropagation()
      }
      dismiss()
    }
    window.addEventListener('pointermove', reveal, true)
    window.addEventListener('pointerdown', stopWake, true)
    document.documentElement.addEventListener('pointerleave', leave)
    window.addEventListener('blur', dismiss)
    window.addEventListener('keydown', cancel, true)
    window.addEventListener('click', outside, true)
    return () => {
      stopWake()
      stay()
      window.removeEventListener('pointermove', reveal, true)
      window.removeEventListener('pointerdown', stopWake, true)
      document.documentElement.removeEventListener('pointerleave', leave)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('keydown', cancel, true)
      window.removeEventListener('click', outside, true)
    }
  }, [dismiss, side, windowed])

  if (!tray) return null
  return <div ref={toolbar} className="fullscreen-actions" role="group" aria-label="全屏操作"
    onFocusCapture={e => { if (e.target.closest('.search-island')) engaged.current = true }}
    onPointerDownCapture={e => { if ((e.target as Element).closest('.search-island')) engaged.current = true }}>
    <SearchBox onDismiss={dismiss} />
    <div className="ui-glass fullscreen-tools">
      {canDraw && <button type="button" className="ui-tool" aria-pressed={drawing} onClick={() => {
        setDrawing(!drawing)
        dismiss()
      }} title="手动模式，逐点连线，双击结束">
        <Pencil size={15} aria-hidden="true" />{drawing ? '取消手动模式' : '手动模式'}
      </button>}
      {expand && !side && <button type="button" className="ui-tool" data-testid="map-native" aria-label="进入全屏"
        title="进入全屏（F）" aria-keyshortcuts="F" onClick={() => { dismiss(); expand() }}>
        <Expand size={15} aria-hidden="true" />全屏
      </button>}
      <button type="button" className="ui-tool" data-testid="map-fullscreen-exit" aria-label="退出地图全屏" aria-keyshortcuts="Escape" onClick={exit}>
        <Minimize size={15} aria-hidden="true" />退出全屏<kbd>Esc</kbd>
      </button>
    </div>
  </div>
}
