import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { crc32 } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRouterTileCache, brouterTileName, brouterTileNames, isBRouterTileName } from '../main/routing/brouter-tiles'
import { fetchWithProxy } from '../main/routing/net-fetch'

vi.mock('../main/routing/net-fetch', async (original) => ({
  ...await original<typeof import('../main/routing/net-fetch')>(),
  fetchWithProxy: vi.fn()
}))

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, stat: vi.fn(actual.stat), rm: vi.fn(actual.rm) }
})

const tileName = 'E120_N25.rd5'
const headerSize = 200
const cellIndexSize = 4096
const mebibyte = 1024 ** 2
const { stat: actualStat, rm: actualRm } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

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
    vi.mocked(stat).mockImplementation(actualStat)
    vi.mocked(rm).mockImplementation(actualRm)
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
    expect((await readdir(home)).sort()).toEqual([tileName, 'rd5-cache.json'].sort())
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
    const schedule = vi.spyOn(globalThis, 'setTimeout')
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
    const idle = schedule.mock.calls.find(([, ms]) => ms === 30_000)
    expect(idle).toBeDefined()
    ;(idle![0] as () => void)()
    await result
    expect(await readdir(home)).toEqual([])
    expect(await cache.ensure(tileName)).toBe(join(home, tileName))
  })

  it.each(['same', 'changed', 'bad-offset', 'full', 'weak', 'socket'])('resumes RD5 only with a matching validator and exact byte range (%s)', async mode => {
    const bytes = tileBytes()
    const offset = Math.floor(bytes.length / 2)
    const headers = { 'Accept-Ranges': 'bytes', ETag: mode === 'weak' ? 'W/"A"' : '"A"', 'Content-Length': String(bytes.length) }
    const prefix = bytes.subarray(0, offset)
    const body = mode === 'socket' ? new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(prefix)
        setTimeout(() => controller.error(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })), 100)
      }
    }) : prefix
    request.mockResolvedValueOnce(new Response(body, { headers }))
    request.mockResolvedValueOnce(mode === 'full' ? successfulResponse(bytes) : new Response(bytes.subarray(offset), {
      status: 206, headers: { ETag: mode === 'changed' ? '"B"' : '"A"', 'Content-Length': String(bytes.length - offset),
        'Content-Range': `bytes ${mode === 'bad-offset' ? 0 : offset}-${bytes.length - 1}/${bytes.length}` }
    }))
    const result = new BRouterTileCache(home).ensure(tileName)
    if (mode === 'same' || mode === 'full' || mode === 'socket') {
      expect((await readFile(await result)).equals(bytes)).toBe(true)
    } else {
      await expect(result).rejects.toThrow()
      expect(await readdir(home)).toEqual([])
    }
    expect(request).toHaveBeenCalledTimes(mode === 'weak' ? 1 : 2)
    if (mode !== 'weak') expect(request.mock.calls[1][1]?.headers).toMatchObject({ Range: `bytes=${offset}-`, 'If-Range': '"A"' })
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

  async function seed(name: string, time: number) {
    const path = join(home, name)
    await writeFile(path, tileBytes())
    await utimes(path, time / 1000, time / 1000)
  }

  function modelSizes(fileMiB: Record<string, number>) {
    // Small, internally valid RD5 fixtures exercise the real scan and stream validator without gigabytes of data.
    vi.mocked(stat).mockImplementation((async (file: string) => {
      const status = await actualStat(file)
      const sizeMiB = fileMiB[basename(file).replace(/\.rd5\..*\.part$/, '.rd5')]
      return sizeMiB === undefined ? status : Object.assign(status, { size: sizeMiB * mebibyte })
    }) as typeof stat)
  }

  it('loads the default budget, persists valid budget changes, and records scan and hit times', async () => {
    const previous = Date.now() - 60_000
    await seed(tileName, previous)
    const cache = new BRouterTileCache(home)
    expect(await cache.getStatus()).toMatchObject({ limitMiB: 1024, usageBytes: tileBytes().length,
      entries: [{ name: tileName, downloadedAt: previous, lastUsedAt: previous }] })
    await cache.setLimitMiB(2048)
    await expect(cache.setLimitMiB('512')).rejects.toThrow('缓存上限')
    const now = previous + 60_000
    vi.spyOn(Date, 'now').mockReturnValue(now)
    await cache.has(tileName)
    const reopened = new BRouterTileCache(home)
    expect(await reopened.getStatus()).toMatchObject({ limitMiB: 2048,
      entries: [{ name: tileName, downloadedAt: previous, lastUsedAt: now }] })
    vi.mocked(Date.now).mockReturnValue(now + 1000)
    await reopened.touch([tileName])
    expect((await reopened.getStatus()).entries[0].lastUsedAt).toBe(now + 1000)
  })

  it('prunes the least recently used tiles below 85% after a download while preserving core and reserved tiles', async () => {
    const active = 'E100_N25.rd5', hit = 'E105_N25.rd5', oldest = 'E110_N25.rd5', next = 'E125_N25.rd5'
    const core = 'E115_N25.rd5'
    const now = Date.now()
    const bundled = join(home, 'bundled')
    await mkdir(bundled)
    await writeFile(join(bundled, core), tileBytes())
    await Promise.all([seed(active, now - 4000), seed(hit, now - 5000), seed(oldest, now - 3000),
      seed(next, now - 2000), seed(core, now - 6000)])
    modelSizes({ [active]: 130, [hit]: 125, [oldest]: 125, [next]: 120, [tileName]: 180, [core]: 85 })
    const cache = new BRouterTileCache(home, bundled)
    await cache.setLimitMiB(512)
    const lease = cache.reserve([active, tileName])
    try {
      expect(await cache.has(hit)).toBe(true)
      request.mockResolvedValueOnce(successfulResponse())
      await cache.ensure(tileName)
      const status = await cache.getStatus()
      expect(status.usageBytes).toBe(435 * mebibyte)
      expect(status.usageBytes).toBeLessThan(512 * mebibyte * 0.85)
      expect(status.entries.map((entry) => entry.name)).toEqual([active, hit, tileName])
      expect(status.entries.filter((entry) => entry.active).map((entry) => entry.name)).toEqual([active, tileName])
      expect((await readdir(home)).sort()).toEqual([active, hit, core, tileName, 'bundled', 'rd5-cache.json'].sort())
      expect(await cache.delete(core)).toBe(false)
      expect(await cache.delete(active)).toBe(false)
    } finally {
      await lease.release()
    }
    expect(await cache.delete(hit)).toBe(true)
    expect(await cache.clear()).toBe(2)
    expect(await readdir(bundled)).toEqual([core])
    expect((await readdir(home)).sort()).toEqual([core, 'bundled', 'rd5-cache.json'].sort())
  })

  it('defers unlinks during a Java solve and completes a partially blocked prune upon release', async () => {
    const reserved = 'E100_N25.rd5', oldest = 'E110_N25.rd5', next = 'E125_N25.rd5'
    const now = Date.now()
    await Promise.all([seed(reserved, now - 4000), seed(oldest, now - 3000), seed(next, now - 2000)])
    modelSizes({ [reserved]: 250, [oldest]: 125, [next]: 120, [tileName]: 200 })
    const cache = new BRouterTileCache(home)
    await cache.setLimitMiB(512)
    const route = cache.reserve([reserved, tileName])
    const releaseSolve = await cache.beginSolve()
    try {
      request.mockResolvedValueOnce(successfulResponse())
      await cache.ensure(tileName)
      expect((await cache.getStatus()).usageBytes).toBe(695 * mebibyte)
      expect(await cache.delete(oldest)).toBe(false)
      expect(await cache.clear()).toBe(0)
    } finally {
      await releaseSolve()
    }
    expect((await cache.getStatus()).usageBytes).toBe(450 * mebibyte)
    await route.release()
    expect(await cache.getStatus()).toMatchObject({ usageBytes: 200 * mebibyte, entries: [{ name: tileName }] })
  })

  it('protects an in-progress download from manual eviction', async () => {
    let send!: (response: Response) => void
    request.mockImplementationOnce(() => new Promise((resolve) => { send = resolve }))
    const cache = new BRouterTileCache(home)
    const pending = cache.ensure(tileName)
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    expect(await cache.delete(tileName)).toBe(false)
    expect(await cache.clear()).toBe(0)
    send(successfulResponse())
    await pending
    expect(await cache.delete(tileName)).toBe(true)
    await expect(cache.delete('../E120_N25.rd5')).rejects.toThrow('无效')
  })

  it('keeps a busy file counted and defers deletion without losing a replacement tile', async () => {
    const original = tileBytes()
    const file = join(home, tileName)
    await writeFile(file, original)
    let isLocked = true
    vi.mocked(rm).mockImplementation(async (target, options) => {
      if (target === file && isLocked) throw Object.assign(new Error('File in use'), { code: 'EBUSY' })
      await actualRm(target, options)
    })
    const cache = new BRouterTileCache(home)
    expect(await cache.delete(tileName)).toBe(false)
    expect((await cache.getStatus()).usageBytes).toBe(original.length)
    isLocked = false
    await vi.waitFor(async () => expect(await readdir(home)).not.toContain(tileName))
    expect((await cache.getStatus()).usageBytes).toBe(0)

    isLocked = true
    await writeFile(file, original)
    expect(await cache.delete(tileName)).toBe(false)
    const replacement = join(home, 'replacement')
    const changed = Buffer.from(original)
    changed[0] ^= 1
    await writeFile(replacement, changed)
    await rename(replacement, file)
    const previousChecks = vi.mocked(stat).mock.calls.length
    isLocked = false
    await vi.waitFor(() => expect(vi.mocked(stat).mock.calls.length).toBeGreaterThan(previousChecks))
    expect(await readFile(file)).toEqual(changed)
  })

  it.each(['next prune', 'restart', 'replacement'] as const)('handles a persisted locked delete after its timer expires on %s', async (scenario) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const file = join(home, tileName)
      const original = tileBytes()
      await writeFile(file, original)
      let locked = true
      vi.mocked(rm).mockImplementation(async (path, options) => {
        if (locked && path === file) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' })
        await actualRm(path, options)
      })
      const cache = new BRouterTileCache(home)
      expect(await cache.delete(tileName)).toBe(false)
      await vi.advanceTimersByTimeAsync(11_000)
      expect((await cache.getStatus()).usageBytes).toBe(original.length)
      const pending = () => readFile(join(home, 'rd5-cache.json'), 'utf8').then((json) => JSON.parse(json).pendingDeletes)
      expect(await pending()).toEqual([{ name: tileName, identity: expect.any(String) }])
      if (scenario === 'replacement') {
        await writeFile(join(home, 'replacement'), original)
        await rename(join(home, 'replacement'), file)
      }
      locked = false
      if (scenario === 'next prune') await cache.setLimitMiB(512)
      else await new BRouterTileCache(home).getStatus()
      expect((await readdir(home)).includes(tileName)).toBe(scenario === 'replacement')
      expect(await pending()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})
