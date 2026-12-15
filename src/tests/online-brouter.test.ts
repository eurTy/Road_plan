import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { onlineDeadlines, OnlineProfileCache } from '../main/routing/online-brouter'

describe('BRouter request limits and profile receipts', () => {
  afterEach(() => vi.restoreAllMocks())

  it('keeps covered requests short and gives a cold upload and long GET separate budgets', () => {
    expect(onlineDeadlines(true, 180_000)).toEqual({ upload: 7000, route: 7000, first: 8000 })
    const budgets = [9000, 50_000, 185_000].map(d => onlineDeadlines(false, d))
    expect(budgets.map(b => b.route)).toEqual([10_000, 13_000, 18_000])
    for (const b of budgets) {
      expect(b.first).toBeGreaterThan(b.upload + b.route)
      expect(b.first).toBeLessThan(36_000)
    }
  })

  it('discards stale or corrupt receipts and never stores endpoint names or BRF source', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meridian-receipts-'))
    try {
      const file = join(dir, 'profile-receipts-v1.json')
      const key = OnlineProfileCache.key('https://example.org/brouter', 'original')
      const cache = new OnlineProfileCache(dir)
      cache.set(key, 'custom_a')
      expect(readFileSync(file, 'utf8')).not.toMatch(/example|original/)
      const fresh = new OnlineProfileCache(dir)
      expect(fresh.get(key)).toBe('custom_a')
      expect(fresh.get(OnlineProfileCache.key('https://example.org/brouter', 'changed'))).toBeUndefined()
      fresh.set(key, 'custom_b')
      fresh.invalidate(key, 'custom_a')
      expect(fresh.get(key)).toBe('custom_b')
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86400_000)
      expect(new OnlineProfileCache(dir).get(key)).toBeUndefined()
      writeFileSync(file, '[broken')
      expect(new OnlineProfileCache(dir).get(key)).toBeUndefined()
      writeFileSync(file, JSON.stringify([{ key, id: 'custom_id&extra=bad', expires: Date.now() + 60_000 }]))
      expect(new OnlineProfileCache(dir).get(key)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
