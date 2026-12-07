import { execFile, spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { promisify } from 'util'
import JSZip from 'jszip'
import { computeElevationStats, computeGeodesicLengthMeters, fastHaversineMeters } from '../../shared/geo'
import type { BRouterStatus, Coord, RoutingMode } from '../../shared/types'
import { fetchWithProxy } from './net-fetch'

const execFileAsync = promisify(execFile)

const LOCAL_HOST = '127.0.0.1'
const LOCAL_PORT = 17777
const ONLINE_BROUTER_URL = 'https://brouter.de/brouter'
const BROUTER_RELEASE_ZIP = 'https://github.com/abrensch/brouter/releases/download/v1.7.10/brouter-1.7.10.zip'
const SEGMENTS_BASE_URL = 'https://brouter.de/brouter/segments4'
const PREVIEW_MAX_SPAN_M = 60000
const MAX_ONLINE_CONCURRENCY = 2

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

    // Copy custom RoadPlan profiles
    if (fs.existsSync(this.profilesDir)) {
      for (const f of fs.readdirSync(this.profilesDir)) {
        if (f.endsWith('.brf')) {
          fs.copyFileSync(path.join(this.profilesDir, f), path.join(this.baseDir, 'profiles2', f))
        }
      }
    }

    return this.getStatus()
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
    fs.mkdirSync(profDir, { recursive: true })
    if (fs.existsSync(this.profilesDir)) {
      for (const f of fs.readdirSync(this.profilesDir)) {
        if (f.endsWith('.brf')) {
          fs.copyFileSync(path.join(this.profilesDir, f), path.join(profDir, f))
        }
      }
    }
    const customProfDir = fs.existsSync(this.profilesDir) ? this.profilesDir : profDir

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
        customProfDir,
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

  private readProfileBrf(mode: 'cycle-frontage' | 'cycle-main'): string {
    const fileName = mode === 'cycle-frontage' ? 'cycling-frontage-first.brf' : 'cycling-main-road.brf'
    const candidates = [
      path.join(this.profilesDir, fileName),
      path.join(process.cwd(), 'resources', 'profiles', fileName)
    ]
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        return fs.readFileSync(p, 'utf8')
      }
    }
    return `---context:global\nassign validForBikes = true\nassign considerTurnRestrictions = false\n---context:way\nassign costfactor = if or highway=motorway|motorway_link motorroad=yes then 10000 else 1.1\n---context:node\nassign initialcost = 0\n`
  }

  private ensureOnlineCustomProfile(mode: 'cycle-frontage' | 'cycle-main'): Promise<string> {
    const cached = this.onlineProfileCache.get(mode)
    if (cached) return Promise.resolve(cached)

    const pending = this.onlineProfilePromises.get(mode)
    if (pending) return pending

    const brfContent = this.readProfileBrf(mode)
    const shortHash = crypto.createHash('sha256').update(brfContent).digest('hex').slice(0, 8)
    const customId = `custom_rp_${shortHash}`

    const job = (async () => {
      try {
        const res = await fetchWithProxy(`${ONLINE_BROUTER_URL}/profile/${customId}`, {
          method: 'POST',
          body: brfContent,
          signal: AbortSignal.timeout(8000)
        })
        if (res.ok) {
          const json = (await res.json()) as { profileid?: string; error?: string }
          if (json.profileid && !json.error) {
            this.onlineProfileCache.set(mode, json.profileid)
            return json.profileid
          }
        }
      } catch {
        // Fallback to trekking if custom profile upload is unavailable
      } finally {
        this.onlineProfilePromises.delete(mode)
      }
      return 'trekking'
    })()

    this.onlineProfilePromises.set(mode, job)
    return job
  }

  warmUpOnlineProfiles(): void {
    void this.ensureOnlineCustomProfile('cycle-frontage').catch(() => {})
    void this.ensureOnlineCustomProfile('cycle-main').catch(() => {})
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
    legs: { waypoints: [number, number][]; mode: RoutingMode }[]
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
          const res = await this.routeWithChunking(leg.waypoints, leg.mode, controller.signal, true)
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
    requestKey?: string
  ): Promise<{
    coordinates: Coord[]
    distanceM: number
    ascentM: number
    descentM: number
    source: 'local-brouter' | 'online-brouter' | 'direct'
    aborted?: boolean
    warning?: string
  }> {
    this.cancelPreview()
    let controller: AbortController | undefined
    if (requestKey) {
      const existing = this.activeRouteControllers.get(requestKey)
      if (existing) existing.abort()
      controller = new AbortController()
      this.activeRouteControllers.set(requestKey, controller)
    }

    try {
      const res = await this.routeWithChunking(waypoints, mode, controller?.signal, false)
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
    isPreview = false
  ): Promise<{
    coordinates: Coord[]
    distanceM: number
    ascentM: number
    descentM: number
    source: 'local-brouter' | 'online-brouter' | 'direct'
    aborted?: boolean
    warning?: string
  }> {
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
      const combinedCoords: Coord[] = []
      let source: 'local-brouter' | 'online-brouter' | 'direct' = 'local-brouter'
      let fallbackCount = 0
      let totalChunks = 0

      for (let i = 0; i < waypoints.length - 1; ) {
        const end = Math.min(waypoints.length - 1, i + 2)
        const chunk = waypoints.slice(i, end + 1)
        totalChunks += 1
        const res = await this.routeSingleSpan(chunk, mode, signal, isPreview)
        if (signal?.aborted || res.aborted) {
          return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
        }
        if (res.source === 'direct') fallbackCount++
        else if (res.source === 'online-brouter') source = 'online-brouter'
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
        const eleStats = computeElevationStats(combinedCoords)
        return {
          coordinates: combinedCoords,
          distanceM: Math.round(computeGeodesicLengthMeters(combinedCoords)),
          ascentM: eleStats.ascentM,
          descentM: eleStats.descentM,
          source: fallbackCount === totalChunks ? 'direct' : source,
          warning: fallbackCount > 0 ? '部分超长路段暂缺路网数据，已局部退回直连' : undefined
        }
      }
    }

    return this.routeSingleSpan(waypoints, mode, signal, isPreview)
  }

  private async routeSingleSpan(
    waypoints: [number, number][],
    mode: RoutingMode,
    externalSignal?: AbortSignal,
    isPreview = false
  ): Promise<{
    coordinates: Coord[]
    distanceM: number
    ascentM: number
    descentM: number
    source: 'local-brouter' | 'online-brouter' | 'direct'
    aborted?: boolean
    warning?: string
  }> {
    if (externalSignal?.aborted) {
      return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
    }

    const lonlats = waypoints.map((w) => `${w[0].toFixed(6)},${w[1].toFixed(6)}`).join('|')
    const profileMode: 'cycle-frontage' | 'cycle-main' =
      mode === 'cycle-main' ? 'cycle-main' : 'cycle-frontage'
    const profileLocal = profileMode === 'cycle-frontage' ? 'cycling-frontage-first' : 'cycling-main-road'
    const directSpanM = fastHaversineMeters(
      waypoints[0][0],
      waypoints[0][1],
      waypoints[waypoints.length - 1][0],
      waypoints[waypoints.length - 1][1]
    )
    const onlineTimeoutMs = isPreview ? 4200 : directSpanM > 100000 ? 24000 : 14000
    const nativeProfile = profileMode === 'cycle-main' ? 'fastbike-lowtraffic' : 'trekking'

    const makeSignal = (ms: number): AbortSignal => {
      const tSig = AbortSignal.timeout(ms)
      return externalSignal ? AbortSignal.any([externalSignal, tSig]) : tSig
    }

    if (this.localRunning) {
      try {
        const url = `http://${LOCAL_HOST}:${LOCAL_PORT}/brouter?lonlats=${lonlats}&profile=${profileLocal}&alternativeidx=0&format=geojson`
        const res = await fetchWithProxy(url, { signal: makeSignal(isPreview ? 2500 : 12000) })
        if (res.ok) {
          const gj = (await res.json()) as GeoJSON.FeatureCollection
          const coords = extractLineCoords(gj)
          if (coords.length >= 2) {
            const eleStats = computeElevationStats(coords)
            return {
              coordinates: coords,
              distanceM: Math.round(computeGeodesicLengthMeters(coords)),
              ascentM: eleStats.ascentM,
              descentM: eleStats.descentM,
              source: 'local-brouter'
            }
          }
        }
      } catch {
        if (externalSignal?.aborted) {
          return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
        }
        // Fall through to online BRouter
      }
    }

    // Fast path for live drag previews: bypass custom profile uploads & route semaphore using compiled native profile
    if (isPreview) {
      try {
        const url = `${ONLINE_BROUTER_URL}?lonlats=${lonlats}&profile=${nativeProfile}&alternativeidx=0&format=geojson`
        const res = await fetchWithProxy(url, { signal: makeSignal(onlineTimeoutMs) })
        if (externalSignal?.aborted) {
          return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
        }
        if (res.ok) {
          const gj = (await res.json()) as GeoJSON.FeatureCollection
          const coords = extractLineCoords(gj)
          if (coords.length >= 2) {
            const eleStats = computeElevationStats(coords)
            return {
              coordinates: coords,
              distanceM: Math.round(computeGeodesicLengthMeters(coords)),
              ascentM: eleStats.ascentM,
              descentM: eleStats.descentM,
              source: 'online-brouter'
            }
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
    // Online BRouter fallback using our uploaded custom .brf profile (concurrency-limited & abortable)
    try {
      let profileOnline = await this.ensureOnlineCustomProfile(profileMode)
      if (externalSignal?.aborted) {
        return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
      }

      let res = await this.runWithOnlineSlot(externalSignal, () => {
        const url = `${ONLINE_BROUTER_URL}?lonlats=${lonlats}&profile=${profileOnline}&alternativeidx=0&format=geojson`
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
        this.onlineProfileCache.delete(profileMode)
        profileOnline = await this.ensureOnlineCustomProfile(profileMode)
        if (externalSignal?.aborted) {
          return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
        }
        res = await this.runWithOnlineSlot(externalSignal, () => {
          const url = `${ONLINE_BROUTER_URL}?lonlats=${lonlats}&profile=${profileOnline}&alternativeidx=0&format=geojson`
          return fetchWithProxy(url, { signal: makeSignal(onlineTimeoutMs) })
        })
        if (!res.ok) {
          lastErrText = (await res.text().catch(() => '')).trim().slice(0, 160)
        }
      }

      if (res.ok) {
        const gj = (await res.json()) as GeoJSON.FeatureCollection
        const coords = extractLineCoords(gj)
        if (coords.length >= 2) {
          const eleStats = computeElevationStats(coords)
          return {
            coordinates: coords,
            distanceM: Math.round(computeGeodesicLengthMeters(coords)),
            ascentM: eleStats.ascentM,
            descentM: eleStats.descentM,
            source: 'online-brouter'
          }
        }
      }

      // If custom profile hit watchdog/CPU timeout or long span, fall back once to compiled native server profile
      if (
        !externalSignal?.aborted &&
        profileOnline !== nativeProfile &&
        (directSpanM > 80000 || /watchdog|timeout/i.test(lastErrText))
      ) {
        const fallbackRes = await this.runWithOnlineSlot(externalSignal, () => {
          const fallbackUrl = `${ONLINE_BROUTER_URL}?lonlats=${lonlats}&profile=${nativeProfile}&alternativeidx=0&format=geojson`
          return fetchWithProxy(fallbackUrl, { signal: makeSignal(22000) })
        })
        if (fallbackRes.ok) {
          const gj = (await fallbackRes.json()) as GeoJSON.FeatureCollection
          const coords = extractLineCoords(gj)
          if (coords.length >= 2) {
            const eleStats = computeElevationStats(coords)
            return {
              coordinates: coords,
              distanceM: Math.round(computeGeodesicLengthMeters(coords)),
              ascentM: eleStats.ascentM,
              descentM: eleStats.descentM,
              source: 'online-brouter',
              warning: '超长跨区路段已切换服务器高速路网模型算路'
            }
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
