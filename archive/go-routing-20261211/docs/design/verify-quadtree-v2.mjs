import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

// A synthetic format check. It neither invokes the production router nor imports OSM data.
const out = process.argv[2] ?? 'dist/quadtree-sample'
mkdirSync(out, { recursive: true })
const magic = Buffer.from([82, 80, 76, 81, 84, 0, 2, 0])
const headerSize = 48
const entrySize = 24
const compressedLimit = 15 * 1024 * 1024
const decodedLimit = 48 * 1024 * 1024
const referenceFlag = 0x80000000
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const dataset = createHash('sha256').update('synthetic-quadtree-v2-snapshot-1').digest()
const activeDataset = dataset.toString('hex')

function gridKey(z, x, y) {
  let morton = 0n
  for (let bit = z - 1; bit >= 0; bit--) {
    morton = (morton << 2n) | BigInt(((y >> bit) & 1) * 2 + ((x >> bit) & 1))
  }
  return (BigInt(z) << 58n) | morton
}

function gridCell(z, lon, lat) {
  assert(Number.isInteger(z) && z >= 0 && z <= 29)
  assert(lon >= -1800000000 && lon <= 1800000000 && lat >= -900000000 && lat <= 900000000)
  const width = 1n << BigInt(z)
  const x = (BigInt(lon === 1800000000 ? -1800000000 : lon) + 1800000000n) * width / 3600000000n
  const y = (BigInt(lat) + 900000000n) * width / 1800000000n
  return [Number(x), Number(y === width ? width - 1n : y)]
}

const hexKey = (key) => key.toString(16).padStart(16, '0')
assert.deepEqual(gridCell(12, 1800000000, 900000000), [0, 4095])
assert.deepEqual(gridCell(12, -1800000000, 900000000), [0, 4095])
assert.deepEqual(gridCell(2, 0, 0), [2, 2])

const leaves = [
  [1, 0, 1], [1, 1, 0], [1, 0, 0],
  [2, 2, 2], [2, 3, 2], [2, 2, 3], [2, 3, 3]
].map(([z, x, y]) => ({ z, x, y, key: gridKey(z, x, y), nodes: [], arcs: [], roads: [], rules: [] }))

function owner(lon, lat) {
  const tile = leaves.find(({ z, x, y }) => {
    const [ix, iy] = gridCell(z, lon, lat)
    return ix === x && iy === y
  })
  assert(tile, 'point has no leaf')
  return tile
}

function sampleDEM(grid, width, col, row) {
  const [x, y] = [Math.floor(col), Math.floor(row)]
  let weighted = 0, used = 0
  for (let dy = 0; dy < 2; dy++) {
    for (let dx = 0; dx < 2; dx++) {
      const value = grid[(y + dy) * width + x + dx]
      const weight = (1 - Math.abs(col - x - dx)) * (1 - Math.abs(row - y - dy))
      if (value === -32768 || weight === 0) continue
      weighted += value * weight
      used += weight
    }
  }
  return used ? Math.round(weighted / used) : -32768
}

const dem = [10, 20, 30, -32768]
assert.equal(sampleDEM(dem, 2, .5, .5), 20)
assert.equal(sampleDEM(dem, 2, 1, 1), -32768)
const nodeData = [
  [1n, -2000, 800, 10], [2n, 0, 800, sampleDEM(dem, 2, .5, .5)],
  [3n, 2000, -800, 30], [4n, 4000, -1000, 26], [5n, 3000, 1000, 32],
  [6n, 0, 800, 35], [7n, 4000, -1000, 31], [8n, 3400, 1100, -32768]
]
const nodes = new Map(nodeData.map(([id, lon, lat, height]) => {
  const tile = owner(lon, lat)
  const node = { id, lon, lat, height, tile, index: tile.nodes.length }
  tile.nodes.push(node)
  return [id, node]
}))

const roads = [
  [101n, 1n, 2n, 20, 1], [102n, 2n, 3n, 30, 1], [103n, 3n, 4n, 16, 1],
  [104n, 3n, 5n, 26, 1], [105n, 5n, 4n, 25, 1],
  [106n, 6n, 7n, 23, 1], [107n, 2n, 4n, 24, 1, true],
  [108n, 8n, 3n, 15, 3]
].map(([id, fromId, toId, length, directions, prohibited = false]) => {
  const from = nodes.get(fromId), to = nodes.get(toId), tile = from.tile
  const road = { id, from, to, length, directions, prohibited, tile, index: tile.roads.length }
  tile.roads.push(road)
  if (!prohibited) {
    from.tile.arcs.push({ source: from, road, direction: 0 })
    if (directions & 2) to.tile.arcs.push({ source: to, road, direction: 1 })
  }
  return road
})
assert.equal(roads.length, 8)
const travelId = (edge, dir = 0n) => (edge << 1n) | dir
const onlyExit = { only: true, arcs: [101n, 102n, 104n].map((edge) => travelId(edge)) }
nodes.get(1n).tile.rules.push(onlyExit)

function rows(items, width, emit) {
  const output = Buffer.alloc(items.length * width)
  items.forEach((item, i) => emit(output.subarray(i * width, (i + 1) * width), item))
  return output
}
const u32s = (items) => rows(items, 4, (row, item) => row.writeUInt32LE(item))

function packTile(tile) {
  const portals = [], remoteRoads = []
  const nodeRef = (node) => {
    if (node.tile === tile) return node.index
    let index = portals.indexOf(node)
    if (index === -1) {
      index = portals.length
      portals.push(node)
    }
    return referenceFlag + index
  }
  const arcRef = ({ road, direction }) => {
    if (road.tile === tile) return 2 * road.index + direction
    let index = remoteRoads.indexOf(road)
    if (index === -1) {
      index = remoteRoads.length
      remoteRoads.push(road)
    }
    return referenceFlag + 2 * index + direction
  }
  const offsets = [0], arcRefs = []
  for (const node of tile.nodes) {
    arcRefs.push(...tile.arcs.filter(({ source }) => source === node).map(arcRef))
    offsets.push(arcRefs.length)
  }
  const segments = rows(tile.roads, 12, (row, road) => {
    row.writeUInt32LE(nodeRef(road.from))
    row.writeUInt32LE(nodeRef(road.to), 4)
    row.writeUInt32LE(road.index, 8)
  })
  const sections = [
    ['NODE', 10, rows(tile.nodes, 10, (row, node) => {
      row.writeInt32LE(node.lon)
      row.writeInt32LE(node.lat, 4)
      row.writeInt16LE(node.height, 8)
    })],
    ['NGID', 12, rows(tile.nodes, 12, (row, node) => {
      row.writeBigUInt64LE(node.id)
      row.writeUInt32LE(node.index, 8)
    })],
    ['OFFS', 4, u32s(offsets)], ['ARCS', 4, u32s(arcRefs)], ['SEGS', 12, segments],
    ['EIDS', 12, rows(tile.roads, 12, (row, road) => {
      row.writeBigUInt64LE(road.id)
      row.writeUInt32LE(road.index, 8)
    })],
    ['PROP', 12, rows(tile.roads, 12, (row, road) => {
      const bikeAccess = road.prohibited ? 2 : 1
      row.writeUInt16LE(road.directions | (bikeAccess << 2))
      row.writeFloatLE(1, 4)
      row.writeUInt32LE(0xffffffff, 8)
    })],
    ['LEN8', 8, rows(tile.roads, 8, (row, road) => row.writeDoubleLE(road.length))],
    ['PORT', 16, rows(portals, 16, (row, node) => {
      row.writeBigUInt64LE(node.id)
      row.writeBigUInt64LE(node.tile.key, 8)
    })],
    ['XSEG', 16, rows(remoteRoads, 16, (row, road) => {
      row.writeBigUInt64LE(road.id)
      row.writeBigUInt64LE(road.tile.key, 8)
    })],
    ['TRNS', 0, Buffer.concat(tile.rules.map((rule) => {
      const record = Buffer.alloc(8 + rule.arcs.length * 8)
      record.writeUInt16LE(rule.arcs.length)
      record.writeUInt16LE(rule.only ? 1 : 0, 2)
      rule.arcs.forEach((arc, i) => record.writeBigUInt64LE(arc, 8 + 8 * i))
      return record
    }))]
  ]
  const headerBytes = headerSize + entrySize * sections.length
  const header = Buffer.alloc(headerBytes)
  magic.copy(header)
  header.writeUInt32LE(headerBytes, 12)
  header.writeBigUInt64LE(tile.key, 16)
  dataset.copy(header, 24, 0, 16)
  header.writeUInt16LE(sections.length, 40)
  const body = []
  let offset = headerBytes, decodedBytes = 0
  for (let i = 0; i < sections.length; i++) {
    const [kind, stride, raw] = sections[i]
    const frame = zstdCompressSync(raw)
    const stored = frame.length < raw.length ? frame : raw
    const entry = header.subarray(headerSize + entrySize * i)
    entry.write(kind, 'ascii')
    entry.writeUInt8(stored === raw ? 0 : 1, 4)
    entry.writeUInt8(kind === 'LEN8' ? 0 : 1, 5)
    entry.writeUInt16LE(stride, 6)
    entry.writeUInt32LE(offset, 8)
    entry.writeUInt32LE(stored.length, 12)
    entry.writeUInt32LE(raw.length, 16)
    entry.writeUInt32LE(crc32(raw), 20)
    offset += stored.length
    decodedBytes += raw.length
    body.push(stored)
  }
  const packed = Buffer.concat([header, ...body])
  assert(packed.length <= compressedLimit && decodedBytes <= decodedLimit)
  return { packed, decodedBytes }
}

const hosted = new Map()
const entries = []
for (const tile of leaves.filter((tile) => tile.nodes.length)) {
  const { packed, decodedBytes } = packTile(tile)
  const checksum = sha256(packed)
  hosted.set(tile.key, packed)
  const path = hexKey(tile.key) + '.rqt'
  writeFileSync(join(out, path), packed)
  entries.push({ id: hexKey(tile.key), z: tile.z, x: tile.x, y: tile.y,
    file: path, bytes: packed.length, decodedBytes, sha256: checksum })
}
const manifest = {
  schema: 'roadplan.quadtree', major: 2, minor: 0, datasetId: activeDataset,
  coordinateGrid: 'wgs84-linear-e7', tileVersion: 1, zMax: 2,
  source: { osm: 'synthetic', osmSnapshot: 'sample-1',
    dem: 'synthetic-bilinear-sample', verticalDatum: 'synthetic', accessPolicy: 'sample-policy-1' },
  maxTileBytes: compressedLimit, targetTileBytes: 8 * 1024 * 1024, maxDecodedTileBytes: decodedLimit,
  tiles: entries
}
const manifestPath = join(out, 'manifest.json')
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')

function readTile(bytes, entry, expectedVersion) {
  assert(bytes.length <= compressedLimit && bytes.length === entry.bytes, 'invalid stored size')
  assert.equal(sha256(bytes), entry.sha256, 'invalid tile SHA-256')
  assert(bytes.subarray(0, 8).equals(magic), 'invalid tile format')
  assert.equal(bytes.readUInt16LE(8), 0, 'unsupported minor version')
  assert.equal(bytes.readUInt16LE(10), 0, 'unsupported tile flags')
  assert.equal(hexKey(bytes.readBigUInt64LE(16)), entry.id, 'tile ID mismatch')
  assert(bytes.subarray(24, 40).equals(Buffer.from(expectedVersion.slice(0, 32), 'hex')), 'mixed dataset')
  assert.equal(bytes.readUInt16LE(42), 0, 'invalid reserved header')
  assert.equal(bytes.readUInt32LE(44), 0, 'invalid reserved header')
  const count = bytes.readUInt16LE(40)
  const headerBytes = bytes.readUInt32LE(12)
  assert(headerBytes === headerSize + count * entrySize && headerBytes <= bytes.length, 'invalid directory')
  let pos = headerBytes, decoded = 0
  const data = new Map()
  const seen = new Set()
  const supported = new Set(['NODE', 'NGID', 'OFFS', 'ARCS', 'SEGS', 'EIDS', 'PROP', 'LEN8', 'PORT', 'XSEG', 'TRNS'])
  for (let i = 0; i < count; i++) {
    const entryStart = headerSize + i * entrySize
    const e = bytes.subarray(entryStart, entryStart + entrySize)
    const name = e.toString('ascii', 0, 4)
    assert(!seen.has(name), 'duplicate section')
    seen.add(name)
    assert(supported.has(name) || !(e[5] & 1), 'unknown required section')
    const stride = e.readUInt16LE(6), offset = e.readUInt32LE(8)
    const stored = e.readUInt32LE(12), rawBytes = e.readUInt32LE(16)
    decoded += rawBytes
    assert(offset === pos && stored <= bytes.length - offset, 'invalid section range')
    assert(decoded <= decodedLimit, 'decoded tile exceeds limit')
    assert(stride === 0 || rawBytes % stride === 0, 'invalid row width')
    if (!supported.has(name)) {
      pos += stored
      continue
    }
    assert(e[4] <= 1, 'unsupported codec')
    const frame = bytes.subarray(offset, offset + stored)
    const raw = e[4] === 1 ? zstdDecompressSync(frame, { maxOutputLength: Math.max(1, rawBytes) }) : frame
    assert(raw.length === rawBytes && crc32(raw) === e.readUInt32LE(20), 'invalid uncompressed section')
    data.set(name, raw)
    pos += stored
  }
  assert(decoded === entry.decodedBytes && pos === bytes.length, 'invalid declared tile lengths')
  for (const name of supported) {
    if (name !== 'LEN8') assert(data.has(name), 'missing required section')
  }
  return data
}

const active = JSON.parse(readFileSync(manifestPath, 'utf8'))
const tileEntries = new Map(active.tiles.map(entry => [BigInt('0x' + entry.id), entry]))
const filesOnDisk = new Map(active.tiles.map(entry => [BigInt('0x' + entry.id), readFileSync(join(out, entry.file))]))
const decoded = new Map()
function open(key) {
  assert(tileEntries.has(key), 'missing tile from manifest')
  if (!decoded.has(key)) decoded.set(key, readTile(filesOnDisk.get(key), tileEntries.get(key), active.datasetId))
  return decoded.get(key)
}

function findGlobal(records, id) {
  for (let p = 0; p < records.length; p += 12) {
    if (records.readBigUInt64LE(p) === id) return records.readUInt32LE(p + 8)
  }
  assert.fail('unresolved global ID')
}

function lookupLocal(records, index) {
  for (let p = 0; p < records.length; p += 12) {
    if (records.readUInt32LE(p + 8) === index) return records.readBigUInt64LE(p)
  }
  assert.fail('no global ID for fixture slot')
}

function targetNode(tile, key, ref) {
  if (ref < referenceFlag) return { tile: key, node: ref }
  const portals = tile.get('PORT')
  const pos = (ref - referenceFlag) * 16
  const id = portals.readBigUInt64LE(pos), targetKey = portals.readBigUInt64LE(pos + 8)
  return { tile: targetKey, node: findGlobal(open(targetKey).get('NGID'), id) }
}

function outgoing(at) {
  const core = open(at.tile)
  const starts = core.get('OFFS'), arcs = core.get('ARCS')
  const start = starts.readUInt32LE(at.node * 4), end = starts.readUInt32LE((at.node + 1) * 4)
  const result = []
  for (let i = start; i < end; i++) {
    const ref = arcs.readUInt32LE(i * 4)
    const foreign = ref >= referenceFlag
    const value = foreign ? ref - referenceFlag : ref
    const dir = value % 2
    let seg = Math.floor(value / 2), tile = core, key = at.tile
    if (foreign) {
      const refs = core.get('XSEG')
      const id = refs.readBigUInt64LE(seg * 16)
      key = refs.readBigUInt64LE(seg * 16 + 8)
      tile = open(key)
      seg = findGlobal(tile.get('EIDS'), id)
    }
    const edges = tile.get('SEGS')
    const fromRef = edges.readUInt32LE(seg * 12 + dir * 4)
    const toRef = edges.readUInt32LE(seg * 12 + (1 - dir) * 4)
    const from = targetNode(tile, key, fromRef)
    assert.deepEqual(from, at, 'arc CSR owner mismatch')
    const propIndex = edges.readUInt32LE(seg * 12 + 8)
    const props = tile.get('PROP').readUInt16LE(propIndex * 12)
    if (!(props & (1 << dir)) || ((props >> 2) & 3) === 2) continue
    const edgeId = lookupLocal(tile.get('EIDS'), seg)
    result.push({ to: targetNode(tile, key, toRef), id: travelId(edgeId, BigInt(dir)),
      cost: tile.get('LEN8').readDoubleLE(seg * 8) })
  }
  return result
}

const rules = []
for (const key of tileEntries.keys()) {
  const raw = open(key).get('TRNS')
  for (let p = 0; p < raw.length;) {
    const count = raw.readUInt16LE(p), only = raw.readUInt16LE(p + 2) === 1
    const arcs = Array.from({ length: count }, (_, i) => raw.readBigUInt64LE(p + 8 + 8 * i))
    rules.push({ arcs, only })
    p += 8 + count * 8
  }
}

// Tiny finite fixture oracle. Production builds an automaton instead of applying this scan.
function route(origin, destination, policies = rules) {
  const s = nodes.get(origin)
  const at = { tile: s.tile.key, node: findGlobal(open(s.tile.key).get('NGID'), origin) }
  const options = [{ at, walked: [origin], traversed: [], cost: 0 }]
  while (options.length) {
    options.sort((a, b) => a.cost - b.cost)
    const state = options.shift()
    if (state.walked.at(-1) === destination) return state
    for (const move of outgoing(state.at)) {
      const id = lookupLocal(open(move.to.tile).get('NGID'), move.to.node)
      if (state.walked.includes(id)) continue
      const matches = policies.filter(({ arcs }) => state.traversed.length >= arcs.length - 1 &&
        arcs.slice(0, -1).every((arc, i) => arc === state.traversed[state.traversed.length - arcs.length + 1 + i]))
      const allowedOnly = matches.filter(rule => rule.only)
      if (matches.some(rule => !rule.only && rule.arcs.at(-1) === move.id) ||
          (allowedOnly.length && !allowedOnly.some(rule => rule.arcs.at(-1) === move.id))) continue
      options.push({ at: move.to, walked: [...state.walked, id], traversed: [...state.traversed, move.id], cost: state.cost + move.cost })
    }
  }
}

const restricted = route(1n, 4n)
const control = route(1n, 4n, [])
assert.deepEqual(restricted.walked, [1n, 2n, 3n, 5n, 4n])
assert.equal(restricted.cost, 101)
assert.deepEqual(control.walked, [1n, 2n, 3n, 4n]) // 2→4 banned even without turns
assert.equal(control.cost, 66)
const noTurn = { only: false, arcs: [101n, 102n, 103n].map((edge) => travelId(edge)) }
assert.deepEqual(route(1n, 4n, [noTurn]).walked, restricted.walked)
assert.equal(route(4n, 1n), undefined) // one-way over multiple leaves
assert.equal(route(1n, 7n), undefined) // same coordinates as junction but different node ID
assert.notEqual(nodes.get(3n).tile.key, nodes.get(8n).tile.key)
assert(open(nodes.get(3n).tile.key).get('XSEG').length > 0)
assert.equal(route(3n, 8n).cost, 15) // backward arc on the other tile, via XSEG
assert.equal(route(8n, 3n).cost, 15)
assert.equal(new Set(restricted.walked.map(id => nodes.get(id).tile.key)).size, 3)
const shared = nodes.get(2n)
assert.equal(open(shared.tile.key).get('NODE').readInt16LE(shared.index * 10 + 8), 20)
const missingHeight = nodes.get(8n)
assert.equal(open(missingHeight.tile.key).get('NODE').readInt16LE(missingHeight.index * 10 + 8), -32768)
const entry = entries[0], bytes = hosted.get(BigInt('0x' + entry.id))
assert.throws(() => readTile(bytes, entry, '0'.repeat(64)), /mixed dataset/)
const bad = Buffer.from(bytes)
bad[bad.length - 1] ^= 1
assert.throws(() => readTile(bad, entry, activeDataset), /invalid tile SHA-256/)
const missing = tileEntries.get(nodes.get(3n).tile.key)
tileEntries.delete(nodes.get(3n).tile.key)
assert.throws(() => route(1n, 4n), /missing tile/)
tileEntries.set(nodes.get(3n).tile.key, missing)
const foreignVersion = Buffer.from(bytes)
foreignVersion[24] ^= 1
assert.throws(() => readTile(foreignVersion, { ...entry, sha256: sha256(foreignVersion) }, activeDataset), /mixed dataset/)
assert(entries.every(entry => entry.bytes <= compressedLimit && entry.decodedBytes <= decodedLimit))
const hasZstdFrame = [...hosted.values()].some(bytes => {
  for (let i = 0; i < bytes.readUInt16LE(40); i++) if (bytes[headerSize + i * entrySize + 4] === 1) return true
  return false
})
assert(hasZstdFrame, 'fixture must exercise the compressed codec')

const report = { graph: 'synthetic, no nationwide compilation', tiles: entries,
  traversal: { restricted: restricted.walked.map(String), cost: restricted.cost,
    control: control.walked.map(String), controlCost: control.cost, leavesCrossed: 3 },
  checks: ['tile coordinates and dateline ownership', 'v2 directory and zstd/CRC32 round-trip',
    'only-turn and no-turn retained through three leaves', 'explicit ban blocks shorter arc', 'one-way intact',
    'coincident nodes remain disconnected', 'backward cross-tile edge loads canonical owner',
    'DEM interpolation and no-data', 'missing tile detected', 'SHA-256 corruption and mixed versions rejected'] }
writeFileSync(join(out, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
process.stdout.write(JSON.stringify({ tiles: entries.map(({ id, bytes, decodedBytes }) => ({ id, bytes, decodedBytes })), ...report.traversal, passed: report.checks.length }) + '\n')
