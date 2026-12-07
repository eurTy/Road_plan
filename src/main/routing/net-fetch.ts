import { createRequire } from 'module'

const require = createRequire(import.meta.url)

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
