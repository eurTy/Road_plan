import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { administrativePlace, ReverseGeocoder } from '../main/routing/reverse-geocoder'
import * as net from '../main/routing/net-fetch'
import { wgs84ToGcj02Coord } from '../shared/coords'
import type { PrivacyZone } from '../shared/types'
import { normalizeWaypointPlace } from '../shared/waypoint-place'

type Point = [number, number]
const cn: Point = [118.34456, 35.08632]
const abroad: Point = [2.29447, 48.8583]
const district = { province: '山东省', city: '临沂市', district: '兰山区' }
const area = { title: '兰山街道', subtitle: '山东 · 临沂 兰山区' }
const photon = () => Response.json({ features: [{ properties: { state: 'Île-de-France', city: 'Paris', district: 'Gros-Caillou' } }] })
const circle = { shapeType: 'circle', coordinates: [cn], radiusM: 30, enabled: true } as PrivacyZone

describe('administrative hierarchy', () => {
  it.each([
    ['内蒙古自治区', '内蒙古'], ['广西壮族自治区', '广西'], ['西藏自治区', '西藏'],
    ['宁夏回族自治区', '宁夏'], ['新疆维吾尔自治区', '新疆'],
    ['香港特别行政区', '香港'], ['澳门特别行政区', '澳门']
  ])('shortens %s and deduplicates repeated administrative levels', (province, short) => {
    expect(administrativePlace({ province, city: province, district: '城区' }))
      .toEqual({ title: '城区', subtitle: short })
  })
  it('uses the same Hong Kong hierarchy for Photon and Nominatim', () => {
    const expected = { title: '客家圍', subtitle: '香港 · 北區' }
    expect(administrativePlace({
      country: '中国', city: '香港 Hong Kong', district: '北區 North District',
      osm_value: 'village', name: '客家圍 Hak Ka Wai'
    })).toEqual(expected)
    expect(administrativePlace({
      state: '香港特別行政區 Hong Kong', city: '香港', county: '北區 North District', village: '客家圍 Hak Ka Wai'
    })).toEqual(expected)
    expect(administrativePlace({
      country: '中国', city: '香港 Hong Kong', district: '北區 North District'
    })).toEqual({ title: '北區', subtitle: '香港' })
  })
  it('keeps Chinese place names in Macao and strips Portuguese suffixes', () => {
    expect(administrativePlace({
      country: '中國', city: '澳門特別行政區 / Região Administrativa Especial de Macau',
      district: '花地瑪堂區 Nossa Senhora de Fátima', suburb: '青洲 (Ilha Verde)'
    })).toEqual({ title: '青洲', subtitle: '澳门 · 花地瑪堂區' })
  })
  it('preserves overseas names and unrelated country information', () => {
    const foreign = { title: 'Saint-Germain-des-Prés', subtitle: 'Île-de-France · Paris' }
    expect(administrativePlace({ state: 'Île-de-France', city: 'Paris', suburb: 'Saint-Germain-des-Prés' })).toEqual(foreign)
    expect(normalizeWaypointPlace(foreign)).toEqual(foreign)
    expect(administrativePlace({ country: '中国', city: '深圳市', district: '罗湖区' }))
      .toEqual({ title: '罗湖区', subtitle: '中国 · 深圳' })
  })
  it('normalizes saved roadbook displays without altering the stored labels', () => {
    for (const subtitle of ['香港 Hong Kong · 北區 North District', '中国 · 香港 Hong Kong 北區 North District']) {
      const original = { title: '桐堂村 Tsz Tong Tsuen', subtitle }
      const normalized = normalizeWaypointPlace(original)
      expect(normalized).toEqual({ title: '桐堂村', subtitle: '香港 · 北區' })
      expect(normalizeWaypointPlace(normalized)).toEqual(normalized)
      expect(original.subtitle).toBe(subtitle)
    }
  })
  it('uses an administrative township, ignores empty arrays and promotes the county when needed', () => {
    expect(administrativePlace({ ...district, township: '兰山街道', neighborhood: { name: '商场' } })).toEqual(area)
    expect(administrativePlace({ ...district, township: [], streetNumber: { street: '道路' } }))
      .toEqual({ title: '兰山区', subtitle: '山东 · 临沂' })
    expect(administrativePlace({ street: 'An unclassified road', province: [] })).toBeNull()
  })
  it('deduplicates municipalities and administrative names returned as arrays or repeated levels', () => {
    for (const city of ['北京', '北京市', []]) {
      expect(administrativePlace({ province: '北京市', city, district: '朝阳区', township: '三里屯街道' }))
        .toEqual({ title: '三里屯街道', subtitle: '北京 · 朝阳区' })
    }
    expect(administrativePlace({ country: 'France', city: 'Paris', district: 'Paris' }))
      .toEqual({ title: 'Paris', subtitle: 'France' })
  })
})

describe('background reverse geocoding', () => {
  let dir: string, file: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'meridian-reverse-'))
    file = join(dir, 'places.json')
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('sends GCJ-02 to AMap, merges simultaneous nearby points, and serves names offline after restart', async () => {
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async () => Response.json({
      status: '1', regeocode: { addressComponent: { ...district, township: '兰山街道' } }
    }))
    const service = new ReverseGeocoder(file, () => [], () => true)
    const second: Point = [cn[0] + 0.000001, cn[1]]
    expect(await Promise.all([service.resolve(cn, 'fixture-key'), service.resolve(second, 'fixture-key')])).toEqual([area, area])
    const url = new URL(fetch.mock.calls[0][0])
    expect(url.origin + url.pathname).toBe('https://restapi.amap.com/v3/geocode/regeo')
    expect(url.searchParams.get('location')).toBe(wgs84ToGcj02Coord(cn).map(n => n.toFixed(6)).join(','))
    const offline = new ReverseGeocoder(file, () => [], () => false)
    expect(await offline.resolve(cn)).toEqual(area)
    expect(await offline.resolve(abroad)).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
    const stored = await readFile(file, 'utf8')
    for (const disallowed of ['fixture-key', ...cn.map(String)]) expect(stored).not.toContain(disallowed)
    expect(await new ReverseGeocoder(file, () => [circle]).resolve(cn)).toBeNull()
  })

  it('normalizes the old bilingual place cache without another network lookup', async () => {
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async () => photon())
    const point: Point = [114.12, 22.5]
    await new ReverseGeocoder(file, () => [], () => true).resolve(point)
    const [id] = Object.keys(JSON.parse(await readFile(file, 'utf8')))
    await writeFile(file, JSON.stringify({
      [id]: { title: '客家圍 Hak Ka Wai', subtitle: '中国 · 香港 Hong Kong 北區 North District' }
    }))
    const offline = new ReverseGeocoder(file, () => [], () => false)
    expect(await offline.resolve(point)).toEqual({ title: '客家圍', subtitle: '香港 · 北區' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('keeps overseas keys off Photon and falls back to Nominatim address fields only on failure', async () => {
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ address: { country: 'France', city: 'Paris', suburb: 'Gros-Caillou' } }))
    const result = await new ReverseGeocoder(file, () => [], () => true).resolve(abroad, 'fixture-key')
    expect(result).toEqual({ title: 'Gros-Caillou', subtitle: 'France · Paris' })
    const urls = fetch.mock.calls.map(([url]) => new URL(url))
    expect(urls.map(url => url.hostname + url.pathname)).toEqual(['photon.komoot.io/reverse', 'nominatim.openstreetmap.org/reverse'])
    for (const url of urls) {
      expect(url.href).not.toContain('fixture-key')
      expect(Number(url.searchParams.get('lon'))).toBe(abroad[0])
    }
  })

  it('chooses Photon without a key and skips disabled zones', async () => {
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async () => photon())
    const result = await new ReverseGeocoder(file, () => [{ ...circle, enabled: false }], () => true).resolve(cn)
    expect(result?.title).toBe('Gros-Caillou')
    expect(new URL(fetch.mock.calls[0][0]).hostname).toBe('photon.komoot.io')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('fails closed for private points, unreadable zones and invalid points, even with an AMap key', async () => {
    const fetch = vi.spyOn(net, 'fetchWithProxy')
    const polygon = { ...circle, shapeType: 'polygon', coordinates: [[118, 35], [119, 35], [119, 36], [118, 36]] } as PrivacyZone
    for (const zones of [null, [circle], [polygon], [{ ...polygon, coordinates: [] }]]) {
      const resolver = new ReverseGeocoder(file, () => zones, () => true)
      expect(await resolver.resolve(cn, 'fixture-key')).toBeNull()
      expect(await resolver.resolve(cn)).toBeNull()
    }
    expect(await new ReverseGeocoder(file, () => { throw Error('unavailable') }).resolve(cn)).toBeNull()
    expect(await new ReverseGeocoder(file, () => []).resolve([NaN, 0])).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rechecks the queue and the fallback when privacy changes during the first provider request', async () => {
    let zones: PrivacyZone[] | null = []
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async () => {
      zones = null
      return new Response(null, { status: 503 })
    })
    const service = new ReverseGeocoder(file, () => zones, () => true)
    expect(await Promise.all([service.resolve(abroad), service.resolve(cn)])).toEqual([null, null])
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
