import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, type FileHandle } from 'node:fs/promises'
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
const downloadTimeoutMs = 120_000
const concurrentDownloads = 2

export interface BRouterTileProgress {
  tile: string
  receivedBytes: number
  totalBytes?: number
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

async function* readDownload(
  body: ReadableStream<Uint8Array>,
  totalBytes: number | undefined,
  signal: AbortSignal,
  onProgress: (bytes: number) => void
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  const cancel = () => { void reader.cancel(signal.reason).catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  let received = 0
  let nextUpdate = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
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
    if (totalBytes !== undefined && received !== totalBytes) throw new Error('RD5 下载未完成')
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
  private readonly downloads = new Map<string, PendingTile>()
  private readonly validated = new Map<string, string>()
  private readonly waitingForSlot = new Set<() => void>()
  private activeDownloads = 0
  private version?: Promise<number>

  constructor(
    private readonly cacheDir: string,
    private readonly bundledDir?: string,
    private readonly lookupFile?: string
  ) {}

  async has(name: string): Promise<boolean> {
    return Boolean(await this.find(name))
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

  async find(name: string): Promise<string | undefined> {
    if (!isBRouterTileName(name)) throw new Error(`无效的 BRouter 瓦片名 ${name}`)
    const version = await this.getVersion()
    for (const directory of [this.cacheDir, this.bundledDir]) {
      if (!directory) continue
      const path = join(directory, name)
      try {
        const status = await stat(path)
        if (!status.isFile()) continue
        const fingerprint = this.fingerprint(status, version)
        if (this.validated.get(path) !== fingerprint) {
          await validateTile(path, status.size, version)
          this.validated.set(path, fingerprint)
        }
        return path
      } catch {
        this.validated.delete(path)
      }
    }
    return undefined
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

  private async download(name: string, cancellation: AbortSignal, onProgress: TileProgressListener): Promise<string> {
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(downloadTimeoutMs)])
    await this.acquireSlot(signal)
    const path = join(this.cacheDir, name)
    const pending = `${path}.${randomUUID()}.part`
    try {
      const version = await this.getVersion()
      await mkdir(this.cacheDir, { recursive: true })
      signal.throwIfAborted()
      const url = new URL(name, segmentUrl).toString()
      const response = await fetchWithProxy(url, {
        signal,
        credentials: 'omit',
        redirect: 'error',
        headers: { 'User-Agent': 'RoadPlanStudio (BRouter tile client)', 'Accept-Encoding': 'identity' }
      })
      if (response.status !== 200 || !response.body) {
        void response.body?.cancel().catch(() => undefined)
        throw new Error(`BRouter 瓦片 ${name} 下载失败（HTTP ${response.status}）`)
      }
      const contentLength = response.headers.get('content-length')
      const totalBytes = contentLength === null ? undefined : Number(contentLength)
      if (totalBytes !== undefined && (!Number.isSafeInteger(totalBytes) || totalBytes < tileHeaderSize || totalBytes > maxTileBytes)) {
        void response.body.cancel().catch(() => undefined)
        throw new Error(`BRouter 瓦片 ${name} 大小不合法`)
      }
      onProgress({ tile: name, receivedBytes: 0, totalBytes })
      const body = readDownload(response.body, totalBytes, signal, (receivedBytes) => {
        onProgress({ tile: name, receivedBytes, totalBytes })
      })
      await pipeline(Readable.from(body), createWriteStream(pending, { flags: 'wx' }), { signal })
      const { size } = await stat(pending)
      await validateTile(pending, size, version, signal)
      signal.throwIfAborted()
      await rename(pending, path)
      this.validated.set(path, this.fingerprint(await stat(path), version))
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
