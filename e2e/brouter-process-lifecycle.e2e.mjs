import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const [executable, reportFile] = process.argv.slice(2)
assert.equal(process.platform, 'win32', 'This regression test checks Windows process and port lifetime')
assert(executable, 'Pass the staged RoadPlan Studio executable')
const exePath = fs.realpathSync(executable)
const javaPath = fs.realpathSync(path.join(path.dirname(exePath), 'resources', 'routing-core', 'jre', 'bin', 'java.exe'))
const tempRoot = fs.realpathSync(os.tmpdir())
const profile = fs.mkdtempSync(path.join(tempRoot, 'roadplan-lifecycle-'))
const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const checks = []
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(ELECTRON_RUN_AS_NODE|ELECTRON_RENDERER_URL|ROADPLAN_HIDDEN_FIXTURE)$/i.test(name)))

function shell(command) {
  return execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
    { encoding: 'utf8', windowsHide: true }).trim()
}

function javaChild(parentPid, expectedPid) {
  assert(Number.isSafeInteger(parentPid) && parentPid > 0)
  assert(expectedPid === undefined || (Number.isSafeInteger(expectedPid) && expectedPid > 0))
  const filter = `ParentProcessId = ${parentPid} AND Name = 'java.exe'` +
    (expectedPid === undefined ? '' : ` AND ProcessId = ${expectedPid}`)
  const json = shell(
    `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`
  )
  if (!json) return undefined
  const result = JSON.parse(json)
  assert(!Array.isArray(result), 'Expected one Java child in the isolated Electron app')
  assert.equal(fs.realpathSync(result.ExecutablePath), javaPath)
  assert(result.CommandLine.includes(path.join(profile, 'brouter', 'segments4')))
  const port = Number(result.CommandLine.match(/\s(\d+)\s\d+\s127\.0\.0\.1\s*$/)?.[1])
  assert(port > 0 && port < 65536)
  return { pid: result.ProcessId, port }
}

function running(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

async function canBind(port) {
  const server = createServer()
  try {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    return true
  } catch (error) {
    if (error.code === 'EADDRINUSE') return false
    throw error
  } finally {
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

async function waitForServer(parentPid) {
  let java
  const deadline = performance.now() + 15_000
  while (performance.now() < deadline && running(parentPid)) {
    java ??= javaChild(parentPid)
    if (java) {
      try {
        const response = await fetch(`http://127.0.0.1:${java.port}/brouter?lonlats=0,0|0.002,0&profile=cycling-main-road&format=geojson`,
          { signal: AbortSignal.timeout(500) })
        if ((await response.text()).includes('datafile E0_N0.rd5 not found')) return java
      } catch {
        // Wait for the local listener and routing profile to be ready.
      }
    }
    await delay(60)
  }
  throw new Error('The isolated desktop BRouter did not become ready')
}

async function quitNormally(inspectorUrl) {
  const socket = new WebSocket(inspectorUrl)
  const signal = AbortSignal.timeout(3_000)
  try {
    await once(socket, 'open', { signal })
    const reply = once(socket, 'message', { signal })
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
      expression: "(() => { const load = process.getBuiltinModule('node:module').createRequire(process.execPath); " +
        "const { app } = load('electron'); setTimeout(() => app.quit(), 100); return true })()",
      returnByValue: true
    } }))
    const [event] = await reply
    const message = JSON.parse(event.data)
    assert.equal(message.result?.result?.value, true, JSON.stringify(message))
  } finally {
    socket.close()
  }
}

async function verify(name, abrupt = false) {
  const app = spawn(exePath, [`--user-data-dir=${profile}`, '--proxy-server=http://127.0.0.1:1', '--inspect=127.0.0.1:0'], {
    env: { ...env, ROADPLAN_ALLOW_MULTI_INSTANCE: '1', AMAP_WEB_SERVICE_KEY: '' },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe']
  })
  const lines = createInterface({ input: app.stderr })
  let inspectorUrl
  lines.on('line', (line) => {
    inspectorUrl ??= line.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[\w-]+)/)?.[1]
  })
  await once(app, 'spawn')
  const pid = app.pid
  let java
  try {
    java = await waitForServer(pid)
    assert.equal(await canBind(java.port), false, 'Expected Java to own the loopback port before exit')
    const start = performance.now()
    if (abrupt) {
      // Terminate exactly the isolated Electron PID. Leave its Java child untouched until verification is complete.
      process.kill(pid, 'SIGKILL')
    } else {
      assert(inspectorUrl, 'The isolated Electron inspector is unavailable')
      await quitNormally(inspectorUrl)
    }
    const deadline = start + 6_000
    while (running(pid) || running(java.pid) || !await canBind(java.port)) {
      assert(performance.now() < deadline, `${name}: Java ${java.pid} still owns port ${java.port}`)
      await delay(20)
    }
    checks.push({ name, parentPid: pid, javaPid: java.pid, releasedPort: java.port,
      releaseMs: Math.round(performance.now() - start) })
  } finally {
    lines.close()
    // If a regression leaves an orphan, clean up only the Java process observed in this test.
    java ??= javaChild(pid)
    if (running(pid)) app.kill('SIGKILL')
    if (java && running(java.pid) && javaChild(pid, java.pid)?.port === java.port) {
      process.kill(java.pid, 'SIGKILL')
    }
  }
}

try {
  await verify('normal-exit')
  await verify('restart-and-forced-main-process-exit', true)
  await verify('restart-after-forced-exit')
  const report = JSON.stringify({ checks }, null, 2) + '\n'
  console.log(report)
  if (reportFile) fs.writeFileSync(reportFile, report)
} finally {
  assert.equal(path.dirname(fs.realpathSync(profile)), tempRoot)
  assert.match(path.basename(profile), /^roadplan-lifecycle-[\w-]+$/)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
