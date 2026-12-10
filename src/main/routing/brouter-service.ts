/**
 * @file src/main/routing/brouter-service.ts
 * @description BRouter 本地/在线双栈骑行算路引擎。
 * 核心职责：
 * - 管理 `brouter.jar` 与 `.rd5` 离线网格下载，拉起并监管 `127.0.0.1:17777` 本地 Java 算路服务
 * - 动态将爬坡偏好（flat / balanced / climber）注入 `.brf` 规则，并支持避让点（nogos）
 * - 解析 BRouter `messages` 逐段 OSM WayTags，自动审计逆行借道、隧道禁行风险、长桥与陡坡路段
 * - 提供在线并发限流（MAX_ONLINE_CONCURRENCY）、可中止预览算路与超大跨度（>60km）轻量降级
 */
import { execFile, spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { promisify } from 'util'
import JSZip from 'jszip'
import {
  bearingRadians,
  computeElevationStats,
  computeGeodesicLengthMeters,
  destinationPointMeters,
  detectSteepGradeRisks,
  fastHaversineMeters,
  isPointInPolygonRing
} from '../../shared/geo'
import type {
  BRouterStatus,
  ClimbPreference,
  Coord,
  FootprintSegment,
  NogoPoint,
  PrivacyZone,
  RouteComputeOptions,
  RouteRiskSegment,
  RoutingMode
} from '../../shared/types'
import { fetchWithProxy } from './net-fetch'

const execFileAsync = promisify(execFile)

const LOCAL_HOST = '127.0.0.1'
const LOCAL_PORT = 17777
const DEFAULT_ONLINE_BROUTER_URL = 'https://brouter.de/brouter'
const BROUTER_RELEASE_ZIP = 'https://github.com/abrensch/brouter/releases/download/v1.7.10/brouter-1.7.10.zip'
const SEGMENTS_BASE_URL = 'https://brouter.de/brouter/segments4'
const PREVIEW_MAX_SPAN_M = 60000
const MAX_ONLINE_CONCURRENCY = 2

export function resolveOnlineBRouterUrl(env: NodeJS.ProcessEnv = process.env): string {
  const isTestMode =
    env.ROADPLAN_ALLOW_MULTI_INSTANCE === '1' ||
    env.NODE_ENV === 'test' ||
    Boolean(env.VITEST)
  const override = env.ROADPLAN_BROUTER_URL?.trim()
  if (
    isTestMode &&
    override &&
    /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(override)
  ) {
    return override.replace(/\/+$/, '')
  }
  return DEFAULT_ONLINE_BROUTER_URL
}

export interface SanitizedOnlineWaypoints {
  sanitizedWaypoints: [number, number][]
  startStub?: [number, number]
  endStub?: [number, number]
  redactedCount: number
}

function isPointInsidePrivacyZone(pt: [number, number], zone: PrivacyZone): boolean {
  if (!zone.enabled) return false
  if (zone.shapeType === 'circle' && zone.coordinates.length >= 1) {
    const center = zone.coordinates[0]
    return fastHaversineMeters(center[0], center[1], pt[0], pt[1]) <= zone.radiusM
  }
  if (zone.shapeType === 'polygon' && zone.coordinates.length >= 3) {
    return isPointInPolygonRing(pt, zone.coordinates)
  }
  return false
}

function projectOutsidePrivacyZone(
  pt: [number, number],
  neighbor: [number, number] | undefined,
  zone: PrivacyZone
): [number, number] {
  if (zone.exitGates && zone.exitGates.length > 0) {
    if (!neighbor) return [zone.exitGates[0][0], zone.exitGates[0][1]]
    let best = zone.exitGates[0]
    let bestDist = Infinity
    for (const gate of zone.exitGates) {
      const d = fastHaversineMeters(gate[0], gate[1], neighbor[0], neighbor[1])
      if (d < bestDist) {
        bestDist = d
        best = gate
      }
    }
    return [best[0], best[1]]
  }

  if (zone.shapeType === 'circle' && zone.coordinates.length >= 1) {
    const center = zone.coordinates[0]
    const targetRef = neighbor && fastHaversineMeters(center[0], center[1], neighbor[0], neighbor[1]) > 1
      ? neighbor
      : pt
    const bearing =
      fastHaversineMeters(center[0], center[1], targetRef[0], targetRef[1]) > 1
        ? bearingRadians(center[0], center[1], targetRef[0], targetRef[1])
        : Math.PI / 2
    return destinationPointMeters(center[0], center[1], bearing, Math.max(20, zone.radiusM) + 40)
  }

  if (zone.shapeType === 'polygon' && zone.coordinates.length >= 3) {
    let sumLon = 0
    let sumLat = 0
    for (const c of zone.coordinates) {
      sumLon += c[0]
      sumLat += c[1]
    }
    const cLon = sumLon / zone.coordinates.length
    const cLat = sumLat / zone.coordinates.length

    let maxRadius = 40
    for (const c of zone.coordinates) {
      const d = fastHaversineMeters(cLon, cLat, c[0], c[1])
      if (d > maxRadius) maxRadius = d
    }

    const bearing =
      neighbor && fastHaversineMeters(cLon, cLat, neighbor[0], neighbor[1]) > 1
        ? bearingRadians(cLon, cLat, neighbor[0], neighbor[1])
        : Math.PI / 2

    let candidate = destinationPointMeters(cLon, cLat, bearing, maxRadius + 40)
    let step = 1
    while (isPointInPolygonRing(candidate, zone.coordinates) && step <= 4) {
      candidate = destinationPointMeters(cLon, cLat, bearing, maxRadius + 40 + step * 80)
      step++
    }
    return candidate
  }

  return pt
}

/**
 * Replaces any waypoint inside an enabled PrivacyZone with a public boundary/exit-gate
 * coordinate before querying online brouter.de, returning stubs for local splicing.
 */
export function sanitizeWaypointsForOnlineRouting(
  waypoints: [number, number][],
  privacyZones?: PrivacyZone[]
): SanitizedOnlineWaypoints {
  const activeZones = (privacyZones ?? []).filter((z) => z.enabled)
  if (activeZones.length === 0 || waypoints.length === 0) {
    return { sanitizedWaypoints: waypoints, redactedCount: 0 }
  }

  const sanitized: [number, number][] = waypoints.map((w) => [w[0], w[1]])
  let startStub: [number, number] | undefined
  let endStub: [number, number] | undefined
  let redactedCount = 0

  for (let i = 0; i < waypoints.length; i++) {
    const pt = waypoints[i]
    const matchedZone = activeZones.find((z) => isPointInsidePrivacyZone(pt, z))
    if (!matchedZone) continue
    const neighbor = i === 0 ? waypoints[1] : waypoints[i - 1]
    sanitized[i] = projectOutsidePrivacyZone(pt, neighbor, matchedZone)
    redactedCount++
    if (i === 0) startStub = [pt[0], pt[1]]
    if (i === waypoints.length - 1) endStub = [pt[0], pt[1]]
  }

  return {
    sanitizedWaypoints: sanitized,
    startStub,
    endStub,
    redactedCount
  }
}

export interface SingleRouteResult {
  coordinates: Coord[]
  distanceM: number
  ascentM: number
  descentM: number
  source: 'local-brouter' | 'online-brouter' | 'direct'
  aborted?: boolean
  warning?: string
  needsManualVerify?: boolean
  privacySanitized?: boolean
  risks?: RouteRiskSegment[]
}

/**
 * 根据骑行爬坡偏好动态覆写 `.brf` 脚本中的 `uphillcost`/`uphillcutoff`/`downhillcost`/`downhillcutoff`。
 */
export function applyClimbPreferenceToBrf(
  brfContent: string,
  pref: ClimbPreference = 'balanced'
): string {
  if (pref === 'balanced') return brfContent
  const params =
    pref === 'flat'
      ? { uphillcost: 145, uphillcutoff: '0.8', downhillcost: 60, downhillcutoff: '1.2' }
      : { uphillcost: 18, uphillcutoff: '3.5', downhillcost: 15, downhillcutoff: '2.5' }
  return brfContent
    .replace(/^(\s*assign\s+uphillcost\s*=\s*)[\d.]+/m, `$1${params.uphillcost}`)
    .replace(/^(\s*assign\s+uphillcutoff\s*=\s*)[\d.]+/m, `$1${params.uphillcutoff}`)
    .replace(/^(\s*assign\s+downhillcost\s*=\s*)[\d.]+/m, `$1${params.downhillcost}`)
    .replace(/^(\s*assign\s+downhillcutoff\s*=\s*)[\d.]+/m, `$1${params.downhillcutoff}`)
}

/**
 * 将用户设置的避让点过滤（仅保留途经点外接矩形附近）并格式化为 BRouter `nogos` 查询参数。
 */
export function formatNogosParam(waypoints: [number, number][], nogos?: NogoPoint[]): string {
  if (!nogos?.length || waypoints.length === 0) return ''
  let minLon = Infinity
  let minLat = Infinity
  let maxLon = -Infinity
  let maxLat = -Infinity
  for (const [lon, lat] of waypoints) {
    if (lon < minLon) minLon = lon
    if (lat < minLat) minLat = lat
    if (lon > maxLon) maxLon = lon
    if (lat > maxLat) maxLat = lat
  }
  const pad = 1.2
  const filtered = nogos.filter(
    (n) =>
      Number.isFinite(n.lon) &&
      Number.isFinite(n.lat) &&
      n.lon >= minLon - pad &&
      n.lon <= maxLon + pad &&
      n.lat >= minLat - pad &&
      n.lat <= maxLat + pad
  )
  if (filtered.length === 0) return ''
  return filtered
    .slice(0, 64)
    .map((n) => `${n.lon.toFixed(6)},${n.lat.toFixed(6)},${Math.max(20, Math.round(n.radiusM || 120))}`)
    .join('|')
}

function pointToSegmentMeters(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const cosLat = Math.cos((py * Math.PI) / 180)
  const mPerDegLat = 111132
  const mPerDegLon = 111320 * cosLat
  const dx = (bx - ax) * mPerDegLon
  const dy = (by - ay) * mPerDegLat
  const pxm = (px - ax) * mPerDegLon
  const pym = (py - ay) * mPerDegLat
  const lenSq = dx * dx + dy * dy
  const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, (pxm * dx + pym * dy) / lenSq)) : 0
  return Math.hypot(pxm - t * dx, pym - t * dy)
}

function isCoveredByAcceptedSegments(
  sampleCoords: Coord[],
  acceptedSegments?: FootprintSegment[]
): boolean {
  if (!acceptedSegments?.length || sampleCoords.length === 0) return false
  const mid = sampleCoords[Math.floor(sampleCoords.length / 2)]
  const midLon = mid[0]
  const midLat = mid[1]
  const bboxPad = 0.0012 // ~130m
  for (const seg of acceptedSegments) {
    if (seg.status !== 'accepted') continue
    const pts = seg.coordinates
    if (!pts || pts.length < 2) continue
    let minLon = Infinity
    let minLat = Infinity
    let maxLon = -Infinity
    let maxLat = -Infinity
    for (const p of pts) {
      if (p[0] < minLon) minLon = p[0]
      if (p[1] < minLat) minLat = p[1]
      if (p[0] > maxLon) maxLon = p[0]
      if (p[1] > maxLat) maxLat = p[1]
    }
    if (
      midLon < minLon - bboxPad ||
      midLon > maxLon + bboxPad ||
      midLat < minLat - bboxPad ||
      midLat > maxLat + bboxPad
    ) {
      continue
    }
    for (let i = 0; i < pts.length - 1; i++) {
      if (
        pointToSegmentMeters(midLon, midLat, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <=
        35
      ) {
        return true
      }
    }
  }
  return false
}

function isTrueContraflowTags(tags: string): boolean {
  if (/\boneway:bicycle=no\b/.test(tags)) return false
  const rev = /\breversedirection=yes\b/.test(tags)
  if (rev && (/\boneway=(?:yes|true|1)\b/.test(tags) || /\bjunction=roundabout\b/.test(tags))) {
    return true
  }
  if (!rev && /\boneway=-1\b/.test(tags)) {
    return true
  }
  return false
}

function isUnverifiedTunnelTags(tags: string): boolean {
  return (
    /\btunnel=yes\b/.test(tags) &&
    !/\bbicycle=(?:yes|designated)\b/.test(tags) &&
    !/\bcycleway=(?:track|lane|shared_lane)\b/.test(tags) &&
    !/\bhighway=(?:cycleway|footway|path)\b/.test(tags)
  )
}

function isMajorBridgeTags(tags: string): boolean {
  return (
    /\bbridge=yes\b/.test(tags) &&
    /\bhighway=(?:trunk|trunk_link|primary|primary_link)\b/.test(tags) &&
    !/\bbicycle=(?:yes|designated)\b/.test(tags) &&
    !/\bcycleway=(?:track|lane)\b/.test(tags)
  )
}

function appendDedupCoords(target: Coord[], slice: Coord[]): void {
  for (const c of slice) {
    if (target.length > 0) {
      const last = target[target.length - 1]
      if (last[0] === c[0] && last[1] === c[1]) continue
    }
    target.push(c)
  }
}

/**
 * 基于 BRouter 返回的逐段 `messages` WayTags 与 3D 高程序列审计路线风险：
 * 识别连续逆行借道、未由已核实足迹覆盖的隧道/跨江大桥，以及连续陡坡（|坡度| >= 8%）。
 */
export function auditRouteRisks(
  gj: GeoJSON.FeatureCollection | null | undefined,
  coords: Coord[],
  acceptedSegments?: FootprintSegment[]
): { risks: RouteRiskSegment[]; needsManualVerify: boolean; riskSummary?: string } {
  const risks: RouteRiskSegment[] = []
  let needsManualVerify = false
  if (coords.length < 2) return { risks, needsManualVerify }

  const rawMessages = (gj?.features?.[0]?.properties as { messages?: unknown } | undefined)?.messages
  if (Array.isArray(rawMessages) && rawMessages.length > 1) {
    interface MappedRow {
      distM: number
      tags: string
      slice: Coord[]
    }
    const rows: MappedRow[] = []
    let cursor = 0
    for (let r = 1; r < rawMessages.length; r++) {
      const row = rawMessages[r]
      if (!Array.isArray(row) || row.length < 10) continue
      const endLon = Number(row[0]) / 1e6
      const endLat = Number(row[1]) / 1e6
      const distM = Number(row[3]) || 0
      const tags = String(row[9] ?? '')
      if (!Number.isFinite(endLon) || !Number.isFinite(endLat)) continue

      let matchedIdx = -1
      for (let j = cursor; j < coords.length; j++) {
        if (Math.abs(coords[j][0] - endLon) <= 2.5e-5 && Math.abs(coords[j][1] - endLat) <= 2.5e-5) {
          matchedIdx = j
          break
        }
      }
      if (matchedIdx === -1) {
        let bestDist = Infinity
        const searchLimit = Math.min(coords.length - 1, cursor + 250)
        for (let j = cursor; j <= searchLimit; j++) {
          const d = fastHaversineMeters(coords[j][0], coords[j][1], endLon, endLat)
          if (d < bestDist) {
            bestDist = d
            matchedIdx = j
          }
          if (d < 3) break
        }
      }
      if (matchedIdx < cursor) matchedIdx = Math.min(coords.length - 1, cursor + 1)
      let slice = coords.slice(cursor, matchedIdx + 1)
      if (slice.length < 2 && matchedIdx + 1 < coords.length) {
        slice = coords.slice(cursor, matchedIdx + 2)
      } else if (slice.length < 2 && cursor > 0) {
        slice = coords.slice(cursor - 1, matchedIdx + 1)
      }
      cursor = matchedIdx
      if (slice.length >= 2) {
        rows.push({ distM, tags, slice })
      }
    }

    const collectContiguous = (
      kind: 'contraflow' | 'tunnel' | 'bridge',
      pred: (tags: string) => boolean,
      minDistM: number,
      checkFootprint: boolean,
      formatLabel: (distM: number) => string
    ) => {
      let runDist = 0
      let runCoords: Coord[] = []
      const flush = () => {
        if (runDist >= minDistM && runCoords.length >= 2) {
          if (!checkFootprint || !isCoveredByAcceptedSegments(runCoords, acceptedSegments)) {
            const rounded = Math.round(runDist)
            risks.push({
              kind,
              label: formatLabel(rounded),
              distanceM: rounded,
              coordinates: runCoords
            })
            if (kind === 'tunnel' || kind === 'bridge') {
              needsManualVerify = true
            }
          }
        }
        runDist = 0
        runCoords = []
      }

      for (const row of rows) {
        if (pred(row.tags)) {
          runDist += row.distM
          appendDedupCoords(runCoords, row.slice)
        } else if (runDist > 0) {
          flush()
        }
      }
      if (runDist > 0) flush()
    }

    collectContiguous(
      'contraflow',
      isTrueContraflowTags,
      80,
      false,
      (d) => `逆行借道 ${d}m`
    )
    collectContiguous(
      'tunnel',
      isUnverifiedTunnelTags,
      200,
      true,
      (d) => `隧道 ${d}m · 请核实禁行`
    )
    collectContiguous(
      'bridge',
      isMajorBridgeTags,
      600,
      true,
      (d) => `跨江/干线大桥 ${d}m · 请核实通行`
    )
  }

  const steepRisks = detectSteepGradeRisks(coords)
  if (steepRisks.length > 0) {
    risks.push(...steepRisks)
  }

  const importantRisks = risks.filter(
    (r) => r.kind === 'tunnel' || r.kind === 'bridge' || (r.kind === 'contraflow' && r.distanceM >= 150)
  )
  const riskSummary =
    importantRisks.length > 0
      ? `路线含需关注路段：${importantRisks
          .slice(0, 2)
          .map((r) => r.label)
          .join('；')}`
      : undefined

  return { risks, needsManualVerify, riskSummary }
}

/**
 * BRouter 算路核心服务类：优先使用本地 `127.0.0.1:17777` 离线服务，未启动时自动回退在线 `brouter.de`。
 */
export class BRouterService {
  private baseDir: string
  private profilesDir: string
  private proc: ChildProcess | null = null
  private localRunning = false
  private onlineProfileCache = new Map<string, string>()
  private onlineProfilePromises = new Map<string, Promise<string>>()
  private previewAbort: AbortController | null = null
  private activeRouteControllers = new Map<string, AbortController>()
  private onlineInFlight = 0
  private onlineWaiters: Array<() => void> = []

  constructor(userDataDir: string, profilesDir: string) {
    this.baseDir = path.join(userDataDir, 'brouter')
    this.profilesDir = profilesDir
  }

  private getJarPath(): string {
    return path.join(this.baseDir, 'brouter.jar')
  }

  private getSegmentsDir(): string {
    return path.join(this.baseDir, 'segments4')
  }

  async checkJava(): Promise<{ available: boolean; version: string | null }> {
    try {
      const { stderr, stdout } = await execFileAsync('java', ['-version'], { timeout: 5000 })
      const out = `${stdout}\n${stderr}`
      const match = out.match(/version\s+"([^"]+)"/)
      return { available: true, version: match ? match[1] : out.split('\n')[0].trim() }
    } catch {
      return { available: false, version: null }
    }
  }

  async getStatus(): Promise<BRouterStatus> {
    const java = await this.checkJava()
    const jarInstalled = fs.existsSync(this.getJarPath())
    const segDir = this.getSegmentsDir()
    const installedSegments = fs.existsSync(segDir)
      ? fs.readdirSync(segDir).filter((f) => f.endsWith('.rd5'))
      : []

    return {
      javaAvailable: java.available,
      javaVersion: java.version,
      jarInstalled,
      localRunning: this.localRunning,
      localUrl: `http://${LOCAL_HOST}:${LOCAL_PORT}/brouter`,
      installedSegments
    }
  }

  async installBRouterJar(): Promise<BRouterStatus> {
    fs.mkdirSync(this.baseDir, { recursive: true })
    fs.mkdirSync(this.getSegmentsDir(), { recursive: true })
    fs.mkdirSync(path.join(this.baseDir, 'profiles2'), { recursive: true })

    const res = await fetchWithProxy(BROUTER_RELEASE_ZIP)
    if (!res.ok) {
      throw new Error(`下载 BRouter 官方包失败 (${res.status})`)
    }
    const arrayBuf = await res.arrayBuffer()
    const zip = await JSZip.loadAsync(arrayBuf)

    for (const [entryName, file] of Object.entries(zip.files)) {
      if (file.dir) continue
      if (entryName.endsWith('brouter.jar') || entryName.includes('/brouter-') && entryName.endsWith('.jar')) {
        const content = await file.async('nodebuffer')
        fs.writeFileSync(this.getJarPath(), content)
      } else if (entryName.endsWith('.brf')) {
        const content = await file.async('nodebuffer')
        fs.writeFileSync(path.join(this.baseDir, 'profiles2', path.basename(entryName)), content)
      }
    }

    // Copy custom RoadPlan profiles & climb-tier variants
    this.syncLocalProfiles(path.join(this.baseDir, 'profiles2'))

    return this.getStatus()
  }

  private syncLocalProfiles(profDir: string): void {
    fs.mkdirSync(profDir, { recursive: true })
    if (fs.existsSync(this.profilesDir)) {
      for (const f of fs.readdirSync(this.profilesDir)) {
        if (f.endsWith('.brf')) {
          fs.copyFileSync(path.join(this.profilesDir, f), path.join(profDir, f))
        }
      }
    }
    const modes: Array<{ mode: 'cycle-frontage' | 'cycle-main'; base: string }> = [
      { mode: 'cycle-frontage', base: 'cycling-frontage-first' },
      { mode: 'cycle-main', base: 'cycling-main-road' }
    ]
    const prefs: ClimbPreference[] = ['flat', 'balanced', 'climber']
    for (const { mode, base } of modes) {
      for (const pref of prefs) {
        const content = this.readProfileBrf(mode, pref)
        fs.writeFileSync(path.join(profDir, `${base}-${pref}.brf`), content, 'utf8')
      }
    }
  }

  async downloadSegment(segmentName: string): Promise<BRouterStatus> {
    const safeName = path.basename(segmentName)
    if (!safeName.endsWith('.rd5')) {
      throw new Error('仅支持下载 .rd5 路由网格文件')
    }
    fs.mkdirSync(this.getSegmentsDir(), { recursive: true })
    const url = `${SEGMENTS_BASE_URL}/${safeName}`
    const res = await fetchWithProxy(url)
    if (!res.ok) {
      throw new Error(`下载离线分块 ${safeName} 失败 (${res.status})`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    fs.writeFileSync(path.join(this.getSegmentsDir(), safeName), buf)
    return this.getStatus()
  }

  async startLocalServer(): Promise<BRouterStatus> {
    if (this.localRunning && this.proc) return this.getStatus()
    const jarPath = this.getJarPath()
    if (!fs.existsSync(jarPath)) {
      throw new Error('尚未安装 brouter.jar，请先点击下载引擎')
    }
    const java = await this.checkJava()
    if (!java.available) {
      throw new Error('未检测到 Java 环境')
    }

    const segDir = this.getSegmentsDir()
    const profDir = path.join(this.baseDir, 'profiles2')
    this.syncLocalProfiles(profDir)

    // Strictly bind to 127.0.0.1 (never 0.0.0.0)
    this.proc = spawn(
      'java',
      [
        '-Xmx512m',
        '-cp',
        jarPath,
        'btools.server.RouteServer',
        segDir,
        profDir,
        profDir,
        String(LOCAL_PORT),
        '1',
        LOCAL_HOST
      ],
      {
        cwd: this.baseDir,
        stdio: 'ignore',
        windowsHide: true
      }
    )

    this.proc.on('exit', () => {
      this.localRunning = false
      this.proc = null
    })

    // D28: Poll localhost:17777 socket readiness instead of blind delay
    const deadline = Date.now() + 6000
    let ready = false
    while (Date.now() < deadline && this.proc) {
      try {
        const probe = await fetchWithProxy(`http://${LOCAL_HOST}:${LOCAL_PORT}/`, {
          signal: AbortSignal.timeout(400)
        })
        if (probe.status > 0) {
          ready = true
          break
        }
      } catch {
        // retry until deadline
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    this.localRunning = ready
    if (!ready) {
      this.stopLocalServer()
      throw new Error(`本地 BRouter 端口 ${LOCAL_PORT} 未能按时就绪，请检查 Java 或占用端口`)
    }
    return this.getStatus()
  }

  stopLocalServer(): void {
    if (this.proc) {
      const pid = this.proc.pid
      try {
        if (process.platform === 'win32' && pid) {
          spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        } else {
          this.proc.kill('SIGTERM')
        }
      } catch {
        // ignore
      }
      this.proc = null
    }
    this.localRunning = false
  }

  private readProfileBrf(
    mode: 'cycle-frontage' | 'cycle-main',
    climbPref: ClimbPreference = 'balanced'
  ): string {
    const fileName = mode === 'cycle-frontage' ? 'cycling-frontage-first.brf' : 'cycling-main-road.brf'
    const candidates = [
      path.join(this.profilesDir, fileName),
      path.join(process.cwd(), 'resources', 'profiles', fileName)
    ]
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        return applyClimbPreferenceToBrf(fs.readFileSync(p, 'utf8'), climbPref)
      }
    }
    return applyClimbPreferenceToBrf(
      `---context:global\nassign validForBikes = true\nassign considerTurnRestrictions = false\nassign uphillcost = 70\nassign uphillcutoff = 1.5\nassign downhillcost = 45\nassign downhillcutoff = 1.5\n---context:way\nassign costfactor = if or highway=motorway|motorway_link motorroad=yes then 10000 else 1.1\n---context:node\nassign initialcost = 0\n`,
      climbPref
    )
  }

  private getLocalProfileName(
    mode: 'cycle-frontage' | 'cycle-main',
    climbPref: ClimbPreference = 'balanced'
  ): string {
    const base = mode === 'cycle-frontage' ? 'cycling-frontage-first' : 'cycling-main-road'
    if (climbPref === 'balanced') return base
    const profDir = path.join(this.baseDir, 'profiles2')
    const variantFile = path.join(profDir, `${base}-${climbPref}.brf`)
    if (!fs.existsSync(variantFile)) {
      try {
        fs.mkdirSync(profDir, { recursive: true })
        fs.writeFileSync(variantFile, this.readProfileBrf(mode, climbPref), 'utf8')
      } catch {
        return base
      }
    }
    return `${base}-${climbPref}`
  }

  private ensureOnlineCustomProfile(
    mode: 'cycle-frontage' | 'cycle-main',
    climbPref: ClimbPreference = 'balanced'
  ): Promise<string> {
    const cacheKey = `${mode}:${climbPref}`
    const cached = this.onlineProfileCache.get(cacheKey)
    if (cached) return Promise.resolve(cached)

    const pending = this.onlineProfilePromises.get(cacheKey)
    if (pending) return pending

    const brfContent = this.readProfileBrf(mode, climbPref)
    const shortHash = crypto.createHash('sha256').update(brfContent).digest('hex').slice(0, 8)
    const customId = `custom_rp_${shortHash}`

    const job = (async () => {
      try {
        const res = await fetchWithProxy(`${resolveOnlineBRouterUrl()}/profile/${customId}`, {
          method: 'POST',
          body: brfContent,
          signal: AbortSignal.timeout(8000)
        })
        if (res.ok) {
          const json = (await res.json()) as { profileid?: string; error?: string }
          if (json.profileid && !json.error) {
            this.onlineProfileCache.set(cacheKey, json.profileid)
            return json.profileid
          }
        }
      } catch {
        // Fallback to native regional cycling profile if custom profile upload is unavailable
      } finally {
        this.onlineProfilePromises.delete(cacheKey)
      }
      return mode === 'cycle-main' ? 'fastbike-asia-pacific' : 'trekking'
    })()

    this.onlineProfilePromises.set(cacheKey, job)
    return job
  }

  warmUpOnlineProfiles(): void {
    void this.ensureOnlineCustomProfile('cycle-frontage', 'balanced').catch(() => {})
    void this.ensureOnlineCustomProfile('cycle-main', 'balanced').catch(() => {})
  }

  private async runWithOnlineSlot<T>(
    signal: AbortSignal | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    if (this.onlineInFlight >= MAX_ONLINE_CONCURRENCY) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }
        const onAbort = () => {
          const idx = this.onlineWaiters.indexOf(wake)
          if (idx !== -1) this.onlineWaiters.splice(idx, 1)
          reject(new DOMException('Aborted', 'AbortError'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        this.onlineWaiters.push(wake)
      })
    }
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    this.onlineInFlight++
    try {
      return await fn()
    } finally {
      this.onlineInFlight--
      const next = this.onlineWaiters.shift()
      if (next) next()
    }
  }

  cancelPreview(): void {
    if (this.previewAbort) {
      this.previewAbort.abort()
      this.previewAbort = null
    }
  }

  cancelRoute(requestKey?: string): void {
    if (requestKey) {
      const ctrl = this.activeRouteControllers.get(requestKey)
      if (ctrl) {
        ctrl.abort()
        this.activeRouteControllers.delete(requestKey)
      }
      return
    }
    for (const ctrl of this.activeRouteControllers.values()) {
      ctrl.abort()
    }
    this.activeRouteControllers.clear()
  }

  async previewLegs(
    legs: { waypoints: [number, number][]; mode: RoutingMode }[],
    options?: {
      climbPreference?: ClimbPreference
      nogos?: NogoPoint[]
      privacyZones?: PrivacyZone[]
    }
  ): Promise<{ aborted: boolean; coordinatesList: Coord[][] }> {
    this.cancelPreview()
    const controller = new AbortController()
    this.previewAbort = controller
    const timer = setTimeout(() => controller.abort(), 4500)

    try {
      const results = await Promise.all(
        legs.map(async (leg) => {
          if (leg.waypoints.length < 2) return [] as Coord[]
          if (leg.mode === 'ferry' || leg.mode === 'freehand') {
            return leg.waypoints as Coord[]
          }
          const spanM = fastHaversineMeters(
            leg.waypoints[0][0],
            leg.waypoints[0][1],
            leg.waypoints[leg.waypoints.length - 1][0],
            leg.waypoints[leg.waypoints.length - 1][1]
          )
          if (spanM > PREVIEW_MAX_SPAN_M) {
            return [] as Coord[]
          }
          const res = await this.routeWithChunking(
            leg.waypoints,
            leg.mode,
            controller.signal,
            true,
            options,
            undefined,
            options?.privacyZones
          )
          return res.aborted || res.source === 'direct' ? ([] as Coord[]) : res.coordinates
        })
      )
      if (controller.signal.aborted || this.previewAbort !== controller) {
        return { aborted: true, coordinatesList: [] }
      }
      return { aborted: false, coordinatesList: results }
    } catch {
      return { aborted: true, coordinatesList: [] }
    } finally {
      clearTimeout(timer)
      if (this.previewAbort === controller) {
        this.previewAbort = null
      }
    }
  }

  async route(
    waypoints: [number, number][],
    mode: RoutingMode,
    requestKeyOrOpts?: string | RouteComputeOptions,
    acceptedSegments?: FootprintSegment[],
    privacyZones?: PrivacyZone[]
  ): Promise<SingleRouteResult> {
    const opts: RouteComputeOptions =
      typeof requestKeyOrOpts === 'string'
        ? { requestKey: requestKeyOrOpts }
        : (requestKeyOrOpts ?? {})
    const requestKey = opts.requestKey

    this.cancelPreview()
    let controller: AbortController | undefined
    if (requestKey) {
      const existing = this.activeRouteControllers.get(requestKey)
      if (existing) existing.abort()
      controller = new AbortController()
      this.activeRouteControllers.set(requestKey, controller)
    }

    try {
      const res = await this.routeWithChunking(
        waypoints,
        mode,
        controller?.signal,
        false,
        opts,
        acceptedSegments,
        privacyZones
      )
      if (controller?.signal.aborted) {
        return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
      }
      return res
    } finally {
      if (requestKey && controller && this.activeRouteControllers.get(requestKey) === controller) {
        this.activeRouteControllers.delete(requestKey)
      }
    }
  }

  private async routeWithChunking(
    waypoints: [number, number][],
    mode: RoutingMode,
    signal?: AbortSignal,
    isPreview = false,
    options?: RouteComputeOptions,
    acceptedSegments?: FootprintSegment[],
    privacyZones?: PrivacyZone[]
  ): Promise<SingleRouteResult> {
    if (signal?.aborted) {
      return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
    }

    if (waypoints.length < 2) {
      return { coordinates: waypoints, distanceM: 0, ascentM: 0, descentM: 0, source: 'direct' }
    }

    if (mode === 'ferry' || mode === 'freehand') {
      const dist = computeGeodesicLengthMeters(waypoints)
      return {
        coordinates: waypoints,
        distanceM: Math.round(dist),
        ascentM: 0,
        descentM: 0,
        source: 'direct'
      }
    }

    // Split multi-via routes into <= 3-waypoint chunks so long merged corridors never hit BRouter CPU limits
    if (waypoints.length > 3) {
      const sanitizedOuter =
        !this.localRunning && privacyZones?.length
          ? sanitizeWaypointsForOnlineRouting(waypoints, privacyZones)
          : undefined
      const effectiveWaypoints = sanitizedOuter?.sanitizedWaypoints ?? waypoints
      const zonesForSingleSpan = sanitizedOuter ? undefined : privacyZones

      const combinedCoords: Coord[] = []
      const combinedRisks: RouteRiskSegment[] = []
      let needsManualVerify = false
      let anyPrivacySanitized = Boolean(sanitizedOuter && sanitizedOuter.redactedCount > 0)
      let source: 'local-brouter' | 'online-brouter' | 'direct' = 'local-brouter'
      let fallbackCount = 0
      let totalChunks = 0

      for (let i = 0; i < effectiveWaypoints.length - 1; ) {
        const end = Math.min(effectiveWaypoints.length - 1, i + 2)
        const chunk = effectiveWaypoints.slice(i, end + 1)
        totalChunks += 1
        const res = await this.routeSingleSpan(
          chunk,
          mode,
          signal,
          isPreview,
          options,
          acceptedSegments,
          zonesForSingleSpan
        )
        if (signal?.aborted || res.aborted) {
          return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
        }
        if (res.source === 'direct') fallbackCount++
        else if (res.source === 'online-brouter') source = 'online-brouter'
        if (res.needsManualVerify) needsManualVerify = true
        if (res.privacySanitized) anyPrivacySanitized = true
        if (res.risks?.length) combinedRisks.push(...res.risks)
        for (const c of res.coordinates) {
          if (combinedCoords.length > 0) {
            const last = combinedCoords[combinedCoords.length - 1]
            if (last[0] === c[0] && last[1] === c[1]) continue
          }
          combinedCoords.push(c)
        }
        i = end
      }

      if (combinedCoords.length >= 2) {
        if (sanitizedOuter?.startStub && fallbackCount < totalChunks) {
          const firstEle = combinedCoords[0]?.[2]
          const stub: Coord =
            typeof firstEle === 'number'
              ? [sanitizedOuter.startStub[0], sanitizedOuter.startStub[1], firstEle]
              : [sanitizedOuter.startStub[0], sanitizedOuter.startStub[1]]
          if (fastHaversineMeters(stub[0], stub[1], combinedCoords[0][0], combinedCoords[0][1]) > 1) {
            combinedCoords.unshift(stub)
          }
        }
        if (sanitizedOuter?.endStub && fallbackCount < totalChunks) {
          const lastCoord = combinedCoords[combinedCoords.length - 1]
          const lastEle = lastCoord?.[2]
          const stub: Coord =
            typeof lastEle === 'number'
              ? [sanitizedOuter.endStub[0], sanitizedOuter.endStub[1], lastEle]
              : [sanitizedOuter.endStub[0], sanitizedOuter.endStub[1]]
          if (lastCoord && fastHaversineMeters(stub[0], stub[1], lastCoord[0], lastCoord[1]) > 1) {
            combinedCoords.push(stub)
          }
        }
        const eleStats = computeElevationStats(combinedCoords)
        const importantRisks = combinedRisks.filter(
          (r) =>
            r.kind === 'tunnel' ||
            r.kind === 'bridge' ||
            (r.kind === 'contraflow' && r.distanceM >= 150)
        )
        const chunkWarning =
          fallbackCount > 0
            ? '部分超长路段暂缺路网数据，已局部退回直连'
            : importantRisks.length > 0
              ? `路线含需关注路段：${importantRisks
                  .slice(0, 2)
                  .map((r) => r.label)
                  .join('；')}`
              : undefined
        return {
          coordinates: combinedCoords,
          distanceM: Math.round(computeGeodesicLengthMeters(combinedCoords)),
          ascentM: eleStats.ascentM,
          descentM: eleStats.descentM,
          source: fallbackCount === totalChunks ? 'direct' : source,
          warning: chunkWarning,
          needsManualVerify,
          privacySanitized: anyPrivacySanitized || undefined,
          risks: combinedRisks.length > 0 ? combinedRisks : undefined
        }
      }
    }

    return this.routeSingleSpan(
      waypoints,
      mode,
      signal,
      isPreview,
      options,
      acceptedSegments,
      privacyZones
    )
  }

  private async routeSingleSpan(
    waypoints: [number, number][],
    mode: RoutingMode,
    externalSignal?: AbortSignal,
    isPreview = false,
    options?: RouteComputeOptions,
    acceptedSegments?: FootprintSegment[],
    privacyZones?: PrivacyZone[]
  ): Promise<SingleRouteResult> {
    if (externalSignal?.aborted) {
      return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
    }

    const climbPref: ClimbPreference = options?.climbPreference ?? 'balanced'
    const nogosParam = formatNogosParam(waypoints, options?.nogos)
    const nogosQuery = nogosParam ? `&nogos=${nogosParam}` : ''

    const rawLonlats = waypoints.map((w) => `${w[0].toFixed(6)},${w[1].toFixed(6)}`).join('|')
    const profileMode: 'cycle-frontage' | 'cycle-main' =
      mode === 'cycle-main' ? 'cycle-main' : 'cycle-frontage'
    const profileLocal = this.getLocalProfileName(profileMode, climbPref)
    const directSpanM = fastHaversineMeters(
      waypoints[0][0],
      waypoints[0][1],
      waypoints[waypoints.length - 1][0],
      waypoints[waypoints.length - 1][1]
    )
    const onlineTimeoutMs = isPreview ? 4200 : directSpanM > 100000 ? 24000 : 14000
    const nativeProfile = profileMode === 'cycle-main' ? 'fastbike-asia-pacific' : 'trekking'

    const makeSignal = (ms: number): AbortSignal => {
      const tSig = AbortSignal.timeout(ms)
      return externalSignal ? AbortSignal.any([externalSignal, tSig]) : tSig
    }

    const finalizeGeoJsonRoute = (
      gj: GeoJSON.FeatureCollection,
      coords: Coord[],
      source: 'local-brouter' | 'online-brouter',
      baseWarning?: string,
      privacyStubs?: SanitizedOnlineWaypoints
    ): SingleRouteResult => {
      const finalCoords = [...coords]
      if (privacyStubs?.startStub && finalCoords.length > 0) {
        const firstEle = finalCoords[0][2]
        const stub: Coord =
          typeof firstEle === 'number'
            ? [privacyStubs.startStub[0], privacyStubs.startStub[1], firstEle]
            : [privacyStubs.startStub[0], privacyStubs.startStub[1]]
        if (fastHaversineMeters(stub[0], stub[1], finalCoords[0][0], finalCoords[0][1]) > 1) {
          finalCoords.unshift(stub)
        }
      }
      if (privacyStubs?.endStub && finalCoords.length > 0) {
        const lastCoord = finalCoords[finalCoords.length - 1]
        const lastEle = lastCoord[2]
        const stub: Coord =
          typeof lastEle === 'number'
            ? [privacyStubs.endStub[0], privacyStubs.endStub[1], lastEle]
            : [privacyStubs.endStub[0], privacyStubs.endStub[1]]
        if (fastHaversineMeters(stub[0], stub[1], lastCoord[0], lastCoord[1]) > 1) {
          finalCoords.push(stub)
        }
      }

      const eleStats = computeElevationStats(finalCoords)
      const privacySanitized = Boolean(privacyStubs && privacyStubs.redactedCount > 0)
      if (isPreview) {
        return {
          coordinates: finalCoords,
          distanceM: Math.round(computeGeodesicLengthMeters(finalCoords)),
          ascentM: eleStats.ascentM,
          descentM: eleStats.descentM,
          privacySanitized: privacySanitized || undefined,
          source
        }
      }
      const audit = auditRouteRisks(gj, finalCoords, acceptedSegments)
      return {
        coordinates: finalCoords,
        distanceM: Math.round(computeGeodesicLengthMeters(finalCoords)),
        ascentM: eleStats.ascentM,
        descentM: eleStats.descentM,
        source,
        warning: baseWarning ?? audit.riskSummary,
        needsManualVerify: audit.needsManualVerify || undefined,
        privacySanitized: privacySanitized || undefined,
        risks: audit.risks.length > 0 ? audit.risks : undefined
      }
    }

    if (this.localRunning) {
      try {
        const url = `http://${LOCAL_HOST}:${LOCAL_PORT}/brouter?lonlats=${rawLonlats}${nogosQuery}&profile=${profileLocal}&alternativeidx=0&format=geojson`
        const res = await fetchWithProxy(url, { signal: makeSignal(isPreview ? 2500 : 12000) })
        if (res.ok) {
          const gj = (await res.json()) as GeoJSON.FeatureCollection
          const coords = extractLineCoords(gj)
          if (coords.length >= 2) {
            return finalizeGeoJsonRoute(gj, coords, 'local-brouter')
          }
        }
      } catch {
        if (externalSignal?.aborted) {
          return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
        }
        // Fall through to online BRouter
      }
    }

    const onlineBaseUrl = resolveOnlineBRouterUrl()
    const sanitized = sanitizeWaypointsForOnlineRouting(waypoints, privacyZones)
    const onlineLonlats = sanitized.sanitizedWaypoints
      .map((w) => `${w[0].toFixed(6)},${w[1].toFixed(6)}`)
      .join('|')

    // Fast path for live drag previews: bypass custom profile uploads & route semaphore using cached custom or compiled native profile
    if (isPreview) {
      try {
        const previewProfile = this.onlineProfileCache.get(`${profileMode}:${climbPref}`) ?? nativeProfile
        const url = `${onlineBaseUrl}?lonlats=${onlineLonlats}${nogosQuery}&profile=${previewProfile}&alternativeidx=0&format=geojson`
        const res = await fetchWithProxy(url, { signal: makeSignal(onlineTimeoutMs) })
        if (externalSignal?.aborted) {
          return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
        }
        if (res.ok) {
          const gj = (await res.json()) as GeoJSON.FeatureCollection
          const coords = extractLineCoords(gj)
          if (coords.length >= 2) {
            return finalizeGeoJsonRoute(gj, coords, 'online-brouter', undefined, sanitized)
          }
        }
      } catch {
        if (externalSignal?.aborted) {
          return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
        }
      }
      return {
        coordinates: waypoints,
        distanceM: Math.round(computeGeodesicLengthMeters(waypoints)),
        ascentM: 0,
        descentM: 0,
        source: 'direct'
      }
    }

    let lastErrText = ''
    let customSucceededRes: Response | null = null
    // Online BRouter fallback using our uploaded custom .brf profile (concurrency-limited & abortable)
    try {
      const cacheKey = `${profileMode}:${climbPref}`
      let profileOnline = await this.ensureOnlineCustomProfile(profileMode, climbPref)
      if (externalSignal?.aborted) {
        return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
      }

      try {
        let res = await this.runWithOnlineSlot(externalSignal, () => {
          const url = `${onlineBaseUrl}?lonlats=${onlineLonlats}${nogosQuery}&profile=${profileOnline}&alternativeidx=0&format=geojson`
          return fetchWithProxy(url, { signal: makeSignal(onlineTimeoutMs) })
        })

        if (!res.ok) {
          lastErrText = (await res.text().catch(() => '')).trim().slice(0, 160)
        }

        if (
          !res.ok &&
          profileOnline.startsWith('custom_') &&
          !externalSignal?.aborted &&
          (res.status === 404 || /profile.*not found|invalid profile/i.test(lastErrText))
        ) {
          this.onlineProfileCache.delete(cacheKey)
          profileOnline = await this.ensureOnlineCustomProfile(profileMode, climbPref)
          if (externalSignal?.aborted) {
            return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
          }
          res = await this.runWithOnlineSlot(externalSignal, () => {
            const url = `${onlineBaseUrl}?lonlats=${onlineLonlats}${nogosQuery}&profile=${profileOnline}&alternativeidx=0&format=geojson`
            return fetchWithProxy(url, { signal: makeSignal(onlineTimeoutMs) })
          })
          if (!res.ok) {
            lastErrText = (await res.text().catch(() => '')).trim().slice(0, 160)
          }
        }

        if (res.ok) {
          customSucceededRes = res
        }
      } catch (innerErr) {
        if (externalSignal?.aborted) throw innerErr
        lastErrText = `${(innerErr as Error).name || ''} ${(innerErr as Error).message || 'timeout'}`.trim()
      }

      if (customSucceededRes) {
        const gj = (await customSucceededRes.json()) as GeoJSON.FeatureCollection
        const coords = extractLineCoords(gj)
        if (coords.length >= 2) {
          return finalizeGeoJsonRoute(gj, coords, 'online-brouter', undefined, sanitized)
        }
      }

      // If custom profile hit watchdog/CPU timeout, network TimeoutError, or long span, fall back once to compiled native server profile
      if (
        !externalSignal?.aborted &&
        profileOnline !== nativeProfile &&
        (directSpanM > 80000 || /watchdog|timeout|aborted/i.test(lastErrText))
      ) {
        const fallbackRes = await this.runWithOnlineSlot(externalSignal, () => {
          const fallbackUrl = `${onlineBaseUrl}?lonlats=${onlineLonlats}${nogosQuery}&profile=${nativeProfile}&alternativeidx=0&format=geojson`
          return fetchWithProxy(fallbackUrl, { signal: makeSignal(22000) })
        })
        if (fallbackRes.ok) {
          const gj = (await fallbackRes.json()) as GeoJSON.FeatureCollection
          const coords = extractLineCoords(gj)
          if (coords.length >= 2) {
            return finalizeGeoJsonRoute(
              gj,
              coords,
              'online-brouter',
              '超长跨区路段已切换服务器高速路网模型算路',
              sanitized
            )
          }
        } else {
          lastErrText = (await fallbackRes.text().catch(() => '')).trim().slice(0, 160)
        }
      }
    } catch (err) {
      if (externalSignal?.aborted) {
        return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
      }
      const dist = computeGeodesicLengthMeters(waypoints)
      return {
        coordinates: waypoints,
        distanceM: Math.round(dist),
        ascentM: 0,
        descentM: 0,
        source: 'direct',
        warning: `BRouter 服务暂不可用 (${(err as Error).message})，已退回直连草线`
      }
    }

    const dist = computeGeodesicLengthMeters(waypoints)
    let warning = '当前区域暂无算路数据，已退回直连草线'
    if (/watchdog|timeout/i.test(lastErrText)) {
      warning = '单段跨度过大触发在线算路熔断，请补充中间途经点或启用离线引擎（已退回直连草线）'
    } else if (/not mapped|island|no route|disconnected/i.test(lastErrText)) {
      warning = '点位附近暂无连通道路，请调整至附近路网（已退回直连草线）'
    }

    return {
      coordinates: waypoints,
      distanceM: Math.round(dist),
      ascentM: 0,
      descentM: 0,
      source: 'direct',
      warning
    }
  }
}

function extractLineCoords(fc: GeoJSON.FeatureCollection): Coord[] {
  const coords: Coord[] = []
  for (const feat of fc.features ?? []) {
    if (!feat?.geometry) continue
    if (feat.geometry.type === 'LineString') {
      for (const c of feat.geometry.coordinates) {
        coords.push(typeof c[2] === 'number' ? ([c[0], c[1], c[2]] as Coord) : ([c[0], c[1]] as Coord))
      }
    } else if (feat.geometry.type === 'MultiLineString') {
      for (const line of feat.geometry.coordinates) {
        for (const c of line) {
          coords.push(typeof c[2] === 'number' ? ([c[0], c[1], c[2]] as Coord) : ([c[0], c[1]] as Coord))
        }
      }
    }
  }
  return coords
}
