import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRouterTileCache, brouterTileName, brouterTileNames, isBRouterTileName } from '../main/routing/brouter-tiles'
import { fetchWithProxy } from '../main/routing/net-fetch'

vi.mock('../main/routing/net-fetch', async (original) => ({
  ...await original<typeof import('../main/routing/net-fetch')>(),
  fetchWithProxy: vi.fn()
}))

const tileName = 'E120_N25.rd5'
const headerSize = 200
const cellIndexSize = 4096

function crc(data: Buffer): number {
  return (~crc32(data)) >>> 0
}

function tileBytes(version = 11, payload = Buffer.from('routing tile fixture')): Buffer<ArrayBuffer> {
  const header = Buffer.alloc(headerSize)
  const index = Buffer.alloc(cellIndexSize)
  const cell = Buffer.alloc(payload.length + 4)
  const footer = Buffer.alloc(113)
  header.writeInt16BE(version)
  payload.copy(cell)
  cell.writeUInt32BE((crc(payload) ^ 2) >>> 0, payload.length)
  for (let entry = 0; entry < 25; entry++) header.writeUIntBE(header.length + index.length + cell.length, entry * 8 + 2, 6)
  for (let entry = 0; entry < 1024; entry++) index.writeUInt32BE(index.length + cell.length, entry * 4)
  footer.writeUInt32BE((crc(header) ^ 2) >>> 0, 8)
  footer.writeUInt32BE(crc(index), 12)
  return Buffer.concat([header, index, cell, footer])
}

function successfulResponse(bytes = tileBytes()): Response {
  return new Response(bytes, { headers: { 'content-length': String(bytes.length) } })
}

describe('BRouter 5° names', () => {
  it('uses the southwest corner, including signed zero and the polar limits', () => {
    expect(brouterTileName(121.44103, 28.65417)).toBe(tileName)
    expect(brouterTileName(-0.002, -0.001)).toBe('W5_S5.rd5')
    expect(brouterTileName(-0, 0)).toBe('E0_N0.rd5')
    expect(brouterTileName(180, 90)).toBe('W180_N85.rd5')
    expect(brouterTileName(-180, -90)).toBe('W180_S90.rd5')
    expect(() => brouterTileName(181, -90)).toThrow(RangeError)
    expect(() => brouterTileName(0, NaN)).toThrow(RangeError)
  })

  it('steps over the date line and covers intermediate tiles without fetching the opposite hemisphere', () => {
    expect(brouterTileNames([[174.1, 10], [-174.1, 10]])).toEqual([
      'E170_N10.rd5', 'W175_N10.rd5', 'E175_N10.rd5', 'W180_N10.rd5'
    ])
    expect(brouterTileNames([[4.9, 4.9], [5.1, 5.1]])).toEqual(['E0_N0.rd5', 'E5_N5.rd5'])
  })

  it.each(['../E120_N25.rd5', 'E5_S0.rd5', 'W0_N0.rd5', 'E180_N25.rd5', 'E120_N90.rd5', 'E045_N25.rd5', 'E121_N25.rd5'])(
    'rejects an invalid or ambiguous filename %s',
    (name) => expect(isBRouterTileName(name)).toBe(false)
  )
})

describe('BRouter tile caching', () => {
  const request = vi.mocked(fetchWithProxy)
  let home: string

  beforeEach(async () => {
    request.mockReset()
    home = await mkdtemp(join(tmpdir(), 'roadplan-rd5-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(home, { recursive: true, force: true })
  })

  it('streams an official tile once and reuses it from disk in a new cache instance', async () => {
    const bytes = tileBytes(11, Buffer.alloc(1024 ** 2 + 1, 0x5a))
    request.mockResolvedValueOnce(successfulResponse(bytes))
    const progress = vi.fn()
    const cache = new BRouterTileCache(home)
    const path = await cache.ensure(tileName, undefined, progress)
    expect(path).toBe(join(home, tileName))
    expect((await readFile(path)).equals(bytes)).toBe(true)
    expect(await readdir(home)).toEqual([tileName])
    expect(progress).toHaveBeenCalledWith({ tile: tileName, receivedBytes: bytes.length, totalBytes: bytes.length })
    expect(await new BRouterTileCache(home).ensure(tileName)).toBe(path)
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `https://brouter.de/brouter/segments4/${tileName}`,
      expect.objectContaining({ signal: expect.any(AbortSignal), redirect: 'error', credentials: 'omit' })
    )
  })

  it('uses the bundled copy offline and matches the packaged lookup version', async () => {
    const bundled = join(home, 'bundled')
    const current = join(home, 'segments4')
    const lookupFile = join(home, 'lookups.dat')
    await mkdir(bundled)
    await writeFile(lookupFile, '---lookupversion:12\r\n---minorversion:2\r\n')
    await writeFile(join(bundled, tileName), tileBytes(12))
    const cache = new BRouterTileCache(current, bundled, lookupFile)
    expect(await cache.has(tileName)).toBe(true)
    expect(await cache.ensure(tileName)).toBe(join(bundled, tileName))
    expect(await readdir(home)).toEqual(['bundled', 'lookups.dat'])
    expect(request).not.toHaveBeenCalled()
  })

  it('coalesces simultaneous subscriptions while each route can cancel on its own', async () => {
    let send!: (response: Response) => void
    request.mockImplementationOnce(() => new Promise((resolve) => { send = resolve }))
    const first = new AbortController()
    const cache = new BRouterTileCache(home)
    const abandoned = cache.ensure(tileName, first.signal)
    const result = expect(abandoned).rejects.toHaveProperty('name', 'AbortError')
    const secondProgress = vi.fn()
    const second = cache.ensure(tileName, undefined, secondProgress)
    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledTimes(1)
      expect(secondProgress).toHaveBeenCalled()
    })
    first.abort()
    await result
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false)
    send(successfulResponse())
    expect(await second).toBe(join(home, tileName))
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('cleans the temporary download when the deadline expires and allows a retry', async () => {
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const partial = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(tileBytes().subarray(0, headerSize)) }
    })
    request.mockResolvedValueOnce(new Response(partial)).mockResolvedValueOnce(successfulResponse())
    const cache = new BRouterTileCache(home)
    const pending = cache.ensure(tileName)
    const result = expect(pending).rejects.toHaveProperty('name', 'TimeoutError')
    await vi.waitFor(async () => {
      expect((await readdir(home)).some((name) => name.endsWith('.part'))).toBe(true)
    })
    const ms = timeout.mock.calls[0][0]
    expect(ms).toBe(120_000)
    deadline.abort(new DOMException('deadline expired', 'TimeoutError'))
    await result
    expect(await readdir(home)).toEqual([])
    expect(await cache.ensure(tileName)).toBe(join(home, tileName))
  })

  it('rejects a corrupt payload, a truncated footer, an incompatible lookup version and an HTTP error', async () => {
    const corrupt = tileBytes()
    corrupt[headerSize + cellIndexSize] ^= 0x08
    const missingFooter = tileBytes().subarray(0, -113)
    request.mockResolvedValueOnce(successfulResponse(corrupt))
      .mockResolvedValueOnce(successfulResponse(missingFooter))
      .mockResolvedValueOnce(successfulResponse(tileBytes(10)))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(missingFooter, { headers: { 'content-length': String(tileBytes().length) } }))
    const cache = new BRouterTileCache(home)
    await expect(cache.ensure(tileName)).rejects.toThrow('校验')
    await expect(cache.ensure(tileName)).rejects.toThrow('文件尾')
    await expect(cache.ensure(tileName)).rejects.toThrow('不兼容')
    await expect(cache.ensure(tileName)).rejects.toThrow('HTTP 404')
    await expect(cache.ensure(tileName)).rejects.toThrow('下载未完成')
    expect(await readdir(home)).toEqual([])
  })
})
