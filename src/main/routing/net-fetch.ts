import { createRequire } from 'module'
import { homepage, version } from '../../../package.json'

export const desktopUserAgent = `Meridian/${version} (cycling route planner; ${homepage})`

const require = createRequire(import.meta.url)

export function onlineNetworkAvailable(): boolean {
  try {
    const electron = require('electron') as { net?: { isOnline?: () => boolean } }
    return electron?.net?.isOnline?.() ?? true
  } catch {
    return true
  }
}

export function untilCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

/**
 * Uses Electron's `net.fetch` when running inside Electron main process (so Windows
 * system proxy / VPN rules are respected automatically), falling back to global `fetch`
 * in plain Node.js / Vitest environments.
 */
export async function fetchWithProxy(url: string, init?: RequestInit): Promise<Response> {
  try {
    const electron = require('electron') as { net?: { fetch?: typeof fetch } }
    if (electron?.net?.fetch) {
      return electron.net.fetch(url, init)
    }
  } catch {
    // Running outside Electron (e.g. Vitest)
  }
  return fetch(url, init)
}
