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

const SOURCE_LABELS: Record<SearchPlaceResult['source'], string> = {
  coordinate: '坐标',
  amap: '高德',
  nominatim: 'OSM',
  photon: 'Photon'
}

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
    const onDocMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setShowDropdown(false)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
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
    <div ref={containerRef} className="absolute top-3 left-36 z-20 w-80 sm:w-96 flex flex-col gap-1.5 text-xs">
      {/* Search Input Bar */}
      <form
        onSubmit={(e) => void handleSearch(e)}
        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#262729]/95 backdrop-blur border border-neutral-700 shadow-lg"
      >
        {searching ? (
          <Loader2 className="w-3.5 h-3.5 text-sky-400 animate-spin shrink-0" />
        ) : (
          <Search className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
        )}
        <input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setShowDropdown(true)
          }}
          onFocus={() => setShowDropdown(true)}
          placeholder="搜索地址 / 地标 / 经纬度 (点击查看历史)..."
          className="flex-1 min-w-0 bg-transparent text-neutral-100 placeholder-neutral-400 focus:outline-none text-xs"
        />
        {(query || searchResults.length > 0) && (
          <button
            type="button"
            onClick={handleClear}
            title="清除搜索标记"
            className="text-slate-400 hover:text-white p-0.5"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        <button
          type="button"
          onClick={() => setShowSettings(!showSettings)}
          title="高德 Web 服务设置（地点搜索和骑行复核）"
          className={`p-1 rounded transition ${
            amapKey ? 'text-emerald-400 bg-emerald-950/60' : 'text-slate-400 hover:text-white'
          }`}
        >
          <Settings className="w-3.5 h-3.5" />
        </button>
        <button
          type="submit"
          disabled={searching || !query.trim()}
          className="px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-500 text-white font-medium disabled:opacity-40"
        >
          搜索
        </button>
      </form>

      {/* Optional Amap Key Settings */}
      {showSettings && (
        <div className="p-2.5 rounded-lg bg-[#262729]/95 backdrop-blur border border-neutral-700 shadow-xl space-y-1.5">
          <div className="text-[11px] font-medium text-neutral-300">
            高德 Web 服务 Key · 地点搜索与国内骑行复核
          </div>
          <input
            type="password"
            autoComplete="off"
            aria-label="高德 Web 服务 Key"
            value={amapKey}
            onChange={(e) => setAmapKey(e.target.value)}
            placeholder="输入 Key，重算后自动核对存疑路段"
            className="w-full bg-neutral-900 border border-neutral-700 rounded px-2 py-1 text-[11px] text-neutral-200 focus:outline-none focus:border-sky-500"
          />
        </div>
      )}

      {/* Selected Place Action Bar */}
      {selectedPlace && (
        <div className="p-2.5 rounded-lg bg-[#262729]/95 backdrop-blur border border-amber-500/60 shadow-xl space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="font-semibold text-amber-300 flex items-center gap-1 truncate">
                <MapPin className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{selectedPlace.name}</span>
              </div>
              <div className="text-[10px] text-neutral-400 truncate mt-0.5">{selectedPlace.displayName}</div>
              <div className="text-[10px] text-neutral-500 tabular-nums mt-0.5">
                WGS-84: {selectedPlace.lat.toFixed(5)}, {selectedPlace.lon.toFixed(5)}
              </div>
            </div>
            <button
              onClick={clearSearch}
              title="清除搜索标记"
              className="text-neutral-400 hover:text-white p-0.5 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <button
              onClick={() => {
                addSearchHistory(selectedPlace.name, selectedPlace)
                void setStartWaypoint(selectedPlace.lon, selectedPlace.lat, selectedPlace.name)
                pushToast(`已将「${selectedPlace.name}」设为起点`, 'success')
              }}
              className="py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium flex items-center justify-center gap-1"
            >
              <Navigation className="w-3 h-3" /> 设为起点
            </button>
            <button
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
              className="py-1 rounded bg-blue-600 hover:bg-blue-500 text-white font-medium flex items-center justify-center gap-1"
            >
              <Plus className="w-3 h-3" />
              {pendingInsertLegIndex !== null ? `插入第${pendingInsertLegIndex + 1}段` : '加途经点'}
            </button>
            <button
              onClick={() => {
                addSearchHistory(selectedPlace.name, selectedPlace)
                void setEndWaypoint(selectedPlace.lon, selectedPlace.lat, selectedPlace.name)
                pushToast(`已将「${selectedPlace.name}」设为终点`, 'success')
              }}
              className="py-1 rounded bg-rose-600 hover:bg-rose-500 text-white font-medium flex items-center justify-center gap-1"
            >
              <MapPin className="w-3 h-3" /> 设为终点
            </button>
          </div>
        </div>
      )}

      {/* Search Results Dropdown */}
      {showDropdown && searchResults.length > 0 && (
        <div className="max-h-60 overflow-y-auto rounded-lg bg-[#262729]/95 backdrop-blur border border-neutral-700 shadow-xl divide-y divide-neutral-700/70">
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
                className={`px-2.5 py-2 cursor-pointer flex items-start gap-2 transition ${
                  isSelected ? 'bg-sky-950/60' : 'hover:bg-neutral-700/60'
                }`}
              >
                <span
                  className={`w-4 h-4 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 mt-0.5 ${
                    isSelected ? 'bg-amber-500 text-neutral-950' : 'bg-sky-600 text-white'
                  }`}
                >
                  {idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-medium text-neutral-200 truncate">{res.name}</span>
                    <span className="text-[10px] px-1 rounded bg-neutral-700 text-neutral-300 shrink-0">
                      {SOURCE_LABELS[res.source]}
                    </span>
                  </div>
                  <div className="text-[10px] text-neutral-400 truncate">{res.displayName}</div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Search History Dropdown (shown when focused/slid down and no active search results) */}
      {showDropdown && searchResults.length === 0 && filteredHistory.length > 0 && (
        <div className="max-h-60 overflow-y-auto rounded-lg bg-[#262729]/95 backdrop-blur border border-neutral-700 shadow-xl">
          <div className="px-2.5 py-1.5 border-b border-neutral-700/80 flex items-center justify-between text-[11px] text-neutral-400">
            <span className="flex items-center gap-1 font-medium">
              <Clock className="w-3 h-3" /> 搜索历史 ({filteredHistory.length})
            </span>
            <button
              type="button"
              onClick={clearSearchHistory}
              className="flex items-center gap-0.5 text-neutral-400 hover:text-rose-400"
            >
              <Trash2 className="w-3 h-3" /> 清空历史
            </button>
          </div>
          <div className="divide-y divide-neutral-700/70">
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
                className="px-2.5 py-2 cursor-pointer hover:bg-neutral-700/60 flex items-start justify-between gap-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-neutral-200 truncate flex items-center gap-1.5">
                    <Clock className="w-3 h-3 text-neutral-500 shrink-0" />
                    <span className="truncate">{item.place?.name || item.query}</span>
                  </div>
                  {item.place?.displayName && (
                    <div className="text-[10px] text-neutral-400 truncate pl-4">{item.place.displayName}</div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    removeSearchHistoryItem(item.id)
                  }}
                  title="删除该条历史"
                  className="text-neutral-500 hover:text-rose-400 p-0.5 shrink-0"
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
