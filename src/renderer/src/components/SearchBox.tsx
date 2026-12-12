/**
 * @file src/renderer/src/components/SearchBox.tsx
 * @description 顶部多功能地名与坐标检索框。
 * 支持输入地名/经纬度坐标、检索历史记录管理、高德 Key 配置，以及一键设为起点、途经点或插入指定分段。
 */
import React, { useEffect, useRef, useState } from 'react'
import { Clock, Loader2, MapPin, Navigation, Plus, Search, Settings, Trash2, X } from 'lucide-react'
import { gcj02ToWgs84Coord, wgs84ToGcj02Coord } from '@shared/coords'
import type { SearchPlaceResult } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { movablePanel } from './movable-panel'

const SOURCE_LABELS: Record<SearchPlaceResult['source'], string> = {
  coordinate: '坐标',
  amap: '高德',
  nominatim: 'OSM',
  photon: 'Photon'
}

const placeActionClass = 'flex h-7 items-center justify-center gap-1 rounded-md bg-white/[0.07] hover:bg-white/15'

export const SearchBox: React.FC = () => {
  const searchResults = useAppStore((s) => s.searchResults)
  const selectedSearchId = useAppStore((s) => s.selectedSearchId)
  const amapKey = useAppStore((s) => s.amapKey)
  const basemapId = useAppStore((s) => s.basemapId)
  const searchHistory = useAppStore((s) => s.searchHistory)
  const pendingInsertLegIndex = useAppStore((s) => s.pendingInsertLegIndex)
  const getActiveBasemap = useAppStore((s) => s.getActiveBasemap)

  const setSearchResults = useAppStore((s) => s.setSearchResults)
  const setSelectedSearchId = useAppStore((s) => s.setSelectedSearchId)
  const clearSearch = useAppStore((s) => s.clearSearch)
  const setAmapKey = useAppStore((s) => s.setAmapKey)
  const addSearchHistory = useAppStore((s) => s.addSearchHistory)
  const removeSearchHistoryItem = useAppStore((s) => s.removeSearchHistoryItem)
  const clearSearchHistory = useAppStore((s) => s.clearSearchHistory)
  const setStartWaypoint = useAppStore((s) => s.setStartWaypoint)
  const insertViaWaypoint = useAppStore((s) => s.insertViaWaypoint)
  const insertWaypointAtLeg = useAppStore((s) => s.insertWaypointAtLeg)
  const setEndWaypoint = useAppStore((s) => s.setEndWaypoint)
  const pushToast = useAppStore((s) => s.pushToast)

  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showDropdown, setShowDropdown] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const selectedPlace = searchResults.find((r) => r.id === selectedSearchId) ?? null

  // Close dropdown when clicking outside SearchBox
  useEffect(() => {
    const release = movablePanel(containerRef.current)
    const onDocMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setShowDropdown(false)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => {
      release?.()
      document.removeEventListener('mousedown', onDocMouseDown)
    }
  }, [])

  const flyToPlace = (place: SearchPlaceResult) => {
    const map = (
      window as unknown as {
        __roadplanMap?: {
          flyTo: (opts: { center: [number, number]; zoom: number; duration: number }) => void
        }
      }
    ).__roadplanMap
    if (!map) return
    const crs = getActiveBasemap().crs
    const disp = crs === 'GCJ02' ? wgs84ToGcj02Coord([place.lon, place.lat]) : [place.lon, place.lat]
    map.flyTo({ center: [disp[0], disp[1]], zoom: 14, duration: 700 })
  }

  const runSearchQuery = async (rawQuery: string) => {
    const q = rawQuery.trim()
    if (!q) return
    setSearching(true)
    setShowDropdown(true)
    try {
      const map = (
        window as unknown as {
          __roadplanMap?: {
            getCenter: () => { lng: number; lat: number }
            getBounds: () => {
              getWest: () => number
              getSouth: () => number
              getEast: () => number
              getNorth: () => number
            }
          }
        }
      ).__roadplanMap

      let center: [number, number] | undefined
      let bbox: [number, number, number, number] | undefined
      if (map) {
        const crs = getActiveBasemap().crs
        const c = map.getCenter()
        const b = map.getBounds()
        const rawCenter: [number, number] = [c.lng, c.lat]
        const wgsCenter = crs === 'GCJ02' ? gcj02ToWgs84Coord(rawCenter) : rawCenter
        center = [wgsCenter[0], wgsCenter[1]]
        bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]
      }

      const results = await window.roadplan.searchPlace(q, {
        center,
        bbox,
        limit: 8,
        amapKey: amapKey.trim() || undefined
      })
      setSearchResults(results)
      if (results.length === 0) {
        pushToast('未找到匹配地址，可尝试输入城市+地名或直接粘贴经纬度', 'warning')
      } else {
        addSearchHistory(q, results[0])
        flyToPlace(results[0])
      }
    } catch (err) {
      pushToast(`地址搜索失败: ${(err as Error).message}`, 'error')
    } finally {
      setSearching(false)
    }
  }

  const handleSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    await runSearchQuery(query)
  }

  const handleClear = () => {
    setQuery('')
    clearSearch()
    setShowDropdown(false)
  }

  const filteredHistory = query.trim()
    ? searchHistory.filter(
        (h) =>
          h.query.toLowerCase().includes(query.trim().toLowerCase()) ||
          h.place?.name.toLowerCase().includes(query.trim().toLowerCase())
      )
    : searchHistory

  // Keep basemapId reactive for flyToPlace
  void basemapId

  return (
    <div
      ref={containerRef}
      data-map-toolbar=""
      data-map-widget="search"
      className="absolute top-3 left-[60px] right-16 z-20 flex max-h-[calc(100%-24px)] max-w-[420px] flex-col gap-1.5 text-xs text-ink max-md:left-3"
    >
      {/* Search Input Bar */}
      <form
        onSubmit={(e) => void handleSearch(e)}
        className="ui-glass flex h-9 shrink-0 items-center gap-1 pr-1 focus-within:ring-1 focus-within:ring-white/25"
      >
        <span data-move-handle="" title="拖动搜索栏" className="grid h-full w-8 shrink-0 place-items-center pl-1 text-muted">
          {searching ? <Loader2 className="size-4 animate-spin" /> : <Search className="size-4" />}
        </span>
        <input
          data-move-handle={query ? undefined : ''}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setShowDropdown(true)
          }}
          onFocus={() => setShowDropdown(true)}
          aria-label="搜索地址、地标或经纬度"
          placeholder="搜索地址、地标或经纬度"
          className="h-full min-w-0 flex-1 bg-transparent px-1 text-ink placeholder:text-muted focus:outline-none"
        />
        {(query || searchResults.length > 0) && (
          <button
            type="button"
            onClick={handleClear}
            title="清除搜索标记"
            className="ui-icon-btn"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        <button
          type="button"
          onClick={() => setShowSettings(!showSettings)}
          title="高德 Web 服务设置（地点搜索和骑行复核）"
          aria-expanded={showSettings}
          className={`ui-icon-btn ${showSettings ? 'bg-hover text-ink' : ''}`}
        >
          <Settings className={`size-3.5 ${amapKey ? 'text-ink' : ''}`} />
        </button>
        <button
          type="submit"
          disabled={searching || !query.trim()}
          className="ui-key h-[26px] shrink-0 rounded-md bg-white/10 px-2.5 font-medium hover:bg-white/15 disabled:bg-white/5 disabled:text-muted"
        >
          搜索
        </button>
      </form>

      {/* Optional Amap Key Settings */}
      {showSettings && (
        <div className="ui-glass shrink-0 space-y-2 p-3">
          <div data-move-handle="" className="text-[11px] font-medium">
            高德 Web 服务 Key · 地点搜索与国内骑行复核
          </div>
          <input
            type="password"
            autoComplete="off"
            aria-label="高德 Web 服务 Key"
            value={amapKey}
            onChange={(e) => setAmapKey(e.target.value)}
            placeholder="输入 Key，重算后自动核对存疑路段"
            className="h-8 w-full rounded-md border border-white/15 bg-black/20 px-2 text-ink placeholder:text-muted focus:border-white/30 focus:outline-none"
          />
        </div>
      )}

      {/* Selected Place Action Bar */}
      {selectedPlace && (
        <div className="ui-glass shrink-0 space-y-2.5 p-3">
          <div data-move-handle="" className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-semibold">
                <MapPin className="w-3.5 h-3.5 shrink-0" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{selectedPlace.name}</span>
              </div>
              <div className="mt-0.5 text-[11px] text-muted [overflow-wrap:anywhere]">{selectedPlace.displayName}</div>
              <div className="mt-0.5 text-[11px] tabular-nums text-muted">
                WGS-84 · {selectedPlace.lat.toFixed(5)}, {selectedPlace.lon.toFixed(5)}
              </div>
            </div>
            <button
              onClick={clearSearch}
              title="清除搜索标记"
              className="ui-icon-btn"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <button
              className={placeActionClass}
              onClick={() => {
                addSearchHistory(selectedPlace.name, selectedPlace)
                void setStartWaypoint(selectedPlace.lon, selectedPlace.lat, selectedPlace.name)
                pushToast(`已将「${selectedPlace.name}」设为起点`, 'success')
              }}
            >
              <Navigation className="w-3 h-3" /> 设为起点
            </button>
            <button
              className={placeActionClass}
              onClick={() => {
                addSearchHistory(selectedPlace.name, selectedPlace)
                if (pendingInsertLegIndex !== null) {
                  void insertWaypointAtLeg(
                    pendingInsertLegIndex,
                    selectedPlace.lon,
                    selectedPlace.lat,
                    selectedPlace.name
                  )
                  pushToast(`已将「${selectedPlace.name}」插入第 ${pendingInsertLegIndex + 1} 段`, 'success')
                } else {
                  void insertViaWaypoint(selectedPlace.lon, selectedPlace.lat, selectedPlace.name)
                  pushToast(`已添加途经点「${selectedPlace.name}」`, 'success')
                }
              }}
            >
              <Plus className="w-3 h-3" />
              {pendingInsertLegIndex !== null ? `插入第${pendingInsertLegIndex + 1}段` : '加途经点'}
            </button>
            <button
              className={placeActionClass}
              onClick={() => {
                addSearchHistory(selectedPlace.name, selectedPlace)
                void setEndWaypoint(selectedPlace.lon, selectedPlace.lat, selectedPlace.name)
                pushToast(`已将「${selectedPlace.name}」设为终点`, 'success')
              }}
            >
              <MapPin className="w-3 h-3" /> 设为终点
            </button>
          </div>
        </div>
      )}

      {/* Search Results Dropdown */}
      {showDropdown && searchResults.length > 0 && (
        <div className="ui-glass min-h-0 max-h-60 divide-y divide-white/[0.07] overflow-y-auto">
          {searchResults.map((res, idx) => {
            const isSelected = res.id === selectedSearchId
            return (
              <div
                key={res.id}
                onClick={() => {
                  setSelectedSearchId(res.id)
                  addSearchHistory(res.name, res)
                  flyToPlace(res)
                }}
                className={`flex cursor-pointer items-start gap-2.5 px-3 py-2 transition-colors ${
                  isSelected ? 'bg-white/10' : 'hover:bg-hover'
                }`}
              >
                <span
                  className={`mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded text-[11px] font-medium tabular-nums ${
                    isSelected ? 'bg-ink text-workspace' : 'bg-white/10 text-ink'
                  }`}
                >
                  {idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1">
                    <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{res.name}</span>
                    <span className="shrink-0 rounded bg-white/[0.07] px-1 text-[10px] text-muted">
                      {SOURCE_LABELS[res.source]}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-muted [overflow-wrap:anywhere]">{res.displayName}</div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Search History Dropdown (shown when focused/slid down and no active search results) */}
      {showDropdown && searchResults.length === 0 && filteredHistory.length > 0 && (
        <div className="ui-glass min-h-0 max-h-60 overflow-y-auto">
          <div className="flex items-center justify-between border-b border-white/[0.07] px-3 py-2 text-[11px] text-muted">
            <span className="flex items-center gap-1 font-medium">
              <Clock className="w-3 h-3" /> 搜索历史 ({filteredHistory.length})
            </span>
            <button
              type="button"
              onClick={clearSearchHistory}
              className="flex items-center gap-1 hover:text-ink"
            >
              <Trash2 className="w-3 h-3" /> 清空历史
            </button>
          </div>
          <div className="divide-y divide-white/[0.07]">
            {filteredHistory.map((item) => (
              <div
                key={item.id}
                onClick={() => {
                  if (item.place) {
                    setQuery(item.place.name)
                    setSearchResults([item.place])
                    setSelectedSearchId(item.place.id)
                    flyToPlace(item.place)
                  } else {
                    setQuery(item.query)
                    void runSearchQuery(item.query)
                  }
                }}
                className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 hover:bg-hover"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 truncate font-medium">
                    <Clock className="size-3 shrink-0 text-muted" />
                    <span className="truncate">{item.place?.name || item.query}</span>
                  </div>
                  {item.place?.displayName && (
                    <div className="mt-0.5 truncate pl-[18px] text-[11px] text-muted">{item.place.displayName}</div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    removeSearchHistoryItem(item.id)
                  }}
                  title="删除该条历史"
                  className="ui-icon-btn"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
