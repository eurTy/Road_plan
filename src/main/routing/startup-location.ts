import { fetchWithProxy, onlineNetworkAvailable } from './net-fetch'

type Center = [number, number]

export function createStartupLocation(
  allowed: () => boolean,
  online = () => !process.argv.includes('--offline-routing') && onlineNetworkAvailable(),
  request = fetchWithProxy
) {
  let lookup: Promise<Center | null> | undefined
  async function locate(): Promise<Center | null> {
    try {
      const response = await request('https://ipwho.is/?fields=success,longitude,latitude', {
        credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000)
      })
      if (!response.ok) return null
      const { success, longitude: x, latitude: y } = await response.json()
      if (success !== true || !Number.isFinite(x) || !Number.isFinite(y) ||
          Math.abs(x) > 180 || Math.abs(y) > 85.05 || (!x && !y)) return null
      return [Math.round(x * 100) / 100, Math.round(y * 100) / 100]
    } catch { return null }
  }
  return async (): Promise<Center | null> => {
    if (!allowed() || !online()) return null
    const center = await (lookup ??= locate())
    return allowed() && online() ? center : null
  }
}
