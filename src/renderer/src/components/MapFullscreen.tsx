import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { Maximize, Minimize, Pencil } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { movablePanel } from './movable-panel'

export function MapFullscreen({ active, setActive }: { active: boolean; setActive: (v: boolean) => void }) {
  const toggle = useCallback(() => {
    setActive(!active)
    const root = document.documentElement
    if (active) {
      if (document.fullscreenElement === root) void document.exitFullscreen().catch(() => {})
    } else if (document.fullscreenEnabled && !document.fullscreenElement && !document.hidden) {
      // Keep the map-only layout even if the window manager denies native fullscreen.
      void root.requestFullscreen().catch(() => {})
    }
  }, [active, setActive])

  useEffect(() => {
    const syncExit = () => { if (!document.fullscreenElement) setActive(false) }
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey ||
          event.metaKey || event.ctrlKey || event.shiftKey) return
      const escape = active && event.key === 'Escape'
      if (!escape && event.key.toLowerCase() !== 'f') return
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]')) return
      const state = useAppStore.getState()
      if (state.activeModal !== 'none' || document.querySelector('dialog[open]')) return
      event.preventDefault()
      if (escape && state.isDrawingFreehand) return state.setDrawingFreehand(false)
      if (escape && state.isDrawingPrivacyPolygon) return state.setDrawingPrivacyPolygon(false)
      if (escape && state.pendingInsertLegIndex !== null) return state.setPendingInsertLegIndex(null)
      toggle()
    }
    document.addEventListener('fullscreenchange', syncExit)
    window.addEventListener('keydown', shortcut)
    return () => {
      document.removeEventListener('fullscreenchange', syncExit)
      window.removeEventListener('keydown', shortcut)
    }
  }, [active, setActive, toggle])

  return <>
    <button type="button" ref={movablePanel} data-map-widget="fullscreen" data-map-toolbar="" data-move-handle=""
      className="ui-glass ui-map-tool map-fullscreen" data-testid="map-fullscreen" aria-label="地图全屏"
      aria-keyshortcuts="F" title="地图全屏（F）· 按 Esc 或移至顶部中央退出" onClick={toggle}>
      <Maximize size={17} aria-hidden="true" />
    </button>
    {active && <FullscreenActions exit={toggle} />}
  </>
}

function FullscreenActions({ exit }: { exit: () => void }) {
  const [visible, setVisible] = useState(false)
  const canDraw = useAppStore(s => s.mode === 'planner' && !s.isDrawingPrivacyPolygon && s.pendingInsertLegIndex === null)
  const drawing = useAppStore(s => s.isDrawingFreehand)
  const setDrawing = useAppStore(s => s.setDrawingFreehand)
  useLayoutEffect(() => {
    // Observe the edge without an invisible hitbox over the map.
    const reveal = (event: PointerEvent) => {
      if (event.buttons) return
      const near = Math.abs(event.clientX - window.innerWidth / 2) < 140
      if (near && event.clientY <= 16) setVisible(true)
      else if (!near || event.clientY > 64) setVisible(false)
    }
    window.addEventListener('pointermove', reveal, true)
    return () => window.removeEventListener('pointermove', reveal, true)
  }, [])

  if (!visible) return null
  return <div className="ui-glass fullscreen-actions" role="group" aria-label="全屏操作">
    {canDraw && <button type="button" className="ui-tool" aria-pressed={drawing} onClick={() => {
      setDrawing(!drawing)
      setVisible(false)
    }} title="手绘折线，双击结束">
      <Pencil size={15} aria-hidden="true" />{drawing ? '取消手绘' : '手绘'}
    </button>}
    <button type="button" className="ui-tool" data-testid="map-fullscreen-exit" aria-label="退出地图全屏" aria-keyshortcuts="Escape F" onClick={exit}>
      <Minimize size={15} aria-hidden="true" />退出全屏<kbd>Esc</kbd>
    </button>
  </div>
}
