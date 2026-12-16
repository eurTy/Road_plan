type Send = (url: string, port: MessagePort) => void
type Read = (url: string, controller: AbortController) => Promise<ArrayBuffer>

export type ShadeTile = { z: number; x: number; y: number }

// Only listen for DEMs that other consumers actually load. Re-rendering a
// partial shade records a fresh dependency list for any remaining neighbours.
export function shadeDependencies() {
  const pending = new Map<string, { tile: ShadeTile; missing: string[] }>()
  return {
    record(key: string, tile: ShadeTile, missing: string[]) {
      pending.delete(key)
      if (!missing.length) return
      pending.set(key, { tile, missing })
      if (pending.size > 100) pending.delete(pending.keys().next().value!)
    },
    available(key: string) {
      const tiles: ShadeTile[] = []
      for (const [id, item] of pending) {
        if (!item.missing.includes(key)) continue
        pending.delete(id)
        tiles.push(item.tile)
      }
      return tiles
    }
  }
}

// Each tile has its own reply port. Cancelling a tile also cancels its worker
// job and downloads that are no longer needed by another consumer.
export async function requestTile(send: Send, url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  signal.throwIfAborted()
  const { port1, port2 } = new MessageChannel()
  const stop = AbortSignal.any([signal, AbortSignal.timeout(16000)])
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const cancel = () => {
      port1.postMessage('abort')
      port1.close()
      reject(stop.reason)
    }
    stop.addEventListener('abort', cancel, { once: true })
    port1.onmessage = ({ data }) => {
      stop.removeEventListener('abort', cancel)
      port1.close()
      if (data instanceof ArrayBuffer) resolve(data)
      else reject(new Error(data))
    }
    try {
      send(url, port2)
    } catch (error) {
      stop.removeEventListener('abort', cancel)
      port1.close()
      port2.close()
      reject(error)
    }
  })
}

export function serveTile(read: Read) {
  return async ({ data: url, ports: [port] }: MessageEvent<string>) => {
    const controller = new AbortController()
    port.onmessage = () => controller.abort()
    try {
      const data = await read(url, controller)
      if (!controller.signal.aborted) port.postMessage(data, [data])
    } catch (error) {
      if (!controller.signal.aborted) port.postMessage(error instanceof Error ? error.message : '地形瓦片读取失败')
    } finally {
      port.close()
    }
  }
}
