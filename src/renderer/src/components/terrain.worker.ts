import mlcontour from 'maplibre-contour'
import { contourPlan, filterContourTile } from '@shared/contour-quality'
import { MAX_SHADE_SPACING_M, repairTerrain, terrainLighting, terrainResolution } from '@shared/terrain-quality'
import { requestTile, serveTile, shadeDependencies } from './terrain-channel'

// The renderer owns network access, privacy checks and the original PNG cache.
// The worker shares one corrected surface between the mesh, shading and isolines.
const decoded = new WeakMap<Blob, ReturnType<typeof mlcontour.decodeParsedImage>>()
const shading = new WeakMap<Blob, Promise<Blob>>()
const dependencies = shadeDependencies()
const send = (url: string, port: MessagePort) => self.postMessage(url, { transfer: [port] })
const size = 256
const canvas = new OffscreenCanvas(size, size)
const context = canvas.getContext('2d', { willReadFrequently: true })!

function encode(values: Float32Array) {
  const pixels = context.createImageData(size, size)
  for (let i = 0; i < values.length; i++) {
    const v = Math.round((values[i] + 32768) * 256)
    pixels.data[4 * i] = v >> 16
    pixels.data[4 * i + 1] = (v >> 8) & 255
    pixels.data[4 * i + 2] = v & 255
    pixels.data[4 * i + 3] = 255
  }
  context.putImageData(pixels, 0, 0)
  return canvas.convertToBlob({ type: 'image/png' })
}

const manager = new mlcontour.LocalDemManager({
  demUrlPattern: 'dem-shared://{z}/{x}/{y}',
  encoding: 'terrarium', maxzoom: 15, cacheSize: 100, timeoutMs: 12000,
  async getTile(url, { signal }) {
    const bytes = await requestTile(send, url, signal)
    let data = new Blob([bytes], { type: 'image/png' })
    const image = await createImageBitmap(data, { colorSpaceConversion: 'none' })
    try {
      signal.throwIfAborted()
      if (image.width !== size || image.height !== size) throw new Error('地形瓦片尺寸错误')
      context.globalCompositeOperation = 'copy'
      context.drawImage(image, 0, 0)
    } finally {
      image.close()
    }
    const pixels = context.getImageData(0, 0, size, size)
    const tile = mlcontour.decodeParsedImage(size, size, 'terrarium', pixels.data)
    const [, , z, , y] = url.split('/')
    for (let i = 0; i < tile.data.length; i++) if (pixels.data[4 * i + 3] !== 255) tile.data[i] = NaN
    if (repairTerrain(tile.data, size, terrainResolution(Number(z), Number(y)))) data = await encode(tile.data)
    decoded.set(data, tile)
    const refreshShades = dependencies.available(url)
    if (refreshShades.length) self.postMessage({ refreshShades })
    return { data }
  },
  async decodeImage(data) { return decoded.get(data)! }
})

// Both filters reuse the DEMs already requested by the map or isoline tracer.
// The tracer loads a full 3x3 neighbourhood, shading may have fewer neighbours.
async function neighbourhood(z: number, x: number, y: number, source: Blob | AbortController) {
  const tiles = new Array<InstanceType<typeof mlcontour.HeightTile> | undefined>(9)
  const keys: string[] = []
  const limit = 2 ** z
  const shared = Array.from({ length: 9 }, async (_, i) => {
    const tx = (x + i % 3 - 1 + limit) % limit, ty = y + Math.floor(i / 3) - 1
    if (ty < 0 || ty >= limit) return
    const key = `dem-shared://${z}/${tx}/${ty}`
    keys[i] = key
    if (source instanceof Blob) {
      const data = i === 4 ? source : (await manager.tileCache.items.get(key)?.item)?.data
      if (data) tiles[i] = mlcontour.HeightTile.fromRawDem(decoded.get(data)!)
    } else {
      const tile = await manager.fetchAndParseTile(z, tx, ty, source)
      tiles[i] = mlcontour.HeightTile.fromRawDem(tile)
    }
  })
  if (source instanceof Blob) await Promise.race([Promise.allSettled(shared), new Promise(resolve => setTimeout(resolve, 180))])
  else await Promise.all(shared)
  return { surface: mlcontour.HeightTile.combineNeighbors(tiles)!, missing: keys.filter((_, i) => !tiles[i]) }
}

async function shade(data: Blob, z: number, x: number, y: number) {
  const spacing = terrainResolution(z, y)
  if (spacing > MAX_SHADE_SPACING_M) return data
  const ground = decoded.get(data)!.data
  const { surface, missing } = await neighbourhood(z, x, y, data)
  dependencies.record(`dem-shared://${z}/${x}/${y}`, { z, x, y }, missing)
  // A quick first frame may lack a neighbour. Do not retain its one-sided lighting.
  if (missing.length) shading.delete(data)
  const lit = terrainLighting(ground, size, spacing, surface.get)
  return lit === ground ? data : encode(lit)
}

self.onmessage = serveTile(async (url, controller) => {
  const [, , z, x, y] = url.split('?')[0].split('/').map(Number)
  if (url.startsWith('dem-shared://')) {
    const { data } = await manager.fetchTile(z, x, y, controller)
    controller.signal.throwIfAborted()
    // The transferable must not detach the tile shared by the mesh and contours.
    if (url.endsWith('?heights')) return decoded.get(data)!.data.slice().buffer
    if (!url.endsWith('?shade')) return data.arrayBuffer()
    let image = shading.get(data)
    if (!image) {
      image = shade(data, z, x, y)
      shading.set(data, image)
      void image.catch(() => { if (shading.get(data) === image) shading.delete(data) })
    }
    return (await image).arrayBuffer()
  }
  const { surface } = await neighbourhood(z, x, y, controller)
  controller.signal.throwIfAborted()
  const { levels, primary } = contourPlan(z, surface)
  const tile = await manager.fetchContourTile(z, x, y, { levels }, controller)
  controller.signal.throwIfAborted()
  return filterContourTile(tile.arrayBuffer, false, surface, levels[0], primary)
})
