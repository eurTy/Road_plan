import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { LocalRoadMap } from '../../shared/types'
import type { NativeRouting } from './native-routing'
import { fetchWithProxy, untilCancelled } from './net-fetch'
import { planRegionalExtracts, REGIONAL_EXTRACT_INDEX_URL, RegionalCoverageError, type RegionalExtract } from './region-catalog'

type Point = [number, number]
export type CoverageBounds = [west: number, south: number, east: number, north: number]
type CachedGraph = { key: string; bounds: CoverageBounds[]; map: LocalRoadMap }
interface SharedJob<T> {
  controller: AbortController
  promise: Promise<T>
  users: number
  settled: boolean
}
interface PreparationFailure {
  error: unknown
  retryAt: number
}
const MiB = 1024 * 1024
const archiveLimit = 512 * MiB
const routeLimit = 1024 * MiB
const catalogLimit = 24 * MiB
const preparationTimeoutMs = 8 * 60_000
const retryDelayMs = 30_000
const preparationQueueLimit = 8
const sourceOrigin = 'https://download.geofabrik.de'
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

async function request(url: string, signal: AbortSignal): Promise<Response> {
  // Requests contain only the public index or a regional extract URL.
  const address = new URL(url)
  if (address.origin !== sourceOrigin || address.username || address.password || address.search || address.hash) {
    throw new Error('路网下载地址无效')
  }
  const response = await fetchWithProxy(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
  if (!response.ok || !response.body || (response.url && new URL(response.url).origin !== sourceOrigin)) {
    await response.body?.cancel()
    throw new Error(`公开 OSM 数据下载失败（HTTP ${response.status}）`)
  }
  return response
}

async function* limitedBody(response: Response, limit: number) {
  const length = Number(response.headers.get('content-length'))
  if (length > limit) {
    await response.body?.cancel()
    throw new Error('所需路网数据超过单次下载上限，请分段准备或手动导入 OSM 文件')
  }
  const reader = response.body!.getReader()
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > limit) throw new Error('所需路网数据超过单次下载上限，请分段准备或手动导入 OSM 文件')
      yield value
    }
    if (!received) throw new Error('下载的 OSM 数据为空')
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function readCatalog(signal: AbortSignal): Promise<unknown> {
  const response = await request(REGIONAL_EXTRACT_INDEX_URL, signal)
  const chunks: Uint8Array[] = []
  for await (const bytes of limitedBody(response, catalogLimit)) chunks.push(bytes)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function isPbf(file: string): Promise<boolean> {
  const handle = await open(file, 'r')
  try {
    const prefix = Buffer.alloc(64)
    const { bytesRead } = await handle.read(prefix)
    // A PBF starts with a big-endian BlobHeader size and an OSMHeader type field.
    const size = prefix.readUInt32BE(0)
    return bytesRead > 16 && size >= 12 && size <= 64 * 1024 &&
      prefix.subarray(4, Math.min(bytesRead, 4 + size)).includes(Buffer.from('OSMHeader'))
  } finally {
    await handle.close()
  }
}

export function coverageContainsPoints(points: readonly Point[], bounds: readonly CoverageBounds[], margin = 0.1): boolean {
  // Keep nearby approaches outside the nominal border eligible, including at high latitudes.
  return points.every(([lon, lat]) => {
    const horizontal = margin / Math.max(0.005, Math.cos(lat * Math.PI / 180))
    return bounds.some(([west, south, east, north]) => lat >= south - margin && lat <= north + margin &&
      [lon, lon + 360, lon - 360].some(x => x >= west - horizontal && x <= east + horizontal))
  })
}

function startJob<T>(run: (signal: AbortSignal) => Promise<T>): SharedJob<T> {
  const controller = new AbortController()
  const job = {
    controller, users: 0, settled: false,
    promise: Promise.resolve().then(() => run(controller.signal)).finally(() => { job.settled = true })
  }
  return job
}

async function joinJob<T>(job: SharedJob<T>, signal: AbortSignal): Promise<T> {
  job.users++
  try {
    return await untilCancelled(job.promise, signal)
  } finally {
    if (--job.users === 0 && !job.settled) job.controller.abort()
  }
}

export class RegionalRouting {
  private readonly sources: string
  private readonly graphs: string
  private index?: Promise<CachedGraph[]>
  private catalog?: { data: unknown; at: number }
  private catalogJob?: SharedJob<unknown>
  private catalogFailure?: PreparationFailure
  private readonly preparations = new Map<string, SharedJob<string>>()
  private readonly failures = new Map<string, PreparationFailure>()
  private queue = Promise.resolve()
  private waiting = 0

  constructor(private readonly root: string, private readonly native: NativeRouting) {
    this.sources = path.join(root, 'sources')
    this.graphs = path.join(root, 'graphs')
  }

  private async readGraphs(): Promise<CachedGraph[]> {
    const entries = await readdir(this.graphs).catch(() => [])
    const graphs = await Promise.all(entries.filter(entry => /^[a-f\d]{24}\.json$/.test(entry)).map(async (entry) => {
      try {
        const graph = JSON.parse(await readFile(path.join(this.graphs, entry), 'utf8')) as CachedGraph
        if (entry !== graph.key + '.json' || !Array.isArray(graph.bounds) || !graph.bounds.length ||
            !Array.isArray(graph.map?.sources)) return
        await stat(this.filename(graph.key))
        return graph
      } catch { return }
    }))
    return graphs.filter((graph): graph is CachedGraph => !!graph)
  }

  private filename(key: string): string {
    return path.join(this.graphs, key + '.rpg')
  }

  private list(): Promise<CachedGraph[]> {
    return this.index ??= this.readGraphs()
  }

  async forPoints(points: Point[]): Promise<string[]> {
    return (await this.list()).filter(graph => coverageContainsPoints(points, graph.bounds))
      .sort((a, b) => a.map.segments - b.map.segments).map(graph => this.filename(graph.key))
  }

  async maps(): Promise<LocalRoadMap[]> {
    return (await this.list()).map(graph => graph.map)
  }

  get busy(): boolean {
    return this.waiting > 0 || this.preparations.size > 0
  }

  private async getCatalog(signal: AbortSignal): Promise<unknown> {
    if (this.catalog && Date.now() - this.catalog.at < 24 * 60 * 60_000) return this.catalog.data
    if (this.catalogFailure && this.catalogFailure.retryAt > Date.now()) throw this.catalogFailure.error
    if (!this.catalogJob || this.catalogJob.controller.signal.aborted) {
      const job = startJob(async (jobSignal) => {
        try {
          const data = await readCatalog(AbortSignal.any([jobSignal, AbortSignal.timeout(30_000)]))
          this.catalog = { data, at: Date.now() }
          return data
        } catch (error) {
          if (!jobSignal.aborted) this.catalogFailure = { error, retryAt: Date.now() + retryDelayMs }
          throw error
        } finally {
          if (this.catalogJob === job) this.catalogJob = undefined
        }
      })
      this.catalogJob = job
    }
    return joinJob(this.catalogJob, signal)
  }

  async prepare(routes: Point[][], requestSignal?: AbortSignal): Promise<string> {
    if (!Array.isArray(routes) || !routes.length || routes.length > 128 || routes.some(route =>
      !Array.isArray(route) || route.length < 2 || route.length > 512 || route.some(point =>
        !Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite) ||
        Math.abs(point[0]) > 180 || Math.abs(point[1]) > 90))) throw new Error('路线点位无效')
    if (!this.native.available) throw new Error('本地 Go 算路引擎未就绪')
    const timeout = AbortSignal.timeout(preparationTimeoutMs)
    const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout
    signal.throwIfAborted()
    this.waiting++
    try {
      const catalog = await this.getCatalog(signal)
      const extracts = new Map<string, RegionalExtract>()
      for (const points of routes) {
        for (const extract of planRegionalExtracts(catalog, points)) extracts.set(extract.id, extract)
      }
      if (!extracts.size || extracts.size > 8) throw new RegionalCoverageError('too-many')
      const selected = [...extracts.values()].sort((a, b) => a.id.localeCompare(b.id))
      const key = digest(selected.map(region => region.url).join('\n'))
      if ((await this.list()).some(graph => graph.key === key)) return this.filename(key)
      signal.throwIfAborted()
      const failure = this.failures.get(key)
      if (requestSignal && failure && failure.retryAt > Date.now()) throw failure.error
      let job = this.preparations.get(key)
      if (!job || job.controller.signal.aborted) {
        if (!job && this.preparations.size >= preparationQueueLimit) throw new Error('同时准备的路网较多，请稍后重试')
        const previous = this.queue
        const next = startJob(async (jobSignal) => {
          try {
            await untilCancelled(previous, jobSignal)
            jobSignal.throwIfAborted()
            await this.build(selected, key, jobSignal)
            this.failures.delete(key)
            return this.filename(key)
          } catch (error) {
            if (!jobSignal.aborted) {
              if (this.failures.size >= 256) this.failures.clear()
              this.failures.set(key, { error, retryAt: Date.now() + retryDelayMs })
            }
            throw error
          } finally {
            if (this.preparations.get(key) === next) this.preparations.delete(key)
          }
        })
        this.preparations.set(key, next)
        this.queue = Promise.allSettled([previous, next.promise]).then(() => undefined)
        job = next
      }
      return await joinJob(job, signal)
    } catch (error) {
      if (error instanceof RegionalCoverageError) {
        throw new Error(error.reason === 'unsupported' ? '公开 OSM 区域目录暂未覆盖这些点位' :
          '本段涉及的路网区域过多，请缩短分段后重算')
      }
      if (timeout.aborted && !requestSignal?.aborted) throw new Error('准备公开路网超时，请稍后重算')
      throw error
    } finally {
      this.waiting--
    }
  }

  private async build(selected: RegionalExtract[], key: string, signal: AbortSignal): Promise<void> {
    await mkdir(this.sources, { recursive: true })
    await mkdir(this.graphs, { recursive: true })
    const staged = path.join(this.graphs, key + '.' + randomUUID())
    const manifest = staged + '.json'
    const downloaded: string[] = []
    let validated = false
    try {
      let used = 0
      const files: string[] = []
      for (const region of selected) {
        const readable = region.id.replace(/[^a-z0-9_-]/gi, '-').slice(0, 80)
        const file = path.join(this.sources, `${readable}-${digest(region.url).slice(0, 8)}.osm.pbf`)
        const cached = await stat(file).catch(() => undefined)
        if (cached && cached.size > 0 && await isPbf(file)) used += cached.size
        else {
          const pending = file + '.' + randomUUID() + '.part'
          try {
            const response = await request(region.url, signal)
            await pipeline(Readable.from(limitedBody(response, Math.min(archiveLimit, routeLimit - used))),
              createWriteStream(pending, { flags: 'wx' }), { signal })
            if (!(await isPbf(pending))) throw new Error('下载结果不是可识别的 OSM PBF 路网')
            used += (await stat(pending)).size
            await rename(pending, file)
            downloaded.push(file)
          } finally {
            await rm(pending, { force: true })
          }
        }
        if (used > routeLimit) throw new Error('本次路网超过导入上限，请分段准备')
        files.push(file)
      }
      await this.native.importRoadMap(staged, files, signal)
      const map = await this.native.localMap(staged, signal)
      if (!map?.segments) throw new Error('下载的区域路网没有可骑道路')
      validated = true
      signal.throwIfAborted()
      await writeFile(manifest, JSON.stringify({ key, bounds: selected.flatMap(region => region.bounds), map } satisfies CachedGraph))
      await rename(staged, this.filename(key))
      await rename(manifest, path.join(this.graphs, key + '.json'))
      this.index = undefined
    } finally {
      await rm(staged, { force: true })
      await rm(manifest, { force: true })
      if (!validated) await Promise.all(downloaded.map(file => rm(file, { force: true })))
    }
  }
}
