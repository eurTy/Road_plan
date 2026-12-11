import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { ClimbPreference, Coord, LocalRoadMap, NogoPoint } from '../../shared/types'

const execFileAsync = promisify(execFile)

export interface NativeGraph {
  coordinates: Coord[]
  rows: ({ start: number; end: number; distM: number; tags: string } | null)[]
  complete: boolean
  distanceM: number
}

export type LocalProfile = 'distance' | 'major' | 'climb' | 'frontage'
export type NativeNogo = NogoPoint & { allowNearbySnap?: true }

export interface LocalRouteReply {
  baseline?: NativeGraph
  candidate?: NativeGraph
  snapDistances?: number[]
  snapPoints?: [number, number][]
  issue?: 'blocked-stop' | 'outside' | 'no-snap' | 'disconnected' | 'no-route'
  stop?: number
  missingStops?: number[]
}

export type RouteAlignment = 'matches' | 'away' | 'uncertain'
export interface AlignmentPair {
  reference: number
  path: number
  nearM: number
  minimumLengthM: number
  sharedRunM?: number
}

interface PendingReply {
  finish: (value: unknown) => void
  fail: (error: unknown) => void
}

/** A single stdio connection carries the route work and its cancellation messages. */
export class NativeRouting {
  private child: ChildProcessWithoutNullStreams | undefined
  private sequence = 0
  private readonly pending = new Map<number, PendingReply>()
  private importer?: AbortController
  private disabled = false

  constructor(private readonly executable: string) {}

  get available(): boolean {
    return !this.disabled && (this.child !== undefined || existsSync(this.executable))
  }

  warm(): void {
    this.start()
  }

  align(lines: Coord[][], alignments: AlignmentPair[], signal: AbortSignal): Promise<RouteAlignment[] | undefined> {
    if (!this.available) return Promise.resolve(undefined)
    return this.call<RouteAlignment[]>({ op: 'align', lines, alignments, background: true }, signal)
  }

  localMap(mapPath: string, signal: AbortSignal): Promise<LocalRoadMap | undefined> {
    return this.call<LocalRoadMap>({ op: 'local-map', mapPath }, signal)
  }

  localRoute(mapPath: string, points: [number, number][], mode: LocalProfile, nogos: readonly NativeNogo[],
    timeoutMs: number, background: boolean, signal: AbortSignal, climb?: ClimbPreference): Promise<LocalRouteReply | undefined> {
    return this.call<LocalRouteReply>({
      op: 'local-route', mapPath, timeoutMs, background, localRoute: { points, mode, nogos, climb }
    }, signal)
  }

  async importRoadMap(output: string, files: string[], signal?: AbortSignal): Promise<void> {
    if (!this.available) throw new Error('找不到 RoadPlan Go 算路引擎')
    if (this.importer) throw new Error('正在导入路网')
    const controller = new AbortController()
    this.importer = controller
    try {
      await execFileAsync(this.executable, ['--import-osm', output, ...files], {
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        windowsHide: true, maxBuffer: 1 << 20
      })
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr?.trim()
      throw new Error(detail ? `路网导入失败 · ${detail}` : '路网导入失败')
    } finally {
      this.importer = undefined
    }
  }

  close(): void {
    this.disabled = true
    this.importer?.abort()
    this.child?.stdin.end()
    this.child?.kill()
  }

  private start(): ChildProcessWithoutNullStreams | undefined {
    if (this.child || !this.available) return this.child
    const child = spawn(this.executable, [], { windowsHide: true })
    this.child = child
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    child.stderr.resume()
    const disconnected = () => {
      if (this.child !== child) return
      this.child = undefined
      lines.close()
      child.kill()
      const error = new Error('Routing worker connection closed')
      error.name = 'NetworkError'
      for (const pending of this.pending.values()) pending.fail(error)
      this.pending.clear()
    }
    child.on('error', (err) => {
      if (['ENOENT', 'ENOEXEC', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) this.disabled = true
      disconnected()
    })
    child.on('exit', disconnected)
    child.stdin.on('error', disconnected)
    lines.on('line', (line) => {
      if (this.child !== child) return
      let response: { id: number; result?: unknown; error?: { code: string; message: string } }
      try { response = JSON.parse(line) } catch { disconnected(); return }
      const pending = this.pending.get(response.id)
      if (!pending) return
      if (!response.error) pending.finish(response.result)
      else {
        const { code, message } = response.error
        const error = code === 'invalid-json' ? new SyntaxError(message) : new Error(message)
        if (code === 'timeout') error.name = 'TimeoutError'
        else if (code === 'network') error.name = 'NetworkError'
        pending.fail(error)
      }
    })
    return child
  }

  private send(child: ChildProcessWithoutNullStreams, msg: object): void {
    if (child === this.child && child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n')
  }

  private call<T>(message: object, signal?: AbortSignal): Promise<T | undefined> {
    signal?.throwIfAborted()
    const child = this.start()
    if (!child) return Promise.resolve(undefined)
    const id = ++this.sequence
    return new Promise<T | undefined>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', cancel)
        this.pending.delete(id)
      }
      const cancel = () => {
        cleanup()
        this.send(child, { op: 'cancel', id })
        reject(signal?.reason)
      }
      this.pending.set(id, { finish: (value) => { cleanup(); resolve(value as T) }, fail: (err) => { cleanup(); reject(err) } })
      signal?.addEventListener('abort', cancel, { once: true })
      this.send(child, { ...message, id })
    })
  }
}
