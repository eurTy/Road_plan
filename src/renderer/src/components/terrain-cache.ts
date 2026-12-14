// Only the two fixed MapLibre terrain protocols reach this store. Never cache
// arbitrary base-map URLs, user layers, provider credentials or route geometry.
const MAX_TILES = 1024
const MAX_TILE_BYTES = 128 * 1024
const HOUR = 3600000
const MAX_AGE = 30 * 24 * HOUR
interface Tile { data: ArrayBuffer; saved: number; used: number }
interface ResponseTile { data: ArrayBuffer; cacheControl?: string | null }
let opening: Promise<IDBDatabase | undefined> | undefined

function openCache() {
  return opening ??= new Promise<IDBDatabase | undefined>(resolve => {
    const request = indexedDB.open('meridian-terrain-v1', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('tiles').createIndex('used', 'used')
    request.onblocked = request.onerror = () => resolve(undefined)
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => { db.close(); opening = undefined }
      resolve(db)
    }
  }).catch(() => undefined)
}

function read(db: IDBDatabase, key: string) {
  return new Promise<Tile | undefined>((resolve, reject) => {
    const request = db.transaction('tiles').objectStore('tiles').get(key)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }).catch(() => undefined)
}

function write(db: IDBDatabase, key: string, tile: Tile) {
  try {
    const store = db.transaction('tiles', 'readwrite').objectStore('tiles')
    // The synchronous structured clone must precede MapLibre transferring the buffer.
    store.put(tile, key)
    const count = store.count()
    count.onsuccess = () => {
      if (count.result <= MAX_TILES) return
      let remove = count.result - MAX_TILES + 32
      const oldest = store.index('used').openKeyCursor()
      oldest.onsuccess = () => {
        const cursor = oldest.result
        if (!cursor) return
        store.delete(cursor.primaryKey)
        if (--remove) cursor.continue()
      }
    }
  } catch { /* Storage is optional, including during shutdown. */ }
}

export function reusableTile(key: string, data: ArrayBuffer) {
  if (!(data instanceof ArrayBuffer) || data.byteLength > MAX_TILE_BYTES) return false
  if (key.startsWith('dem-contour://')) return true // Empty vector tiles are valid.
  if (!key.startsWith('dem-shared://') || data.byteLength < 45) return false
  const png = new DataView(data)
  return png.getUint32(0) === 0x89504e47 && png.getUint32(4) === 0x0d0a1a0a &&
    png.getUint32(16) === 256 && png.getUint32(20) === 256 && png.getUint32(data.byteLength - 8) === 0x49454e44
}

export async function cachedTerrainTile(
  key: string, signal: AbortSignal, check: () => void, load: (signal: AbortSignal) => Promise<ResponseTile>
): Promise<ResponseTile> {
  signal.throwIfAborted()
  check()
  const db = await openCache()
  const cached = db && await read(db, key)
  signal.throwIfAborted()
  check()
  const now = Date.now()
  if (db && cached && now - cached.saved < MAX_AGE && reusableTile(key, cached.data)) {
    if (now - cached.used > HOUR) write(db, key, { ...cached, used: now })
    return { data: cached.data }
  }
  // A pitch change can cancel an edge tile between receiving its response
  // and storing it. Allow an already started DEM to finish briefly. No new
  // downloads start after cancellation, and privacy is checked again on write.
  const active = key.startsWith('dem-shared://') ? new AbortController() : undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => { timer = setTimeout(() => active?.abort(), 180) }
  if (active) signal.addEventListener('abort', cancel, { once: true })
  let result: ResponseTile
  try {
    result = await load(active?.signal ?? signal)
  } finally {
    signal.removeEventListener('abort', cancel)
    clearTimeout(timer)
  }
  check()
  if (db && !/no-store/i.test(result.cacheControl ?? '') && reusableTile(key, result.data)) {
    write(db, key, { data: result.data, saved: now, used: now })
  }
  signal.throwIfAborted()
  return result
}
