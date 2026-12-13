import type { WaypointPlace } from './types'

const regionNames = new Map([
  ['内蒙古自治区', '内蒙古'], ['广西壮族自治区', '广西'], ['西藏自治区', '西藏'],
  ['宁夏回族自治区', '宁夏'], ['新疆维吾尔自治区', '新疆'],
  ['香港特别行政区', '香港'], ['香港特別行政區', '香港'],
  ['澳门特别行政区', '澳门'], ['澳門特別行政區', '澳门'], ['澳門', '澳门']
])

function shortName(value: string) {
  const local = value.trim().replace(/(?<=\p{Script=Han})(?:\s+|\s*[/／(（]\s*)\p{Script=Latin}[\p{Script=Latin}\p{M}\s.'’,-]*[)）]?$/u, '')
  return regionNames.get(local) ?? local
}

export function placeFromLevels(parts: string[]): WaypointPlace | null {
  const levels = [...new Set(parts.map(shortName).filter(Boolean))]
  if (/^(中国|中國|中华人民共和国|中華人民共和國|China)$/i.test(levels[0]) &&
      (levels[1] === '香港' || levels[1] === '澳门')) levels.shift()
  const title = levels.pop()
  if (!title) return null
  const subtitle = levels.length < 2 ? levels.join('') : levels[0] + ' · ' + levels.slice(1).join(' ')
  return { title, subtitle }
}

export function normalizeWaypointPlace(place: WaypointPlace): WaypointPlace {
  if (!/\p{Script=Han}/u.test(place.title + place.subtitle)) return place
  const parents = (place.subtitle || '').split(/\s+·\s+|\s+(?=\p{Script=Han})/u)
  return placeFromLevels([...parents, place.title]) ?? place
}
