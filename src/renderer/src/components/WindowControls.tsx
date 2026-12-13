import { useEffect, useState } from 'react'
import { Copy, Minus, Square, X } from 'lucide-react'

const EDGE_DWELL_MS = 320

export function WindowControls() {
  const [visible, setVisible] = useState(false)
  const [maximized, setMaximized] = useState(false)
  useEffect(() => window.roadplan.onWindowState?.(setMaximized), [])

  useEffect(() => {
    let timer: number | undefined
    const cancel = () => {
      window.clearTimeout(timer)
      timer = undefined
    }
    const hide = () => {
      cancel()
      setVisible(false)
    }
    const track = (event: PointerEvent) => {
      if (visible) {
        if (event.clientY > 56) timer ??= window.setTimeout(hide, 200)
        else cancel()
      } else if (event.buttons || event.pointerType === 'touch') {
        cancel()
      } else if (event.clientX >= window.innerWidth - 144 && event.clientY <= 32) {
        cancel()
        setVisible(true)
      } else if (event.clientY <= 12) {
        timer ??= window.setTimeout(() => setVisible(true), EDGE_DWELL_MS)
      } else cancel()
    }
    const down = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.window-controls'))) hide()
    }
    window.addEventListener('pointermove', track, true)
    document.documentElement.addEventListener('pointerenter', track)
    window.addEventListener('pointerdown', down, true)
    document.documentElement.addEventListener('pointerleave', hide)
    window.addEventListener('blur', hide)
    return () => {
      cancel()
      window.removeEventListener('pointermove', track, true)
      document.documentElement.removeEventListener('pointerenter', track)
      window.removeEventListener('pointerdown', down, true)
      document.documentElement.removeEventListener('pointerleave', hide)
      window.removeEventListener('blur', hide)
    }
  }, [visible])

  const sizeLabel = maximized ? '还原窗口' : '最大化'
  return <>
    <div className="window-grip" aria-hidden="true" data-map-toolbar="" />
    {visible && <div className="window-controls" role="group" aria-label="窗口控制" data-testid="window-controls">
      <button type="button" title="最小化" aria-label="最小化" data-testid="window-minimize"
        onClick={() => window.roadplan.windowAction?.('minimize')}><Minus size={16} /></button>
      <button type="button" title={sizeLabel} aria-label={sizeLabel} data-testid="window-maximize"
        onClick={() => window.roadplan.windowAction?.('toggle-maximize')}>
        {maximized ? <Copy size={14} /> : <Square size={13} />}
      </button>
      <button type="button" title="关闭窗口" aria-label="关闭窗口" data-testid="window-close"
        onClick={() => window.roadplan.windowAction?.('close')}><X size={16} /></button>
    </div>}
  </>
}
