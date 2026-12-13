import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Check, Globe } from 'lucide-react'
import { BASEMAPS } from '@shared/opacity'
import type { BasemapId } from '@shared/types'

const choices = Object.values(BASEMAPS)

export function BasemapPicker({ value, onChange }: { value: BasemapId; onChange: (id: BasemapId) => void }) {
  const listId = useId()
  const select = useRef<HTMLSelectElement>(null)
  const [active, setActive] = useState<number | null>(null)
  const open = active !== null
  const selected = choices.findIndex(item => item.id === value)
  const name = BASEMAPS[value].name

  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!select.current?.parentElement?.contains(e.target as Node)) setActive(null)
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [open])

  useLayoutEffect(() => {
    if (active !== null) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' })
  }, [active, listId])

  function choose(id: BasemapId) {
    setActive(null)
    if (id !== value) onChange(id)
  }

  function keyDown(event: KeyboardEvent<HTMLSelectElement>) {
    if (event.nativeEvent.isComposing) return
    const index = active ?? selected
    switch (event.key) {
      case 'Tab': setActive(null); return
      case 'Escape':
        if (!open) return
        setActive(null)
        break
      case 'F4': setActive(open ? null : selected); break
      case 'Home': setActive(0); break
      case 'End': setActive(choices.length - 1); break
      case 'ArrowUp': setActive(event.altKey ? null : Math.max(0, index - 1)); break
      case 'ArrowDown': setActive(event.altKey ? selected : Math.min(choices.length - 1, index + 1)); break
      case ' ':
      case 'Enter':
        if (open) choose(choices[index].id)
        else setActive(selected)
        break
      default: if (!open || event.key.length !== 1) return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div className="ui-glass project-action basemap-tool" title={name}>
      <Globe size={16} aria-hidden="true" />
      <span className="truncate">{value === 'osm' ? 'OSM 标准地图' : name.split(' (')[0]}</span>
      <select ref={select} aria-label="底图" value={value} title={name} aria-expanded={open}
        aria-controls={open ? listId : undefined} aria-activedescendant={open ? `${listId}-${active}` : undefined}
        onMouseDown={e => { e.preventDefault(); e.currentTarget.focus({ preventScroll: true }) }}
        onClick={() => setActive(open ? null : selected)}
        onBlur={() => setActive(null)} onKeyDown={keyDown} onChange={e => choose(e.target.value as BasemapId)}>
        {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      {open && (
        <div id={listId} role="listbox" aria-label="选择底图" className="ui-glass basemap-options"
          onMouseDown={e => e.preventDefault()}>
          {choices.map((item, index) => (
            <button key={item.id} id={`${listId}-${index}`} type="button" role="option" tabIndex={-1}
              aria-selected={item.id === value} data-active={active === index} title={item.name}
              onPointerMove={() => setActive(index)}
              onClick={() => { choose(item.id); select.current?.blur() }}>
              <span>{item.name}</span>
              {item.id === value && <Check size={15} aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
