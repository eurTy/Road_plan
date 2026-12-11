import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { patchStructureSource, upstreamSources } from './brouter-structure-patch.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = path.join(root, 'dist')
const cache = path.join(dist, '.brouter-assets')
const output = path.join(dist, 'brouter-core')
const version = '1.7.10'
const release = `brouter-${version}`
const releaseUrl = `https://github.com/abrensch/brouter/releases/download/v${version}/${release}.zip`
const licenseUrl = `https://raw.githubusercontent.com/abrensch/brouter/v${version}/LICENSE`
const segmentsUrl = 'https://brouter.de/brouter/segments4/'
const coreTiles = ['E115_N20.rd5', 'E115_N25.rd5']
const releaseHash = '023fec3ba997758e8cd7ab9e1bae52e962af3f00b57683e3de86b84ffad01532'
const licenseHash = '73408906d3e5226b76a3649051221c7faadb076fac25013feb600821b923f05e'

async function describeFile(file) {
  const { size } = await stat(file)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return { bytes: size, sha256: hash.digest('hex') }
}

async function ensureAsset(name, url, validate) {
  const destination = path.join(cache, name)
  try {
    await validate(destination)
    return destination
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const partial = path.join(cache, `${name}.${randomUUID()}.part`)
  try {
    console.log(`Downloading ${name} from ${url}`)
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) })
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} downloading ${url}`)
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { flags: 'wx' }))
    await validate(partial)
    await rename(partial, destination)
    return destination
  } finally {
    await rm(partial, { force: true })
  }
}

function verifyHash(expected) {
  return async (file) => {
    if ((await describeFile(file)).sha256 !== expected) throw new Error(`Unexpected SHA-256 for ${file}`)
  }
}

async function validateTile(file, lookupVersion, lookupMinorVersion) {
  const tile = await open(file, 'r')
  try {
    const { size } = await tile.stat()
    const index = Buffer.alloc(25 * 8)
    if ((await tile.read(index, 0, index.length, 0)).bytesRead !== index.length) {
      throw new Error(`Incomplete RD5 index in ${file}`)
    }
    let previous = index.length
    for (let entry = 0; entry < index.length; entry += 8) {
      const offset = index.readUIntBE(entry + 2, 6)
      const version = entry === 8 ? lookupMinorVersion : lookupVersion
      if (index.readUInt16BE(entry) !== version || offset < previous || offset > size) {
        throw new Error(`Incompatible RD5 index in ${file}`)
      }
      previous = offset
    }
    if (size !== previous && size - previous < 112) throw new Error(`Incomplete RD5 trailer in ${file}`)
  } finally {
    await tile.close()
  }
}

function run(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${file} exited with ${result.status}\n${result.stderr}\n${result.stdout}`)
  return (result.stdout || result.stderr).trim()
}

async function buildRuntime(destination) {
  const jdk = process.env.ROADPLAN_JDK_HOME || process.env.JAVA_HOME
  const jdkTool = (tool) => jdk ? path.join(jdk, 'bin', `${tool}.exe`) : `${tool}.exe`
  const launcher = path.join(destination, 'launcher')
  await Promise.all([mkdir(cache, { recursive: true }), mkdir(path.join(destination, 'profiles2')),
    mkdir(path.join(destination, 'segments4')), mkdir(path.join(destination, 'licenses')), mkdir(launcher)])
  const [archivePath, licensePath] = await Promise.all([
    ensureAsset(`${release}.zip`, releaseUrl, verifyHash(releaseHash)),
    ensureAsset(`${release}-LICENSE`, licenseUrl, verifyHash(licenseHash))
  ])
  const archive = await JSZip.loadAsync(await readFile(archivePath))
  const jar = path.join(destination, 'brouter.jar')
  await writeFile(jar, await archive.file(`${release}/${release}-ro.jar`).async('nodebuffer'))
  const sources = path.join(destination, 'upstream-sources')
  await mkdir(sources)
  const patchedSources = await Promise.all(Object.entries(upstreamSources).map(async ([sourcePath, sha256]) => {
    const name = path.basename(sourcePath)
    const url = `https://raw.githubusercontent.com/abrensch/brouter/v${version}/${sourcePath}`
    const original = await ensureAsset(`${release}-${name}`, url, verifyHash(sha256))
    const target = path.join(sources, name)
    await writeFile(target, patchStructureSource(name, await readFile(original, 'utf8')))
    return target
  }))
  run(jdkTool('javac'), ['--release', '17', '-g:none', '-classpath', jar, '-d', launcher,
    path.join(root, 'scripts', 'ParentBoundRouteServer.java'), path.join(root, 'scripts', 'BRouterStructureGrades.java'), ...patchedSources])
  await Promise.all(patchedSources.map((file) => rm(file)))
  await rmdir(sources)
  const profiles = path.join(destination, 'profiles2')
  const lookups = await archive.file(`${release}/profiles2/lookups.dat`).async('nodebuffer')
  const lookupText = lookups.toString('utf8')
  const lookupVersion = Number(/^---lookupversion:\s*(\d+)/m.exec(lookupText)?.[1])
  const lookupMinorVersion = Number(/^---minorversion:\s*(\d+)/m.exec(lookupText)?.[1])
  if (!Number.isInteger(lookupVersion) || !Number.isInteger(lookupMinorVersion)) {
    throw new Error(`Missing lookup version in BRouter ${version}`)
  }
  await writeFile(path.join(profiles, 'lookups.dat'), lookups)
  const projectProfiles = path.join(root, 'resources', 'profiles')
  for (const name of await readdir(projectProfiles)) {
    if (name.endsWith('.brf')) await copyFile(path.join(projectProfiles, name), path.join(profiles, name))
  }
  await copyFile(licensePath, path.join(destination, 'licenses', 'BRouter-LICENSE.txt'))

  const tiles = await Promise.all(coreTiles.map(async (name) => {
    const url = new URL(name, segmentsUrl).href
    const source = await ensureAsset(name, url, (file) => validateTile(file, lookupVersion, lookupMinorVersion))
    const target = path.join(destination, 'segments4', name)
    await copyFile(source, target)
    return { name, source: url, ...(await describeFile(target)) }
  }))

  const jre = path.join(destination, 'jre')
  const modules = run(jdkTool('jdeps'), ['--multi-release', '17', '--print-module-deps', jar, launcher])
  if (modules !== 'java.base') throw new Error(`Unexpected BRouter runtime modules: ${modules}`)
  run(jdkTool('jlink'), ['--add-modules', modules, '--strip-debug', '--no-header-files', '--no-man-pages',
    '--compress=2', '--output', jre])
  const java = path.join(jre, 'bin', 'java.exe')
  const javaInfo = run(java, ['-XshowSettings:properties', '-version'])
  if (!/^\s+os\.arch = (?:x86_64|amd64)\s*$/m.test(javaInfo)) {
    throw new Error('Build the Windows x64 routing JRE with an x64 JDK')
  }
  const jdkHome = /^\s+java\.home = (.+)$/m.exec(run(jdkTool('java'), ['-XshowSettings:properties', '-version']))?.[1]?.trim()
  const jdkRelease = jdkHome ? await readFile(path.join(jdkHome, 'release'), 'utf8') : ''
  const sourceReference = /^SOURCE="([^"]+)"/m.exec(jdkRelease)?.[1]
  const javaVersion = run(java, ['-version'])
  const microsoftBuild = /^IMPLEMENTOR="Microsoft"/m.test(jdkRelease)
  await writeFile(path.join(destination, 'THIRD-PARTY-NOTICES.txt'), [
    `BRouter ${version}. Copyright (c) 2019 BRouter contributors. MIT License.`,
    'See licenses/BRouter-LICENSE.txt.',
    `Source: https://github.com/abrensch/brouter/tree/v${version}`,
    '',
    'RD5 routing segments from the BRouter project, based on OpenStreetMap.',
    '© OpenStreetMap contributors. Open Data Commons Open Database License (ODbL).',
    'https://www.openstreetmap.org/copyright',
    segmentsUrl,
    '',
    'OpenJDK runtime image. License notices are included under jre/legal.',
    javaVersion,
    ...(sourceReference ? [`Source revision: ${sourceReference}`] : []),
    ...(microsoftBuild ? ['Microsoft Build of OpenJDK builds and corresponding source: https://learn.microsoft.com/java/openjdk/download'] : []),
    ...(sourceReference === '.:git:99bd36684118' ? [
      'Corresponding source for Microsoft 17.0.21.1+2: https://github.com/microsoft/openjdk-jdk17u/tree/release/jdk-17.0.21.1_2'
    ] : []),
    'OpenJDK 17 updates source: https://github.com/openjdk/jdk17u',
    ''
  ].join('\n'), 'utf8')
  await writeFile(path.join(destination, 'asset-manifest.json'), `${JSON.stringify({
    brouter: { version, source: releaseUrl, archiveSha256: releaseHash, artifact: `${release}-ro.jar`, ...(await describeFile(jar)) },
    launcher: await describeFile(path.join(launcher, 'roadplan', 'routing', 'ParentBoundRouteServer.class')),
    structureGrades: await describeFile(path.join(launcher, 'btools', 'router', 'BRouterStructureGrades.class')),
    java: { version: javaVersion, modules: [modules], sourceRevision: sourceReference },
    lookupVersion: { major: lookupVersion, minor: lookupMinorVersion },
    tiles
  }, null, 2)}\n`, 'utf8')
}

async function removeStaging(directory) {
  if (path.dirname(directory) !== dist || !path.basename(directory).startsWith('.brouter-')) {
    throw new Error(`Unexpected BRouter staging path: ${directory}`)
  }
  await rm(directory, { recursive: true, force: true })
}

async function moveRuntime(from, to) {
  // Windows can briefly keep freshly generated Java runtime files open.
  for (const delay of [100, 250, 500, 1000, 2000]) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EBUSY') throw error
      await sleep(delay)
    }
  }
  await rename(from, to)
}

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('The current Windows desktop build requires an x64 Windows build host')
}
await mkdir(dist, { recursive: true })
const staging = await mkdtemp(path.join(dist, '.brouter-build-'))
const backup = path.join(dist, `.brouter-backup-${randomUUID()}`)
try {
  await buildRuntime(staging)
  try {
    await moveRuntime(output, backup)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  try {
    await moveRuntime(staging, output)
  } catch (error) {
    try {
      await moveRuntime(backup, output)
    } catch (restoreError) {
      if (restoreError.code !== 'ENOENT') throw new AggregateError([error, restoreError], `See ${backup}`)
    }
    throw error
  }
  await removeStaging(backup)
  console.log(`Packaged BRouter ${version}: ${output}`)
} finally {
  await removeStaging(staging)
}
