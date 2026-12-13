// Run after build:brouter. The official map compiler and the loopback route server use a synthetic RD5 only.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = path.join(root, 'dist')
const runtime = path.join(dist, 'brouter-core')
const fixture = await mkdtemp(path.join(dist, '.preference-probe-'))
const java = path.join(runtime, 'jre/bin/java.exe')
const jdk = process.env.ROADPLAN_JDK_HOME || process.env.JAVA_HOME
const jdkTool = name => jdk ? path.join(jdk, 'bin', name) : name
const profiles = ['cycling-main-road', 'cycling-frontage-first', 'cycling-distance']
const release = 'brouter-1.7.10'
const cp = [path.join(runtime, 'launcher'), path.join(runtime, 'brouter.jar')].join(path.delimiter)
const compileCp = [fixture, cp, path.join(fixture, '*')].join(path.delimiter)

function run(binary, ...args) {
  const result = spawnSync(binary, args, { cwd: fixture, encoding: 'utf8', windowsHide: true })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return result.stdout.trim()
}

async function buildFixture() {
  const zip = await JSZip.loadAsync(await readFile(path.join(dist, '.brouter-assets', release + '.zip')))
  const profileDir = path.join(fixture, 'profiles2')
  await mkdir(profileDir)
  for (const file of [release + '-all.jar', 'lib/osmosis-osm-binary-0.48.3.jar', 'lib/protobuf-java-3.12.2.jar',
    'profiles2/lookups.dat', 'profiles2/trekking.brf']) {
    const dest = file.startsWith('lib/') ? path.basename(file) : file
    await writeFile(path.join(fixture, dest), await zip.file(release + '/' + file).async('nodebuffer'))
  }
  for (const profile of profiles) {
    await copyFile(path.join(root, 'resources/profiles', profile + '.brf'), path.join(profileDir, profile + '.brf'))
  }
  run(jdkTool('javac.exe'), '--release', '17', '-cp', compileCp, '-d', fixture, path.join(root, 'e2e/BRouterProfileCorridors.java'))
  const verify = (jvm, mode) => run(jvm, '-cp', compileCp, 'BRouterProfileCorridors', mode, fixture, profileDir)
  verify(jdkTool('java.exe'), 'structures')
  const structures = verify(java, 'verify-structures')
  assert.equal(structures.split(/\r?\n/).filter(line => line.includes('length=')).length, 17)
  console.log(structures)
  const checksums = verify(java, 'verify-parameters')
  assert.equal(checksums, 'PASS 27 native profile checksums')
  console.log(checksums)
  return profileDir
}

async function verifyRoutes(port, server) {
  const samples = Object.fromEntries((await readFile(path.join(fixture, 'crossings.tsv'), 'utf8')).trim()
    .split(/\r?\n/).map(row => row.split('\t')))
  const results = []
  for (const [profile, strategy] of [[profiles[0]], [profiles[1]], [profiles[2], 0], [profiles[2], 2]]) {
    for (const [name, ferry, tunnel, expected] of [
      ['water', 0, 0, 'bridge'], ['water', 20, 0, 'ferry'], ['water', 0, 200, 'bridge'],
      ['mountain', 10, 100, 'tunnel'], ['mountain', 10, 200, 'pass'], ['mountain', 20, 100, 'tunnel'],
      ['blocked-water', 20, 100, 'bridge'], ['blocked-mountain', 20, 100, 'pass']
    ]) {
      const url = 'http://127.0.0.1:' + port + '/brouter?lonlats=' + samples[name] +
        '&profile=' + profile + (strategy == null ? '' : '&profile:roadplan_strategy=' + strategy) +
        '&profile:roadplan_ferry_pref=' + ferry + '&profile:roadplan_tunnel_pref=' + tunnel +
        '&profile:processUnusedTags=1&alternativeidx=0&format=geojson'
      let response
      for (let i = 0; i < 60 && !response; i++) {
        try {
          response = await fetch(url, { signal: AbortSignal.timeout(5000) })
        } catch (e) {
          if (server.exitCode !== null || e.cause?.code !== 'ECONNREFUSED' || results.length || i === 59) throw e
          await sleep(100)
        }
      }
      const body = await response.text()
      assert.equal(response.status, 200, body)
      const { properties, geometry } = JSON.parse(body).features[0]
      const tags = properties.messages.map(row => row[9]).join(' ')
      const branch = tags.includes('route=ferry') ? 'ferry' : tags.includes('bridge=yes') ? 'bridge' :
        tags.includes('tunnel=yes') ? 'tunnel' : 'pass'
      const distanceM = Number(properties['track-length'])
      assert.equal(branch, expected, [name, profile, strategy, ferry, tunnel, tags].join(' '))
      assert(distanceM > 2100 && distanceM < 2250 && geometry.coordinates.length >= 5)
      assert.equal(distanceM > 2170, branch === 'pass' || branch === 'bridge')
      assert(!tags.includes('bicycle=no'))
      results.push({ name, profile, strategy, ferry, tunnel, branch, distanceM, ascentM: Number(properties['filtered ascend']) })
    }
  }
  console.table(results)
  console.log('PASS', results.length, 'native HTTP crossing routes')
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(results, null, 2) + '\n')
}

try {
  const profileDir = await buildFixture()
  const probe = net.createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  probe.close()
  await once(probe, 'close')
  const server = spawn(java, ['-Xmx384m', '-cp', cp, 'roadplan.routing.ParentBoundRouteServer',
    path.join(fixture, 'segments'), profileDir, profileDir, String(port), '2', '127.0.0.1'],
  { cwd: fixture, windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'] })
  try {
    await verifyRoutes(port, server)
  } finally {
    const exit = server.exitCode === null ? once(server, 'exit') : undefined
    server.stdin.end()
    await exit
  }
} finally {
  assert.equal(path.dirname(fixture), dist)
  assert.match(path.basename(fixture), /^\.preference-probe-[\w-]+$/)
  await rm(fixture, { recursive: true, force: true, maxRetries: 3 })
}
