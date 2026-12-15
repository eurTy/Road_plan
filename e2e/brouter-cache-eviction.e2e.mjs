import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright-core'

const [executable, output] = process.argv.slice(2)
assert.equal(process.platform, 'win32', 'Windows is required for the RD5 file-sharing regression')
assert(executable, 'Usage: node e2e/brouter-cache-eviction.e2e.mjs <unpacked-app.exe> [output.jsonl]')
const exe = fs.realpathSync(executable)
const resourceCore = path.join(path.dirname(exe), 'resources', 'routing-core')
const javaExe = fs.realpathSync(path.join(resourceCore, 'jre', 'bin', 'java.exe'))
const temp = fs.realpathSync(os.tmpdir())
const profile = fs.mkdtempSync(path.join(temp, 'roadplan-cache-eviction-'))
const cache = path.join(profile, 'brouter', 'segments4')
const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const pairedCore = ['E115_N20.rd5', 'E115_N25.rd5']
const taizhou = [[121.44103, 28.65417], [121.03284, 28.21950]]
const tile = 'E120_N25.rd5'
const tileFile = path.join(cache, tile)
const tileUrl = `https://brouter.de/brouter/segments4/${tile}`
const MiB = 1024 ** 2
const limit = 512
// Real disk files provide cache pressure. Neither is a road-network fixture or served to Java.
const fillers = [['W120_N40.rd5', 110], ['W115_N40.rd5', 410]]

function emit(stage, fields) {
  const row = JSON.stringify({ stage, ...fields })
  console.log(row)
  if (output) fs.appendFileSync(output, row + '\n', 'utf8')
}

function checksum(file) {
  return { bytes: fs.statSync(file).size, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
}

function javaIdentity(parentPid) {
  assert(Number.isSafeInteger(parentPid) && parentPid > 0)
  const json = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${parentPid} AND Name = 'java.exe'" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`],
  { encoding: 'utf8', windowsHide: true, timeout: 15_000 }).trim()
  assert(json, 'The packaged Electron process must keep a real Java child running')
  const java = JSON.parse(json)
  assert.equal(fs.realpathSync(java.ExecutablePath).toLowerCase(), javaExe.toLowerCase())
  assert(java.CommandLine.toLowerCase().includes(cache.toLowerCase()))
  const port = Number(java.CommandLine.match(/\s(\d+)\s\d+\s127\.0\.0\.1\s*$/)?.[1])
  assert(port > 0 && port < 65_536)
  return { pid: java.ProcessId, port }
}

function tileState(names) {
  return Object.fromEntries(names.map((name) => [name, fs.existsSync(path.join(cache, name))]))
}

function coreState() {
  return Object.fromEntries(pairedCore.map((name) => [name, {
    packaged: checksum(path.join(resourceCore, 'segments4', name)),
    runtime: checksum(path.join(cache, name))
  }]))
}

function writePressure(entries) {
  const newest = Date.now() + 60_000
  for (const [index, [name, sizeMiB]] of entries.entries()) {
    const file = path.join(cache, name)
    fs.closeSync(fs.openSync(file, 'a'))
    fs.truncateSync(file, sizeMiB * MiB)
    const timestamp = new Date(newest + index * 1000)
    fs.utimesSync(file, timestamp, timestamp)
  }
}

async function observeAutomaticUnlink() {
  const unlock = performance.now()
  while (fs.existsSync(tileFile) && performance.now() - unlock < 10_000) await delay(50)
  assert.equal(fs.existsSync(tileFile), false, 'The cache must retry the unlink when the Windows handle is released')
  return Math.round(performance.now() - unlock)
}

function checkRoute(route) {
  assert.equal(route.source, 'local-brouter', JSON.stringify(route))
  assert(route.distanceM > 1_000 && route.vertices > 10, JSON.stringify(route))
  assert(route.allLocal, JSON.stringify(route))
}

async function holdWindowsReadHandle(file) {
  // A separate Windows file handle permits readers only and deliberately omits FILE_SHARE_DELETE.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$file = [IO.File]::Open($env:ROADPLAN_TEST_LOCKED_RD5, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
    "try { [Console]::WriteLine('LOCKED'); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }"
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    windowsHide: true, env: { ...process.env, ROADPLAN_TEST_LOCKED_RD5: file }, stdio: ['pipe', 'pipe', 'pipe']
  })
  const lines = createInterface({ input: child.stdout })
  const exited = once(child, 'exit')
  let errorOutput = ''
  child.stderr.setEncoding('utf8').on('data', (data) => { errorOutput += data })
  try {
    const firstOutput = once(lines, 'line', { signal: AbortSignal.timeout(10_000) }).then(([line]) => line)
    const message = await Promise.race([firstOutput, exited.then(() => errorOutput)])
    assert.equal(message, 'LOCKED')
  } catch (error) {
    child.kill()
    throw error
  } finally {
    lines.close()
  }
  return async () => {
    child.stdin.end('\n')
    const [code] = await exited
    assert.equal(code, 0, errorOutput)
  }
}

async function solve(win, requestKey, removeAfterSolve = false) {
  return win.evaluate(async ({ points, tile, requestKey, removeAfterSolve }) => {
    const api = window.roadplan
    const start = performance.now()
    const progress = []
    const unsubscribe = api.onRouteProgress(requestKey, (stage, piece) => {
      if (piece || stage === 'routing') progress.push({
        stage, tile: piece?.tile, bytes: piece?.downloadedBytes, elapsedMs: Math.round(performance.now() - start)
      })
    })
    try {
      const result = await api.computeRoute(points, 'cycle-shortest', { requestKey, onlineFallback: 'never' })
      const finished = performance.now()
      const deleteStarted = removeAfterSolve ? performance.now() : undefined
      const deleted = removeAfterSolve ? await api.deleteCachedTile(tile) : undefined
      return {
        source: result.source, distanceM: result.distanceM, vertices: result.coordinates.length,
        allLocal: result.parts?.every((part) => part.source === 'local-brouter'),
        warning: result.warning, issue: result.routingIssue, totalMs: Math.round(finished - start),
        progressEvents: progress.length, finalCoverage: progress.findLast((event) => event.tile === tile),
        deletion: deleted && {
          invokedAfterRouteMs: Math.round(deleteStarted - finished),
          durationMs: Math.round(performance.now() - deleteStarted),
          stillIndexed: deleted.cache.entries.some((entry) => entry.name === tile),
          usageBytes: deleted.cache.usageBytes
        }
      }
    } finally {
      unsubscribe()
    }
  }, { points: taizhou, tile, requestKey, removeAfterSolve })
}

let app
try {
  if (output) fs.writeFileSync(output, '', 'utf8')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(JAVA.*|JDK.*|_JAVA_OPTIONS|CLASSPATH|ROADPLAN_HIDDEN_FIXTURE|ELECTRON_(RENDERER_URL|RUN_AS_NODE)|ROADPLAN_BROUTER_URL)$/i.test(key)))
  Object.assign(env, { ROADPLAN_ALLOW_MULTI_INSTANCE: '1', AMAP_WEB_SERVICE_KEY: '' })
  const start = performance.now()
  app = await electron.launch({ executablePath: exe, env, args: [`--user-data-dir=${profile}`, '--no-geoip'] })
  const proc = await app.evaluate(({ app, net, session }, { tileUrl }) => {
    const requests = []
    const realFetch = net.fetch.bind(net)
    const state = globalThis.cacheEvictionNetwork = { allowed: true, requests }
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, reply) => {
      reply({ cancel: new URL(url).hostname !== '127.0.0.1' && !(state.allowed && url === tileUrl) })
    })
    net.fetch = async (address, options) => {
      if (String(address) !== tileUrl) throw new Error('The cache fixture permits only the official Taizhou tile')
      const event = { url: tileUrl, allowed: state.allowed }
      requests.push(event)
      if (!state.allowed) throw new Error('Network is disabled for the warm-cache test')
      const start = performance.now()
      const response = await realFetch(address, { ...options, cache: 'no-store' })
      Object.assign(event, { status: response.status, headerMs: Math.round(performance.now() - start),
        bytes: Number(response.headers.get('content-length')) || null })
      return response
    }
    return { packaged: app.isPackaged, profile: app.getPath('userData'), pid: process.pid }
  }, { tileUrl })
  assert(proc.packaged && path.resolve(proc.profile) === path.resolve(profile), 'The test requires an isolated packaged app')
  const win = await app.firstWindow()
  await win.waitForFunction(async () => (await window.roadplan?.getLocalRoutingStatus())?.running, undefined, { timeout: 30_000 })
  const status = () => win.evaluate(() => window.roadplan.getLocalRoutingStatus())
  const setLimit = (limitMiB) => win.evaluate((value) => window.roadplan.setTileCacheLimit(value), limitMiB)
  const allow = (allowed) => app.evaluate((_electron, allowed) => { globalThis.cacheEvictionNetwork.allowed = allowed }, allowed)
  const requests = () => app.evaluate(() => globalThis.cacheEvictionNetwork.requests)
  const identity = javaIdentity(proc.pid)
  assert.deepEqual((await status()).segments, { bundled: pairedCore, cached: [] })
  const originalCore = coreState()
  for (const { packaged, runtime } of Object.values(originalCore)) assert.deepEqual(packaged, runtime)
  emit('packaged-start', { platform: process.platform, packaged: proc.packaged, electronPid: proc.pid,
    java: identity, elapsedMs: Math.round(performance.now() - start), waypoints: taizhou, core: originalCore })

  const first = await solve(win, 'initial-download')
  checkRoute(first)
  const originalTile = checksum(tileFile)
  assert(first.finalCoverage?.bytes === originalTile.bytes, JSON.stringify(first))
  const initialRequests = await requests()
  assert.equal(initialRequests.length, 1)
  assert.equal(initialRequests[0].status, 200)
  emit('initial-live-download', { ...first, tile: originalTile, http: initialRequests })

  await allow(false)
  const warm = await solve(win, 'warm-offline-and-single-delete', true)
  checkRoute(warm)
  assert.equal(warm.finalCoverage, undefined)
  assert.equal(warm.deletion?.stillIndexed, false)
  assert.equal(fs.existsSync(tileFile), false)
  assert.equal((await requests()).length, 1, 'The offline solve must not issue a tile request')
  assert.deepEqual(javaIdentity(proc.pid), identity)
  emit('warm-offline-and-single-delete', { ...warm, tile: tileState([tile]), httpRequestsDuringOfflineRoute: 0, java: identity })

  await allow(true)
  const afterDelete = await solve(win, 'recover-after-single-delete')
  checkRoute(afterDelete)
  assert.deepEqual(checksum(tileFile), originalTile)
  assert.equal(afterDelete.distanceM, warm.distanceM)
  const deletionRequests = await requests()
  assert.equal(deletionRequests.length, 2)
  assert.equal(deletionRequests[1].status, 200)
  emit('recover-after-single-delete', { ...afterDelete, tile: checksum(tileFile), http: deletionRequests.slice(1) })

  writePressure(fillers)
  const beforeTrim = (await status()).cache
  assert(beforeTrim.usageBytes > limit * MiB)
  const byRecency = [...beforeTrim.entries].sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  assert.deepEqual(byRecency.map(({ name }) => name), [tile, ...fillers.map(([name]) => name)])
  const trimStart = performance.now()
  const afterTrim = (await setLimit(limit)).cache
  const trimMs = Math.round(performance.now() - trimStart)
  assert.equal(afterTrim.limitMiB, limit)
  assert(afterTrim.usageBytes < limit * MiB * 0.85)
  assert.deepEqual(afterTrim.entries.map(({ name }) => name), [fillers[1][0]])
  const lruFiles = tileState([tile, ...fillers.map(([name]) => name)])
  assert.deepEqual(Object.values(lruFiles), [false, false, true])
  assert.deepEqual(coreState(), originalCore)
  assert.deepEqual(javaIdentity(proc.pid), identity)
  emit('limit-and-lru', { durationMs: trimMs, limitMiB: limit, targetRatio: 0.85,
    beforeBytes: beforeTrim.usageBytes, afterBytes: afterTrim.usageBytes, oldestFirst: byRecency,
    disk: lruFiles, core: coreState(), java: identity })

  const afterLru = await solve(win, 'recover-after-lru')
  checkRoute(afterLru)
  assert.deepEqual(checksum(tileFile), originalTile)
  assert.equal(afterLru.distanceM, warm.distanceM)
  const lruRequests = await requests()
  assert.equal(lruRequests.length, 3)
  assert.equal(lruRequests[2].status, 200)
  emit('recover-after-lru', { ...afterLru, tile: checksum(tileFile), http: lruRequests.slice(2) })

  // Keep the newest pressure file locked as well, leaving no other eligible
  // victim when the old filler is removed and the cache is still above 85%.
  await setLimit(2048)
  const [oldFiller, newestFiller] = fillers.map(([name]) => name)
  writePressure([[oldFiller, 80], [newestFiller, 430]])
  const releaseFiller = await holdWindowsReadHandle(path.join(cache, newestFiller))
  try {
    const releaseTaizhou = await holdWindowsReadHandle(tileFile)
    try {
      const limited = await setLimit(limit)
      assert.equal(limited.cache.usageBytes, 430 * MiB + originalTile.bytes)
      assert(limited.cache.usageBytes > limit * MiB * 0.85)
      const lockedFiles = tileState([tile, oldFiller, newestFiller])
      assert.deepEqual(Object.values(lockedFiles), [true, false, true])
      emit('locked-lru-deferred', { sharing: 'FileShare.Read', usageBytes: limited.cache.usageBytes, disk: lockedFiles })
    } finally {
      await releaseTaizhou()
    }
    const retryMs = await observeAutomaticUnlink()
    const trimmed = await status()
    assert.equal(trimmed.cache.usageBytes, 430 * MiB)
    assert.deepEqual(trimmed.cache.entries.map((entry) => entry.name), [newestFiller])
    assert.deepEqual(coreState(), originalCore)
    assert.deepEqual(javaIdentity(proc.pid), identity)
    emit('locked-lru-completed', { retryMs, usageBytes: trimmed.cache.usageBytes, disk: tileState([tile, oldFiller, newestFiller]), java: identity })
  } finally {
    await releaseFiller()
  }

  const afterLockedLru = await solve(win, 'recover-after-locked-lru')
  checkRoute(afterLockedLru)
  assert.deepEqual(checksum(tileFile), originalTile)
  assert.equal(afterLockedLru.distanceM, warm.distanceM)
  const lockedLruRequests = await requests()
  assert.equal(lockedLruRequests.length, 4)
  assert.equal(lockedLruRequests[3].status, 200)
  emit('recover-after-locked-lru', { ...afterLockedLru, tile: checksum(tileFile), http: lockedLruRequests.slice(3) })

  const releaseWindowsHandle = await holdWindowsReadHandle(tileFile)
  const queuedAt = performance.now()
  try {
    const queued = await win.evaluate((tile) => window.roadplan.deleteCachedTile(tile), tile)
    assert(queued.cache.entries.some((entry) => entry.name === tile))
    assert.deepEqual(checksum(tileFile), originalTile)
    emit('locked-file-delete-deferred', { sharing: 'FileShare.Read', tile: tileState([tile]), bytesStillCounted: queued.cache.usageBytes })
    await delay(11_000)
    assert(fs.existsSync(tileFile))
  } finally {
    await releaseWindowsHandle()
  }
  const heldMs = Math.round(performance.now() - queuedAt)
  await setLimit(limit)
  const retryMs = await observeAutomaticUnlink()
  assert(!(await status()).cache.entries.some((entry) => entry.name === tile))
  assert.deepEqual(javaIdentity(proc.pid), identity)
  emit('long-lock-next-lru', { heldMs, retryMs, tile: tileState([tile]), java: identity })

  const afterLockedDelete = await solve(win, 'recover-after-locked-delete')
  checkRoute(afterLockedDelete)
  assert.deepEqual(checksum(tileFile), originalTile)
  assert.equal(afterLockedDelete.distanceM, warm.distanceM)
  const lockedDeleteRequests = await requests()
  assert.equal(lockedDeleteRequests.length, 5)
  assert.equal(lockedDeleteRequests[4].status, 200)
  emit('recover-after-locked-delete', { ...afterLockedDelete, tile: checksum(tileFile), http: lockedDeleteRequests.slice(4) })

  const cleared = await win.evaluate(() => window.roadplan.clearCachedTiles())
  assert.deepEqual(cleared.segments, { bundled: pairedCore, cached: [] })
  assert.equal(cleared.cache.usageBytes, 0)
  const clearedFiles = tileState([tile, ...fillers.map(([name]) => name)])
  assert.deepEqual(Object.values(clearedFiles), [false, false, false])
  const afterClearCore = coreState()
  assert.deepEqual(afterClearCore, originalCore)
  assert.deepEqual(javaIdentity(proc.pid), identity)
  emit('clear-and-core-integrity', { usageBytes: cleared.cache.usageBytes, disk: clearedFiles, core: afterClearCore, java: identity })

  checkRoute(await solve(win, 'restart-tile'))
  const releaseForRestart = await holdWindowsReadHandle(tileFile)
  const beforeRestart = performance.now()
  try {
    const queued = await win.evaluate((tile) => window.roadplan.deleteCachedTile(tile), tile)
    assert(queued.cache.entries.some((entry) => entry.name === tile))
    await delay(11_000)
    await app.close()
    app = undefined
    assert(fs.existsSync(tileFile))
  } finally {
    await releaseForRestart()
  }
  const lockedMs = Math.round(performance.now() - beforeRestart)
  app = await electron.launch({ executablePath: exe, env, args: [`--user-data-dir=${profile}`] })
  const restarted = await app.firstWindow()
  await restarted.waitForFunction(async () => (await window.roadplan?.getLocalRoutingStatus())?.running, undefined, { timeout: 30_000 })
  const recovered = await restarted.evaluate(() => window.roadplan.getLocalRoutingStatus())
  assert(!fs.existsSync(tileFile) && !recovered.cache.entries.some((entry) => entry.name === tile))
  assert.deepEqual(coreState(), originalCore)
  emit('long-lock-restart', { heldMs: lockedMs, usageBytes: recovered.cache.usageBytes, disk: tileState([tile]), core: coreState() })
} catch (error) {
  emit('error', { message: String(error), stack: error.stack })
  throw error
} finally {
  if (app) await app.close()
  const resolvedProfile = fs.realpathSync(profile)
  assert.equal(path.dirname(resolvedProfile), temp)
  assert.match(path.basename(resolvedProfile), /^roadplan-cache-eviction-[\w-]+$/)
  fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
