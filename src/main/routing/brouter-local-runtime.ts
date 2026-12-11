import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { link, mkdir, rename, rm } from 'node:fs/promises'
import { get } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'

export async function copyRuntimeSeed(source: string, target: string, preferLink = false): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true })
  const pending = target + '.' + randomUUID() + '.tmp'
  try {
    if (preferLink) {
      // Large read-only segment files are safe to link when both directories share a volume.
      await link(source, pending).catch(() => pipeline(createReadStream(source), createWriteStream(pending, { flags: 'wx' })))
    } else {
      await pipeline(createReadStream(source), createWriteStream(pending, { flags: 'wx' }))
    }
    await rename(pending, target)
  } finally {
    await rm(pending, { force: true })
  }
}

export function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

export function runtimeJavaEnvironment(): NodeJS.ProcessEnv {
  const ignored = new Set(['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'CLASSPATH'])
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !ignored.has(name.toUpperCase())))
}

export function bundledBRouterEntry(runtimeDir: string, jarPath: string) {
  return {
    classPath: [path.join(runtimeDir, 'launcher'), jarPath].join(path.delimiter),
    mainClass: 'roadplan.routing.ParentBoundRouteServer'
  }
}

/** Local route coordinates bypass proxy settings and always stay on loopback. */
export function localHttp(address: string, signal: AbortSignal): Promise<Response> {
  const url = new URL(address)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) {
    return Promise.reject(new Error('本地算路地址无效'))
  }
  return new Promise((resolve, reject) => {
    const request = get(url, { signal, agent: false }, response => {
      const chunks: Buffer[] = []
      let bytes = 0
      response.on('data', (part: Buffer) => {
        bytes += part.length
        if (bytes > 64 * 1024 * 1024) {
          response.destroy(new Error('本地算路响应过大'))
        } else {
          chunks.push(part)
        }
      })
      response.once('error', reject)
      response.once('end', () => {
        const status = response.statusCode ?? 500
        const body = [204, 205, 304].includes(status) ? null : new Uint8Array(Buffer.concat(chunks))
        resolve(new Response(body, { status }))
      })
    })
    request.once('error', reject)
  })
}
