import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

// The background fixed route opens a cold connection and never blocks a local solve.
export const PROBE_TIMEOUT_MS = 20_000

export function onlineDeadlines(covered: boolean, metres: number) {
  if (covered) return { upload: 7000, route: 7000, first: 8000 }
  const upload = 16_000
  const route = metres < 25_000 ? 14_000 : metres < 100_000 ? 16_000 : 18_000
  return { upload, route, first: upload + route + 1000 }
}

export const validProfileId = (id: unknown): id is string =>
  typeof id === 'string' && /^custom_[A-Za-z0-9_-]{1,128}$/.test(id)

export const expiredProfile = (error: unknown) =>
  /profile|\.brf/i.test(String(error)) && /not found|does not exist|cannot find|no such file|expired|unknown profile/i.test(String(error))

const lifetime = 7 * 24 * 60 * 60 * 1000

// Only the endpoint + script digest and opaque server receipt survive a restart.
export class OnlineProfileCache {
  private readonly entries = new Map<string, { id: string; expires: number }>()
  private readonly file?: string

  constructor(base?: string) {
    if (!base || !isAbsolute(base)) return
    this.file = join(base, 'profile-receipts-v1.json')
    try {
      if (statSync(this.file).size > 32_768) return
      const data = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!Array.isArray(data)) return
      const now = Date.now()
      for (const row of data.slice(-24)) {
        if (typeof row?.key === 'string' && /^[a-f0-9]{64}$/.test(row.key) && validProfileId(row.id) &&
            Number.isSafeInteger(row.expires) && row.expires > now && row.expires <= now + lifetime) {
          this.entries.set(row.key, { id: row.id, expires: row.expires })
        }
      }
    } catch { /* no usable disk cache */ }
  }

  static key(base: string, hash: string) {
    return createHash('sha256').update(base + '\n' + hash).digest('hex')
  }

  get(key: string) {
    const receipt = this.entries.get(key)
    if (!receipt) return
    if (receipt.expires > Date.now()) return receipt.id
    this.entries.delete(key)
  }

  has(key: string) { return this.get(key) !== undefined }

  set(key: string, id: string) {
    if (!validProfileId(id)) return
    this.entries.delete(key)
    this.entries.set(key, { id, expires: Date.now() + lifetime })
    if (this.entries.size > 24) this.entries.delete(this.entries.keys().next().value!)
    this.save()
  }

  invalidate(key: string, id: string) {
    if (this.entries.get(key)?.id === id && this.entries.delete(key)) this.save()
  }

  private save() {
    if (!this.file) return
    const part = this.file + '.' + randomUUID() + '.tmp'
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(part, JSON.stringify(Array.from(this.entries, ([key, value]) => ({ key, ...value }))), { mode: 0o600 })
      renameSync(part, this.file)
    } catch {
      try { unlinkSync(part) } catch { /* an unwritable cache cannot block routing */ }
    }
  }
}
