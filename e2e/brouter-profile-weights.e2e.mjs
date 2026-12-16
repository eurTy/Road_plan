import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = path.join(root, 'dist')
const baseline = path.resolve(process.argv[2] ?? path.join(dist, 'brouter-core'))
const updated = path.resolve(process.argv[3] ?? path.join(root, 'resources', 'profiles'))
const reportFile = process.argv[4]
const dictionary = path.join(baseline, 'profiles2', 'lookups.dat')
const versions = (await readFile(dictionary, 'utf8')).match(/^---lookupversion:(\d+)\r?\n---minorversion:(\d+)/)
assert(versions)
const java = path.join(baseline, 'jre', 'bin', 'java.exe')
const jar = path.join(baseline, 'brouter.jar')
const jdk = process.env.ROADPLAN_JDK_HOME || process.env.JAVA_HOME
const javac = jdk ? path.join(jdk, 'bin', 'javac.exe') : 'javac.exe'
const profiles = ['cycling-frontage-first', 'cycling-main-road']
const cases = [
  ['independent-cycleway', 'way', 'highway=cycleway'],
  ['bicycle-road', 'way', 'highway=residential', 'bicycle_road=yes'],
  ['primary', 'way', 'highway=primary'],
  ['primary-lane', 'way', 'highway=primary', 'cycleway=lane'],
  ['primary-track', 'way', 'highway=primary', 'cycleway=track'],
  ['primary-separate', 'way', 'highway=primary', 'cycleway=separate'],
  ['primary-no', 'way', 'highway=primary', 'cycleway=no'],
  ['primary-none', 'way', 'highway=primary', 'cycleway=none'],
  ['primary-shared-busway', 'way', 'highway=primary', 'cycleway:left=share_busway'],
  ['primary-shared-lane', 'way', 'highway=primary', 'cycleway:both=shared_lane'],
  ['primary-right-track', 'way', 'highway=primary', 'cycleway:right=opposite_track'],
  ['secondary', 'way', 'highway=secondary'],
  ['tertiary', 'way', 'highway=tertiary', 'surface=asphalt'],
  ['motor-trunk', 'way', 'highway=trunk', 'lanes=3'],
  ['divided', 'way', 'highway=trunk', 'oneway=yes'],
  ['ordinary', 'way', 'highway=trunk', 'lanes=2', 'maxspeed=70'],
  ['network', 'way', 'highway=trunk', 'oneway=yes', 'route_bicycle_rcn=yes'],
  ['fast-network', 'way', 'highway=trunk', 'maxspeed=80', 'route_bicycle_ncn=yes'],
  ['blocked-network', 'way', 'highway=trunk', 'oneway=yes', 'route_bicycle_lcn=yes', 'bicycle=no'],
  ['blocked-access', 'way', 'highway=trunk', 'oneway=yes', 'route_bicycle_lcn=yes', 'access=no'],
  ['divided-bridge', 'way', 'highway=trunk', 'oneway=yes', 'bridge=yes'],
  ['motor-trunk-lane', 'way', 'highway=trunk', 'lanes=3', 'cycleway=lane'],
  ['motor-trunk-track', 'way', 'highway=trunk', 'lanes=3', 'cycleway:right=track'],
  ['motor-trunk-bike-allowed', 'way', 'highway=trunk', 'lanes=3', 'bicycle=yes'],
  ['motor-trunk-separate', 'way', 'highway=trunk', 'lanes=3', 'cycleway:both=separate'],
  ['motor-trunk-prohibited-track', 'way', 'highway=trunk', 'lanes=3', 'cycleway:right=track', 'bicycle=no'],
  ['motor-trunk-motorroad-track', 'way', 'highway=trunk', 'lanes=3', 'cycleway:right=track', 'motorroad=yes'],
  ['trunk', 'way', 'highway=trunk'],
  ['track-paved', 'way', 'highway=track', 'surface=paving_stones'],
  ['track-concrete-plates', 'way', 'highway=track', 'surface=concrete:plates'],
  ['track-unstyled', 'way', 'highway=track'],
  ['track-earth', 'way', 'highway=track', 'surface=earth'],
  ['residential', 'way', 'highway=residential'],
  ['residential-dirt', 'way', 'highway=residential', 'surface=dirt'],
  ['unclassified', 'way', 'highway=unclassified'],
  ['unclassified-gravel', 'way', 'highway=unclassified', 'surface=gravel'],
  ['tertiary-fine-gravel', 'way', 'highway=tertiary', 'surface=fine_gravel'],
  ['designated-path', 'way', 'highway=path', 'bicycle=designated'],
  ['designated-muddy-path', 'way', 'highway=path', 'bicycle=designated', 'surface=mud'],
  ['sidepath-required', 'way', 'highway=primary', 'cycleway=lane', 'bicycle=use_sidepath'],
  ['bridge-separate', 'way', 'highway=primary', 'lanes=3', 'bridge=yes', 'cycleway:both=separate'],
  ['bridge-prohibited', 'way', 'highway=primary', 'bridge=yes', 'bicycle=no', 'cycleway=lane'],
  ['tunnel-separate', 'way', 'highway=primary', 'tunnel=yes', 'lanes=2', 'cycleway:both=separate'],
  ['tunnel-cycling-lane', 'way', 'highway=primary', 'tunnel=yes', 'lanes=2', 'cycleway=lane'],
  ['tunnel-prohibited', 'way', 'highway=tertiary', 'tunnel=yes', 'bicycle=no'],
  ['tunnel-reverse', 'reverse', 'highway=tertiary', 'tunnel=yes', 'oneway=yes'],
  ['traffic-signals', 'node', 'highway=traffic_signals'],
  ['blocked-node', 'node', 'highway=traffic_signals', 'bicycle=no']
]
const crossings = [
  ['bridge', 'way', 'highway=primary', 'bridge=yes', 'bicycle=yes'],
  ['ferry', 'way', 'route=ferry', 'bicycle=yes'],
  ['unknown-ferry', 'way', 'route=ferry'],
  ['blocked-ferry', 'way', 'route=ferry', 'bicycle=no'],
  ['footway', 'way', 'highway=footway'],
  ['pedestrian', 'way', 'highway=pedestrian'],
  ['cycle-footway', 'way', 'highway=footway', 'bicycle=designated'],
  ['cycle-pedestrian', 'way', 'highway=pedestrian', 'bicycle=yes'],
  ['tunnel', 'way', 'highway=primary', 'tunnel=yes', 'bicycle=yes'],
  ['exposed', 'way', 'highway=primary', 'tunnel=yes', 'lanes=3'],
  ['blocked-tunnel', 'way', 'highway=primary', 'tunnel=yes', 'bicycle=no'],
  ['blocked-access', 'way', 'highway=primary', 'tunnel=yes', 'access=no'],
  ['motorway', 'way', 'highway=motorway', 'tunnel=yes', 'bicycle=yes'],
  ['motorroad', 'way', 'highway=primary', 'motorroad=yes', 'tunnel=yes', 'bicycle=yes']
]

function run(executable, args, input) {
  const result = spawnSync(executable, args, { input, encoding: 'utf8', windowsHide: true })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.equal(result.stderr.trim(), '')
  return result.stdout.trim()
}

await mkdir(dist, { recursive: true })
const temp = await mkdtemp(path.join(dist, '.brf-probe-'))
try {
  run(javac, ['--release', '17', '-classpath', jar, '-d', temp, path.join(root, 'e2e', 'fixtures', 'BrfExpressionProbe.java')])
  const measure = (profileDir, name, fixtures = cases, parameters = []) => {
    const input = fixtures.map(parts => parts.join('\t')).join('\n')
    const output = run(java, ['-classpath', [temp, jar].join(path.delimiter), 'BrfExpressionProbe', dictionary,
      path.join(profileDir, `${name}.brf`), ...parameters], input)
    return Object.fromEntries(output.split(/\r?\n/).map((line) => {
      const [name, ...numbers] = line.split('\t')
      const [cost, facility, unpaved, motorTunnel, elevationBufferReduce, motorTrunk, initial] = numbers.map(Number)
      assert(Number.isFinite(cost), line)
      return [name, { cost, facility, unpaved, motorTunnel, elevationBufferReduce, motorTrunk, initial }]
    }))
  }
  const report = { dictionary: `${versions[1]}.${versions[2]}`, fixtureCount: cases.length, profiles: {} }
  const close = (actual, expected) => assert(Math.abs(actual - expected) < 0.0001, `${actual} vs ${expected}`)
  for (const name of profiles) {
    const before = measure(path.join(baseline, 'profiles2'), name)
    const after = measure(updated, name)
    assert.equal(Object.keys(after).length, cases.length)
    const frontage = name === 'cycling-frontage-first'
    const cost = (id) => after[id].cost
    for (const id of ['primary-no', 'primary-none', 'primary-separate', 'bridge-separate', 'tunnel-separate']) {
      assert.equal(after[id].facility, 0, id)
    }
    for (const id of ['primary-lane', 'primary-track', 'primary-shared-busway', 'primary-shared-lane', 'primary-right-track']) {
      assert.equal(after[id].facility, 1, id)
    }
    close(cost('primary-lane'), cost('primary') - 0.05)
    close(cost('primary-track'), cost('primary') - 0.10)
    close(cost('primary-separate'), cost('primary'))
    close(cost('independent-cycleway'), frontage ? 1 : 1.08)
    close(cost('bicycle-road'), cost('independent-cycleway'))
    close(cost('motor-trunk'), 1.85)
    for (const id of ['ordinary', 'divided']) {
      assert.equal(after[id].motorTrunk, 0)
      close(cost(id), frontage ? 1.42 : 1.30)
    }
    close(cost('network'), frontage ? 1.40 : 1.28)
    close(cost('fast-network'), 1.85)
    close(cost('blocked-network'), 10000)
    close(cost('blocked-access'), 10000)
    close(cost('divided-bridge'), 2.55)
    assert.equal(after['motor-trunk'].motorTrunk, 1)
    assert.equal(after['motor-trunk-separate'].motorTrunk, 1)
    close(cost('motor-trunk-separate'), 1.85)
    for (const id of ['motor-trunk-lane', 'motor-trunk-track', 'motor-trunk-bike-allowed']) {
      assert.equal(after[id].motorTrunk, 0, id)
      assert(cost(id) < cost('motor-trunk'), id)
    }
    close(cost('motor-trunk-lane'), frontage ? 1.47 : 1.21)
    close(cost('motor-trunk-track'), frontage ? 1.42 : 1.16)
    close(cost('motor-trunk-bike-allowed'), frontage ? 1.52 : 1.26)
    assert(cost('motor-trunk') > cost('trunk'))
    close(cost('primary'), frontage ? 1.26 : 1.16)
    close(cost('secondary'), frontage ? 1.05 : 1.24)
    close(cost('trunk'), frontage ? 1.34 : 1.26)
    assert(cost('trunk') > cost('primary'))
    for (const id of ['track-paved', 'track-concrete-plates']) {
      assert.equal(after[id].unpaved, 0)
      close(cost(id), frontage ? 1.4 : 1.6)
    }
    assert.equal(after['track-earth'].unpaved, 1)
    assert.equal(after['track-unstyled'].unpaved, 1)
    const roughPenalty = frontage ? 0.60 : 1.00
    const mildPenalty = frontage ? 0.15 : 0.30
    close(cost('residential-dirt'), cost('residential') + roughPenalty)
    close(cost('unclassified-gravel'), cost('unclassified') + roughPenalty)
    close(cost('designated-muddy-path'), cost('designated-path') + roughPenalty)
    close(cost('tertiary-fine-gravel'), cost('tertiary') + mildPenalty)
    assert.equal(after['tertiary-fine-gravel'].unpaved, 1)
    assert.equal(after['tunnel-separate'].motorTunnel, 1)
    assert.equal(after['tunnel-cycling-lane'].motorTunnel, 0)
    close(cost('tunnel-separate'), cost('primary') + 5.5)
    assert(cost('bridge-separate') >= cost('primary') + 0.69)
    for (const id of ['bridge-prohibited', 'tunnel-prohibited', 'tunnel-reverse', 'sidepath-required',
      'motor-trunk-prohibited-track', 'motor-trunk-motorroad-track']) {
      assert.equal(cost(id), 10_000, id)
    }
    assert.equal(cost('traffic-signals'), frontage ? 15 : 55)
    assert.equal(cost('blocked-node'), 1_000_000)
    close(after.primary.elevationBufferReduce, 0.333)
    report.profiles[name] = { before, after }
  }
  report.crossings = {}
  for (const name of [...profiles, 'cycling-distance']) {
    const probe = (river, mountain) => {
      const rows = measure(updated, name, crossings, [`roadplan_ferry_pref=${river}`, `roadplan_tunnel_pref=${mountain}`])
      for (const id of ['blocked-ferry', 'blocked-tunnel', 'blocked-access', 'motorway', 'motorroad', 'footway', 'pedestrian']) {
        assert.equal(rows[id].cost, 10000, name + ' ' + id)
      }
      for (const id of ['cycle-footway', 'cycle-pedestrian']) assert(rows[id].cost < 10000, name + ' ' + id)
      return rows
    }
    const defaults = probe(0, 0), prefer = probe(20, 100), pass = probe(10, 200)
    const km = row => row.cost * 1000 + row.initial
    for (const id of ['ferry', 'unknown-ferry']) {
      assert(km(defaults[id]) > km(defaults.bridge))
      assert(km(prefer[id]) < km(prefer.bridge))
    }
    close(prefer.exposed.cost, defaults.exposed.cost)
    close(prefer.tunnel.cost, Math.max(1, defaults.tunnel.cost - 0.15))
    close(pass.tunnel.cost, defaults.tunnel.cost + 3.5)
    report.crossings[name] = { defaults, prefer, pass }
  }
  console.log(`Verified ${crossings.length} crossing fixtures × 3 parameter combinations × 3 profiles`)
  if (reportFile) await writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`Verified ${cases.length} fixtures in each BRouter profile (lookup ${report.dictionary})`)
} finally {
  assert.equal(path.dirname(temp), dist)
  assert.match(path.basename(temp), /^\.brf-probe-[\w-]+$/)
  await rm(temp, { recursive: true, force: true })
}
