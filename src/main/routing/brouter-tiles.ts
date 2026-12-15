import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import { fetchWithProxy, untilCancelled } from './net-fetch'

const segmentUrl = 'https://brouter.de/brouter/segments4/'
const tileDegrees = 5
const tileNamePattern = /^([EW])(\d{1,3})_([NS])(\d{1,2})\.rd5$/
const degreeCount = 25
const tileHeaderSize = degreeCount * 8
const tileFooterSize = 12 + degreeCount * 4
const maxTileBytes = 1024 ** 3
const lookupMajor = 11
const queueTimeoutMs = 120_000
const idleTimeoutMs = 30_000
const concurrentDownloads = 2
const mebibyte = 1024 ** 2
const defaultLimitMiB = 1024
const shrinkRatio = 0.85
const cacheIndexName = 'rd5-cache.json'
const lockedFileRetryMs = 250
const lockedFileRetryBudgetMs = 10_000
const bundledCore = ['E115_N20.rd5', 'E115_N25.rd5']

export interface BRouterTileProgress {
  tile: string
  receivedBytes: number
  totalBytes?: number
}

export type BRouterTileLimitMiB = 512 | 1024 | 2048

export interface BRouterCachedTile {
  name: string
  sizeBytes: number
  downloadedAt: number
  lastUsedAt: number
  active?: boolean
}

export interface BRouterTileCacheStatus {
  usageBytes: number
  limitMiB: BRouterTileLimitMiB
  entries: BRouterCachedTile[]
}

interface TileCacheIndex {
  limitMiB: BRouterTileLimitMiB
  entries: Map<string, BRouterCachedTile>
  trimPending: boolean
}

function isTileLimit(value: unknown): value is BRouterTileLimitMiB {
  return value === 512 || value === 1024 || value === 2048
}

function assertTileName(name: string): void {
  if (!isBRouterTileName(name)) throw new Error(`无效的 BRouter 瓦片名 ${name}`)
}

function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function lockedFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'EBUSY' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))
}

async function tileIdentity(file: string): Promise<string | null | undefined> {
  const status = await stat(file).catch((error: unknown) => {
    if (missingFile(error)) return undefined
    if (lockedFile(error)) return null
    throw error
  })
  if (status === null) return null
  if (!status?.isFile()) return
  return [status.dev, status.ino, status.size, status.birthtimeMs, status.mtimeMs, status.ctimeMs].join('/')
}

async function listTiles(directory: string): Promise<string[]> {
  const files = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (missingFile(error)) return []
    throw error
  })
  return files.filter((file) => file.isFile() && isBRouterTileName(file.name)).map((file) => file.name)
}

type TileProgressListener = (progress: BRouterTileProgress) => void
type Coordinate = readonly [number, number]

function wrapLongitude(lon: number): number {
  if (lon >= -180 && lon < 180) return lon
  return ((lon + 180) % 360 + 360) % 360 - 180
}

export function brouterTileName(lon: number, lat: number): string {
  if (!Number.isFinite(lon) || Math.abs(lon) > 180 || !Number.isFinite(lat) || Math.abs(lat) > 90) {
    throw new RangeError('路线坐标超出 WGS-84 经纬度范围')
  }
  const west = Math.floor(wrapLongitude(lon) / tileDegrees) * tileDegrees
  const south = Math.min(85, Math.floor(lat / tileDegrees) * tileDegrees)
  return `${west < 0 ? 'W' : 'E'}${Math.abs(west)}_${south < 0 ? 'S' : 'N'}${Math.abs(south)}.rd5`
}

export function isBRouterTileName(name: string): boolean {
  const fields = tileNamePattern.exec(name)
  if (!fields) return false
  const [, ew, lon, ns, lat] = fields
  const west = Number(lon) * (ew === 'W' ? -1 : 1)
  const south = Number(lat) * (ns === 'S' ? -1 : 1)
  return Math.abs(west) <= 180 && Math.abs(south) <= 90 && brouterTileName(west, south) === name
}

function addBoundaryCrossings(crossings: number[], start: number, end: number): void {
  const min = Math.min(start, end)
  const max = Math.max(start, end)
  for (let edge = (Math.floor(min / tileDegrees) + 1) * tileDegrees; edge < max; edge += tileDegrees) {
    crossings.push((edge - start) / (end - start))
  }
}

/** Includes endpoint tiles, then tiles intersected by the intervening line segments. */
export function brouterTileNames(points: readonly Coordinate[]): string[] {
  const tiles = new Set(points.map(([lon, lat]) => brouterTileName(lon, lat)))
  for (let index = 1; index < points.length; index++) {
    const [startLon, startLat] = points[index - 1]
    const [endLon, endLat] = points[index]
    const deltaLon = wrapLongitude(endLon - startLon)
    const deltaLat = endLat - startLat
    const crossings = [0, 1]
    addBoundaryCrossings(crossings, startLon, startLon + deltaLon)
    addBoundaryCrossings(crossings, startLat, endLat)
    crossings.sort((a, b) => a - b)
    for (let edge = 1; edge < crossings.length; edge++) {
      if (crossings[edge] - crossings[edge - 1] <= Number.EPSILON) continue
      const sample = (crossings[edge] + crossings[edge - 1]) / 2
      const lon = wrapLongitude(startLon + sample * deltaLon)
      const lat = startLat + sample * deltaLat
      tiles.add(brouterTileName(lon, lat))
    }
  }
  return [...tiles]
}

function brouterCrc(data: Uint8Array): number {
  return (~crc32(data)) >>> 0
}

async function readExactly(file: FileHandle, buffer: Buffer, offset: number): Promise<void> {
  let filled = 0
  while (filled < buffer.length) {
    const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, offset + filled)
    if (!bytesRead) throw new Error('RD5 文件提前结束')
    filled += bytesRead
  }
}

async function verifyCells(
  file: FileHandle,
  start: number,
  length: number,
  cellIndex: Buffer,
  signal: AbortSignal
): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.min(1024 ** 2, length - cellIndex.length))
  let batchStart = 0
  let batchEnd = 0
  let previous = cellIndex.length
  for (let entry = 0; entry < cellIndex.length; entry += 4) {
    const end = cellIndex.readUInt32BE(entry)
    if (end === previous) continue
    if (end - previous < 4 || end > length) throw new Error('RD5 单元索引错误')

    let crc = 0
    for (let position = previous; position < end;) {
      if (position >= batchEnd || (position >= end - 4 && batchEnd < end)) {
        signal.throwIfAborted()
        const size = Math.min(buffer.length, length - position)
        await readExactly(file, buffer.subarray(0, size), start + position)
        batchStart = position
        batchEnd = position + size
      }
      if (position >= end - 4) {
        const stored = buffer.readUInt32BE(position - batchStart)
        if (stored !== ((~crc ^ 2) >>> 0)) throw new Error('RD5 单元校验失败')
        break
      }
      const next = Math.min(batchEnd, end - 4)
      crc = crc32(buffer.subarray(position - batchStart, next - batchStart), crc)
      position = next
    }
    previous = end
  }
  if (previous !== length) throw new Error('RD5 单元索引长度错误')
}

async function validateTile(path: string, size: number, version: number, signal?: AbortSignal): Promise<void> {
  if (size < tileHeaderSize || size > maxTileBytes) throw new Error('RD5 文件大小不合法')
  const file = await open(path, 'r')
  try {
    signal?.throwIfAborted()
    const header = Buffer.allocUnsafe(tileHeaderSize)
    await readExactly(file, header, 0)
    if (header.readInt16BE(0) !== version) throw new Error('RD5 与 BRouter 路网标签版本不兼容')
    const ends = Array.from({ length: degreeCount }, (_, i) => header.readUIntBE(i * 8 + 2, 6))
    let start = tileHeaderSize
    for (const end of ends) {
      if (end < start || end > size) throw new Error('RD5 分区索引错误')
      start = end
    }
    if (start === size) {
      if (signal) throw new Error('RD5 下载缺少校验文件尾')
      return // Older on-disk BRouter exports lack the checksum footer.
    }
    if (size - start < tileFooterSize) throw new Error('RD5 文件尾不完整')

    const footer = Buffer.allocUnsafe(tileFooterSize)
    await readExactly(file, footer, start)
    const checksumType = (brouterCrc(header) ^ footer.readUInt32BE(8)) >>> 0
    if (checksumType !== 0 && checksumType !== 2) throw new Error('RD5 分区索引校验失败')
    const cellsPerDegree = checksumType === 2 ? 32 : 80
    const cellIndex = Buffer.allocUnsafe(cellsPerDegree ** 2 * 4)
    start = tileHeaderSize
    for (const [index, end] of ends.entries()) {
      signal?.throwIfAborted()
      if (end === start) continue
      if (end - start < cellIndex.length) throw new Error('RD5 单元索引不完整')
      await readExactly(file, cellIndex, start)
      if (brouterCrc(cellIndex) !== footer.readUInt32BE(12 + index * 4)) {
        throw new Error('RD5 单元索引校验失败')
      }
      if (signal && checksumType === 2) await verifyCells(file, start, end - start, cellIndex, signal)
      start = end
    }
  } finally {
    await file.close()
  }
}

class InterruptedDownload extends Error {}

async function* readDownload(
  body: ReadableStream<Uint8Array>,
  totalBytes: number | undefined,
  signal: AbortSignal,
  onProgress: (bytes: number) => void,
  onData: () => void
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  const cancel = () => { void reader.cancel(signal.reason).catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  let received = 0
  let nextUpdate = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read().catch((cause: unknown) => {
        throw new InterruptedDownload('RD5 网络流中断', { cause })
      })
      signal.throwIfAborted()
      if (done) break
      if (value.byteLength) onData()
      received += value.byteLength
      if (received > maxTileBytes || (totalBytes !== undefined && received > totalBytes)) {
        throw new Error('RD5 下载数据超过声明大小')
      }
      yield value
      if (Date.now() >= nextUpdate) {
        onProgress(received)
        nextUpdate = Date.now() + 100
      }
    }
    onProgress(received)
  } finally {
    signal.removeEventListener('abort', cancel)
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

interface PendingTile {
  controller: AbortController
  work: Promise<string>
  subscribers: number
  progress: BRouterTileProgress
  listeners: Set<TileProgressListener>
}

export class BRouterTileCache {
  private graphRevision = 0
  get revision(): number { return this.graphRevision }
  private readonly downloads = new Map<string, PendingTile>()
  private readonly validated = new Map<string, string>()
  private readonly waitingForSlot = new Set<() => void>()
  private readonly protectedTiles = new Set<string>()
  private readonly reserved = new Map<string, number>()
  private readonly deferredRemovals = new Map<string, { identity: string; retryUntil: number }>()
  private deletionRetry?: ReturnType<typeof setTimeout>
  private lruRetryUntil = 0
  private activeDownloads = 0
  private activeSolves = 0
  private version?: Promise<number>
  private index?: Promise<TileCacheIndex>
  private mutations = Promise.resolve()

  constructor(
    private readonly cacheDir: string,
    private readonly bundledDir?: string,
    private readonly lookupFile?: string
  ) {
    if (bundledDir) for (const name of bundledCore) this.protectedTiles.add(name)
  }

  reserve(names: Iterable<string> = []): { add: (tiles: Iterable<string>) => void; release: () => Promise<void> } {
    const held = new Set<string>()
    let released = false
    const add = (tiles: Iterable<string>) => {
      if (released) return
      const unique = new Set(tiles)
      for (const name of unique) assertTileName(name)
      for (const name of unique) {
        if (held.has(name)) continue
        held.add(name)
        this.reserved.set(name, (this.reserved.get(name) ?? 0) + 1)
      }
    }
    add(names)
    return { add, release: async () => {
      if (released) return
      released = true
      for (const name of held) {
        const count = this.reserved.get(name)!
        if (count === 1) this.reserved.delete(name)
        else this.reserved.set(name, count - 1)
      }
      await this.trimReleasedTiles()
    } }
  }

  /** The server can read detour tiles outside the requested waypoint corridor. */
  async beginSolve(): Promise<() => Promise<void>> {
    this.activeSolves++
    await this.mutations // Let any unlink that already started finish before handing work to Java.
    let released = false
    return async () => {
      if (released) return
      released = true
      this.activeSolves--
      await this.trimReleasedTiles()
    }
  }

  async getStatus(): Promise<BRouterTileCacheStatus> {
    return this.serialize(async () => {
      const index = await this.getIndex()
      const refreshed = await this.refreshEntries(index)
      const trimmed = await this.trim(index)
      if (refreshed || trimmed) await this.saveIndex(index).catch(() => undefined)
      const entries = [...index.entries.values()].sort((a, b) => a.name.localeCompare(b.name)).map((entry) => ({
        ...entry, active: this.isActive(entry.name) || undefined
      }))
      return { usageBytes: this.usage(index), limitMiB: index.limitMiB, entries }
    })
  }

  async setLimitMiB(limit: unknown): Promise<void> {
    if (!isTileLimit(limit)) throw new Error('离线路网缓存上限必须为 512 MiB、1 GiB 或 2 GiB')
    await this.serialize(async () => {
      const index = await this.getIndex()
      const previous = index.limitMiB
      const pending = index.trimPending
      index.limitMiB = limit
      if (limit > previous) index.trimPending = false
      // Save the new setting before deleting files. A write error must not silently change the limit.
      try {
        await this.saveIndex(index)
      } catch (error) {
        index.limitMiB = previous
        index.trimPending = pending
        throw error
      }
      await this.refreshEntries(index)
      await this.trim(index)
      await this.saveIndex(index)
    })
  }

  async delete(name: string): Promise<boolean> {
    assertTileName(name)
    return this.serialize(async () => {
      const index = await this.getIndex()
      if (this.protectedTiles.has(name) || this.isActive(name)) return false
      if (!index.entries.has(name)) await this.refreshEntries(index)
      const result = await this.removeEntry(index, name, true)
      if (result === 'removed' || this.deferredRemovals.has(name)) await this.saveIndex(index)
      return result === 'removed'
    })
  }

  async clear(): Promise<number> {
    return this.serialize(async () => {
      const index = await this.getIndex()
      await this.refreshEntries(index)
      let removed = 0
      for (const name of index.entries.keys()) {
        if (await this.removeEntry(index, name, true).catch(() => 'skipped') === 'removed') removed++
      }
      if (removed || this.deferredRemovals.size) await this.saveIndex(index)
      return removed
    })
  }

  async touch(names: Iterable<string>): Promise<void> {
    const unique = new Set(names)
    if (!unique.size) return
    for (const name of unique) assertTileName(name)
    await this.serialize(async () => {
      const index = await this.getIndex()
      let changed = false
      const now = Date.now()
      for (const name of unique) {
        const entry = index.entries.get(name)
        if (!entry || entry.lastUsedAt === now) continue
        entry.lastUsedAt = now
        changed = true
      }
      if (changed) await this.saveIndex(index)
    }).catch(() => undefined)
  }

  async has(name: string, touch = true): Promise<boolean> {
    return Boolean(await this.find(name, touch))
  }

  async ensure(name: string, signal?: AbortSignal, onProgress?: TileProgressListener): Promise<string> {
    signal?.throwIfAborted()
    const existing = await this.find(name)
    signal?.throwIfAborted()
    if (existing) return existing

    let job = this.downloads.get(name)
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController()
      const progress = { tile: name, receivedBytes: 0 }
      const listeners = new Set<TileProgressListener>()
      const work = this.download(name, controller.signal, (update) => {
        Object.assign(progress, update)
        for (const listener of listeners) this.publish(listener, { ...progress })
      })
      job = { controller, work, subscribers: 0, progress, listeners }
      this.downloads.set(name, job)
      const cleanup = () => {
        if (this.downloads.get(name)?.work === work) this.downloads.delete(name)
      }
      void work.then(cleanup, cleanup)
    }

    const listener = onProgress ? (progress: BRouterTileProgress) => onProgress(progress) : undefined
    job.subscribers++
    if (listener) {
      job.listeners.add(listener)
      this.publish(listener, { ...job.progress })
    }
    try {
      return await untilCancelled(job.work, signal)
    } finally {
      if (listener) job.listeners.delete(listener)
      job.subscribers--
      if (job.subscribers === 0 && this.downloads.get(name) === job) {
        job.controller.abort()
        await job.work.catch(() => undefined)
      }
    }
  }

  private publish(listener: TileProgressListener, progress: BRouterTileProgress): void {
    try {
      listener(progress)
    } catch {
      // Progress delivery is independent of the download and other subscribers.
    }
  }

  private getVersion(): Promise<number> {
    if (!this.lookupFile) return Promise.resolve(lookupMajor)
    const lookupFile = this.lookupFile
    this.version ??= readFile(lookupFile, 'utf8').then((contents) => {
      const version = /^---lookupversion:(\d+)\s*$/m.exec(contents)
      if (!version) throw new Error('无法识别 BRouter 路网标签版本')
      return Number(version[1])
    }).catch((error: unknown) => {
      this.version = undefined
      throw error
    })
    return this.version
  }

  async find(name: string, touch = true): Promise<string | undefined> {
    assertTileName(name)
    return this.serialize(async () => {
      for (const directory of [this.cacheDir, this.bundledDir]) {
        if (!directory) continue
        const path = join(directory, name)
        try {
          const status = await stat(path)
          if (!status.isFile()) continue
          const version = await this.getVersion()
          const fingerprint = this.fingerprint(status, version)
          if (this.validated.get(path) !== fingerprint) {
            await validateTile(path, status.size, version)
            if (this.validated.has(path)) this.graphRevision++
            this.validated.set(path, fingerprint)
          }
          if (touch && directory === this.cacheDir && !this.protectedTiles.has(name)) {
            await this.recordUse(name, status).catch(() => undefined)
          }
          return path
        } catch {
          if (this.validated.delete(path)) this.graphRevision++
        }
      }
      return undefined
    })
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.mutations.then(task)
    this.mutations = next.then(() => undefined, () => undefined)
    return next
  }

  private getIndex(): Promise<TileCacheIndex> {
    this.index ??= this.loadIndex().catch((error: unknown) => {
      this.index = undefined
      throw error
    })
    return this.index
  }

  private async loadIndex(): Promise<TileCacheIndex> {
    if (this.bundledDir) {
      for (const name of await listTiles(this.bundledDir)) this.protectedTiles.add(name)
    }
    const index: TileCacheIndex = { limitMiB: defaultLimitMiB, entries: new Map(), trimPending: false }
    const raw = await readFile(join(this.cacheDir, cacheIndexName), 'utf8').catch((error: unknown) => {
      if (missingFile(error)) return undefined
      throw error
    })
    try {
      const saved = raw ? JSON.parse(raw) : undefined
      if (isTileLimit(saved?.limitMiB)) index.limitMiB = saved.limitMiB
      index.trimPending = saved?.trimPending === true
      for (const pending of Array.isArray(saved?.pendingDeletes) ? saved.pendingDeletes : []) {
        if (typeof pending?.name === 'string' && isBRouterTileName(pending.name) &&
            typeof pending.identity === 'string' && !this.protectedTiles.has(pending.name)) {
          this.deferredRemovals.set(pending.name, { identity: pending.identity, retryUntil: 0 })
        }
      }
      for (const entry of Array.isArray(saved?.entries) ? saved.entries : []) {
        if (!entry || typeof entry.name !== 'string' || !isBRouterTileName(entry.name) ||
            !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0 ||
            !Number.isFinite(entry.downloadedAt) || !Number.isFinite(entry.lastUsedAt)) continue
        const { name, sizeBytes, downloadedAt, lastUsedAt } = entry
        index.entries.set(name, { name, sizeBytes, downloadedAt, lastUsedAt })
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    await this.refreshEntries(index)
    if (await this.retryManualRemovals(index)) await this.saveIndex(index)
    return index
  }

  private async refreshEntries(index: TileCacheIndex): Promise<boolean> {
    const files = (await listTiles(this.cacheDir)).filter((name) => !this.protectedTiles.has(name))
    const seen = new Set<string>()
    let changed = false
    for (const name of files) {
      const status = await stat(join(this.cacheDir, name)).catch((error: unknown) => {
        if (missingFile(error)) return undefined
        throw error
      })
      if (!status?.isFile()) continue
      seen.add(name)
      if (index.entries.get(name)?.sizeBytes === status.size) continue
      index.entries.set(name, { name, sizeBytes: status.size, downloadedAt: status.mtimeMs, lastUsedAt: status.mtimeMs })
      changed = true
    }
    for (const name of index.entries.keys()) {
      if (seen.has(name)) continue
      index.entries.delete(name)
      this.graphRevision++
      this.validated.delete(join(this.cacheDir, name))
      changed = true
    }
    return changed
  }

  private async saveIndex(index: TileCacheIndex): Promise<void> {
    await mkdir(this.cacheDir, { recursive: true })
    const path = join(this.cacheDir, cacheIndexName)
    const pending = `${path}.${randomUUID()}.part`
    try {
      await writeFile(pending, JSON.stringify({ limitMiB: index.limitMiB, trimPending: index.trimPending,
        pendingDeletes: [...this.deferredRemovals].map(([name, { identity }]) => ({ name, identity })),
        entries: [...index.entries.values()] }), { flag: 'wx' })
      await rename(pending, path)
    } finally {
      await rm(pending, { force: true })
    }
  }

  private async recordUse(name: string, status: { size: number; mtimeMs: number }, downloaded = false): Promise<void> {
    const index = await this.getIndex()
    if (this.protectedTiles.has(name)) return
    const previous = index.entries.get(name)
    const now = Date.now()
    const sameFileSize = previous?.sizeBytes === status.size
    if (!downloaded && sameFileSize && previous.lastUsedAt === now) return
    if (downloaded) this.deferredRemovals.delete(name)
    index.entries.set(name, { name, sizeBytes: status.size,
      downloadedAt: downloaded ? now : (sameFileSize ? previous.downloadedAt : status.mtimeMs),
      lastUsedAt: now })
    if (downloaded) {
      await this.refreshEntries(index)
      await this.trim(index)
    }
    await this.saveIndex(index)
  }

  private usage(index: TileCacheIndex): number {
    let bytes = 0
    for (const entry of index.entries.values()) bytes += entry.sizeBytes
    return bytes
  }

  private isActive(name: string): boolean {
    return this.activeSolves > 0 || this.reserved.has(name) || this.downloads.has(name)
  }

  private async removeEntry(index: TileCacheIndex, name: string, manual = false): Promise<'removed' | 'busy' | 'skipped'> {
    if (this.protectedTiles.has(name) || this.isActive(name) || !index.entries.has(name)) return 'skipped'
    const path = join(this.cacheDir, name)
    const identity = manual ? await tileIdentity(path) : undefined
    if (identity === null) return 'busy'
    // A route can acquire a lease while the filesystem is identifying the tile.
    if (this.isActive(name)) return 'skipped'
    try {
      await rm(path, { force: true })
    } catch (error) {
      if (!lockedFile(error)) throw error
      if (identity) {
        this.deferredRemovals.set(name, { identity, retryUntil: Date.now() + lockedFileRetryBudgetMs })
        this.scheduleDeletionRetry()
      }
      return 'busy'
    }
    index.entries.delete(name)
    this.graphRevision++
    this.validated.delete(path)
    this.deferredRemovals.delete(name)
    return 'removed'
  }

  private async retryManualRemovals(index: TileCacheIndex, activeWindowOnly = false): Promise<boolean> {
    let changed = false
    for (const [name, { identity, retryUntil }] of this.deferredRemovals) {
      if (activeWindowOnly && Date.now() >= retryUntil) continue
      if (!index.entries.has(name) || this.protectedTiles.has(name)) {
        this.deferredRemovals.delete(name)
        changed = true
      } else if (!this.isActive(name)) {
        const current = await tileIdentity(join(this.cacheDir, name))
        if (current === null) continue
        if (current !== identity) changed = this.deferredRemovals.delete(name) || changed
        else if (await this.removeEntry(index, name) === 'removed') changed = true
      }
    }
    return changed
  }

  private scheduleDeletionRetry(): void {
    if (this.deletionRetry || (this.lruRetryUntil <= Date.now() &&
        ![...this.deferredRemovals.values()].some((pending) => pending.retryUntil > Date.now()))) return
    this.deletionRetry = setTimeout(() => {
      this.deletionRetry = undefined
      void this.serialize(async () => {
        const index = await this.getIndex()
        const removed = await this.retryManualRemovals(index, true)
        const trimmed = this.lruRetryUntil > Date.now() && await this.trim(index, false)
        if (removed || trimmed) await this.saveIndex(index)
      }).catch(() => undefined).finally(() => this.scheduleDeletionRetry())
    }, lockedFileRetryMs)
    this.deletionRetry.unref()
  }

  private async trim(index: TileCacheIndex, scheduleLockedTrim = true): Promise<boolean> {
    // Background polling stops after ten seconds. Startup and later cache maintenance still honor the same file identity.
    let changed = scheduleLockedTrim && await this.retryManualRemovals(index)
    const limit = index.limitMiB * mebibyte
    let remaining = this.usage(index)
    const previousPending = index.trimPending
    if (!previousPending && remaining <= limit) {
      this.lruRetryUntil = 0
      return changed
    }
    const target = limit * shrinkRatio
    let locked = false
    if (!this.activeSolves) {
      const oldest = [...index.entries.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt ||
        a.downloadedAt - b.downloadedAt || a.name.localeCompare(b.name))
      for (const entry of oldest) {
        if (remaining < target) break
        const removal = await this.removeEntry(index, entry.name).catch(() => 'skipped')
        locked ||= removal === 'busy'
        if (removal === 'removed') {
          remaining -= entry.sizeBytes
          changed = true
        }
      }
    }
    index.trimPending = remaining >= target
    if (!index.trimPending) this.lruRetryUntil = 0
    else if (locked && scheduleLockedTrim) {
      this.lruRetryUntil = Date.now() + lockedFileRetryBudgetMs
      this.scheduleDeletionRetry()
    }
    return changed || index.trimPending !== previousPending
  }

  private async trimReleasedTiles(): Promise<void> {
    if (!this.index || this.activeSolves) return
    await this.serialize(async () => {
      const index = await this.getIndex()
      if (await this.trim(index)) await this.saveIndex(index)
    }).catch(() => undefined)
  }

  private fingerprint(status: { size: number; mtimeMs: number; ctimeMs: number }, version: number): string {
    return `${version}/${status.size}/${status.mtimeMs}/${status.ctimeMs}`
  }

  private async acquireSlot(signal: AbortSignal): Promise<void> {
    while (this.activeDownloads === concurrentDownloads) {
      signal.throwIfAborted()
      let ready!: () => void
      const wait = new Promise<void>((resolve) => { ready = resolve })
      this.waitingForSlot.add(ready)
      try {
        await untilCancelled(wait, signal)
      } finally {
        this.waitingForSlot.delete(ready)
      }
    }
    signal.throwIfAborted()
    this.activeDownloads++
  }

  private async receive(name: string, path: string, signal: AbortSignal, update: TileProgressListener) {
    const url = new URL(name, segmentUrl).toString()
    let resume: { offset: number; total: number; tag: string } | undefined
    for (;;) {
      signal.throwIfAborted()
      const idle = new AbortController()
      const stop = AbortSignal.any([signal, idle.signal])
      const timer = setTimeout(() => idle.abort(new DOMException('瓦片下载长时间没有进展', 'TimeoutError')), idleTimeoutMs)
      try {
        const headers: Record<string, string> = {
          'User-Agent': 'RoadPlanStudio (BRouter tile client)', 'Accept-Encoding': 'identity'
        }
        if (resume) {
          headers.Range = `bytes=${resume.offset}-`
          headers['If-Range'] = resume.tag
        }
        const response = await fetchWithProxy(url, { signal: stop, credentials: 'omit', redirect: 'error', headers })
        const body = response.body
        const reject = (reason: string): never => {
          void body?.cancel().catch(() => undefined)
          throw new Error(`BRouter 瓦片 ${name} ${reason}`)
        }
        if (response.status !== 200 && !(resume && response.status === 206)) reject(`下载失败（HTTP ${response.status}）`)
        if (!body) throw new Error('RD5 响应为空')
        const size = response.headers.get('content-length')
        const length = size === null ? undefined : Number(size)
        const tag = response.headers.get('etag')
        const identity = (response.headers.get('content-encoding') ?? 'identity').toLowerCase() === 'identity'
        const offset = resume && response.status === 206 ? resume.offset : 0
        if (resume && offset && (!identity || tag !== resume.tag || length !== resume.total - offset ||
          response.headers.get('content-range') !== `bytes ${offset}-${resume.total - 1}/${resume.total}`)) {
          reject('续传版本或范围不匹配')
        }
        const totalBytes = length === undefined ? undefined : offset + length
        if (totalBytes !== undefined &&
            (!Number.isSafeInteger(totalBytes) || totalBytes < tileHeaderSize || totalBytes > maxTileBytes)) reject('大小不合法')
        let receivedBytes = offset
        const report = (bytes: number) => {
          receivedBytes = offset + bytes
          update({ tile: name, receivedBytes, totalBytes })
        }
        timer.refresh()
        report(0)
        const input = readDownload(body, length, stop, report, () => timer.refresh())
        try {
          await pipeline(Readable.from(input), createWriteStream(path, { flags: offset ? 'a' : resume ? 'w' : 'wx' }), { signal: stop })
          if (totalBytes !== undefined && receivedBytes !== totalBytes) throw new InterruptedDownload('RD5 下载未完成')
          return
        } catch (error) {
          signal.throwIfAborted()
          if (resume || !identity || !totalBytes || !tag || !/^"[^"]+"$/.test(tag) ||
            response.headers.get('accept-ranges')?.toLowerCase() !== 'bytes' ||
            (!(error instanceof InterruptedDownload) && !idle.signal.aborted)) throw error
          const stored = await stat(path).catch(() => undefined)
          if (!stored || stored.size <= 0 || stored.size >= totalBytes) throw error
          resume = { offset: stored.size, tag, total: totalBytes }
        }
      } catch (error) {
        stop.throwIfAborted()
        throw error
      } finally {
        clearTimeout(timer)
      }
    }
  }

  private async download(name: string, cancellation: AbortSignal, onProgress: TileProgressListener): Promise<string> {
    await this.acquireSlot(AbortSignal.any([cancellation, AbortSignal.timeout(queueTimeoutMs)]))
    const signal = cancellation
    const path = join(this.cacheDir, name)
    const pending = `${path}.${randomUUID()}.part`
    try {
      const version = await this.getVersion()
      await mkdir(this.cacheDir, { recursive: true })
      signal.throwIfAborted()
      await this.receive(name, pending, signal, onProgress)
      const { size } = await stat(pending)
      await validateTile(pending, size, version, signal)
      await this.serialize(async () => {
        signal.throwIfAborted()
        await rename(pending, path)
        this.graphRevision++
        const landed = await stat(path)
        this.validated.set(path, this.fingerprint(landed, version))
        await this.recordUse(name, landed, true).catch(() => undefined)
      })
      return path
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      try {
        await rm(pending, { force: true })
      } finally {
        this.activeDownloads--
        for (const ready of this.waitingForSlot) ready()
      }
    }
  }
}
