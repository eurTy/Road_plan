/**
 * @file src/main/routing/overpass-service.ts
 * @description OSM Overpass API 平行道路与辅路候选查询服务。
 * 用于在足迹核验模式下抓取指定边界框内的道路要素及其 `highway`、`oneway`、`layer` 属性。
 */
import type { PrivacyZone, RoadCandidate, RoadRole } from '../../shared/types'
import { canRequestBounds } from '../../shared/geo'
import { fetchWithProxy, onlineNetworkAvailable } from './net-fetch'

const OVERPASS_URL = 'https://overpass-api.de/api/interpreter'

interface OverpassElement {
  type: 'node' | 'way'
  id: number
  lat?: number
  lon?: number
  nodes?: number[]
  tags?: Record<string, string>
}

export async function fetchParallelRoadCandidates(
  bbox: [number, number, number, number], zones: PrivacyZone[] | null
): Promise<RoadCandidate[]> {
  if (process.argv.includes('--offline-routing') || !onlineNetworkAvailable()) {
    throw new Error('离线时无法查询附近道路')
  }
  if (!canRequestBounds(bbox, zones)) throw new Error('当前视野受隐私保护，未查询附近道路')
  const [minLon, minLat, maxLon, maxLat] = bbox
  const query = `
    [out:json][timeout:15];
    (
      way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|service|cycleway|path|track)$"](${minLat},${minLon},${maxLat},${maxLon});
    );
    (._;>;);
    out body;
  `

  const res = await fetchWithProxy(OVERPASS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `data=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(16000)
  })
  if (!res.ok) {
    throw new Error(`Overpass 查询失败 (${res.status})`)
  }
  const data = (await res.json()) as { elements: OverpassElement[] }

  const nodeMap = new Map<number, [number, number]>()
  for (const el of data.elements) {
    if (el.type === 'node' && typeof el.lon === 'number' && typeof el.lat === 'number') {
      nodeMap.set(el.id, [el.lon, el.lat])
    }
  }

  const candidates: RoadCandidate[] = []
  for (const el of data.elements) {
    if (el.type !== 'way' || !el.nodes) continue
    const coords: [number, number][] = []
    for (const nid of el.nodes) {
      const pt = nodeMap.get(nid)
      if (pt) coords.push(pt)
    }
    if (coords.length < 2) continue

    const tags = el.tags ?? {}
    const hw = tags.highway ?? 'unknown'
    let role: RoadRole = 'unknown'
    if (hw === 'cycleway' || tags.cycleway === 'track') role = 'cycleway'
    else if (hw === 'service') role = 'frontage'
    else if (['motorway', 'trunk', 'primary', 'secondary'].includes(hw)) role = 'main'
    else if (['path', 'track'].includes(hw)) role = 'trail'

    candidates.push({
      osmId: `way/${el.id}`,
      name: tags.name ?? tags.ref ?? hw,
      highway: hw,
      role,
      oneway: tags.oneway ?? 'no',
      layer: Number(tags.layer ?? 0) || 0,
      bridge: tags.bridge === 'yes' || tags.bridge === 'viaduct',
      tunnel: tags.tunnel === 'yes',
      coordinates: coords
    })
  }

  return candidates
}
