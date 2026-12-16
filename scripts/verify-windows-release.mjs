import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractFile, listPackage, statFile } from '@electron/asar'
import JSZip from 'jszip'

const root = fileURLToPath(new URL('../', import.meta.url))
process.chdir(root)
const directory = path.resolve(process.argv[2] || 'dist')
const unpacked = path.join(directory, 'win-unpacked')
const resources = path.join(unpacked, 'resources')
const core = path.join(resources, 'routing-core')
const asar = path.join(resources, 'app.asar')
const run = (command, args) => execFileSync(command, args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
const git = (...args) => run('git', args)
const read = file => fs.readFileSync(file, 'utf8')
const digest = (input, algorithm = 'sha256', format = 'hex') => createHash(algorithm).update(input).digest(format)
const hash = file => digest(fs.readFileSync(file))
const info = file => ({ bytes: fs.statSync(file).size, sha256: hash(file) })

function tree(folder) {
  const entries = []
  function visit(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name)
      if (item.isDirectory()) visit(file)
      else {
        assert(item.isFile(), file)
        entries.push([path.relative(folder, file).split(path.sep).join('/'), hash(file)])
      }
    }
  }
  visit(folder)
  return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

function signature(files) {
  const entries = Object.entries(files)
  return { matched: entries.length, treeSha256: digest(entries.map(([file, sha]) => sha + '  ' + file + '\n').join('')) }
}

const { name, productName, version, homepage } = JSON.parse(read('package.json'))
assert.equal(name, 'meridian-desktop')
assert.equal(productName, 'Meridian')
assert.match(version, /^\d+\.\d+\.\d+$/)
const repo = new URL(homepage)
assert.equal(repo.hostname, 'github.com')
const [, owner, repository] = repo.pathname.split('/')
const locked = JSON.parse(read('package-lock.json'))
const packaged = JSON.parse(extractFile(asar, 'package.json').toString())
assert.equal(packaged.productName, productName)
for (const spec of [locked, locked.packages[''], packaged]) {
  assert.equal(spec.version, version)
  assert.equal(spec.name, name)
}
const update = read(path.join(resources, 'app-update.yml')).split(/\r?\n/)
for (const field of ['provider: github', 'owner: ' + owner, 'repo: ' + repository]) assert(update.includes(field), field)
assert.equal(git('status', '--porcelain', '--untracked-files=no').length, 0, 'Commit tracked changes before verification')
const commit = git('rev-parse', 'HEAD').toString().trim()
const prefix = productName + '-' + version
const setup = productName + '-Setup-' + version + '.exe'
const portable = prefix + '-Portable.exe'
const source = prefix + '-Source.zip'
const verification = prefix + '-verification.json'
const target = path.resolve(process.argv[3] || 'dist/release-' + version)
assert(!fs.existsSync(target), 'Use a new, empty output path')
const report = { version, commit, homepage, platform: 'win32', arch: 'x64', executables: {} }
const repoFiles = git('ls-tree', '-r', '-z', '--name-only', commit).toString().split('\0').filter(Boolean).sort()
assert(!repoFiles.some(f => /(^|\/)\.env($|\.)|\.(gpkg|rd5|lnk|key|pem)$/i.test(f)), 'Do not package private or local data')
const zip = git('archive', '--format=zip', '--prefix=' + prefix + '/', commit)
const archive = await JSZip.loadAsync(zip, { checkCRC32: true })
assert.deepEqual(Object.values(archive.files).filter(f => !f.dir).map(f => f.name).sort(), repoFiles.map(f => prefix + '/' + f))
report.source = { files: repoFiles.length, bytes: zip.length, sha256: digest(zip), gitArchive: true, crc: true }

const out = tree('out')
const compiled = listPackage(asar).map(f => f.replaceAll('\\', '/').replace(/^\//, ''))
  .filter(f => f.startsWith('out/') && !statFile(asar, path.normalize(f)).files)
assert.deepEqual(compiled.sort(), Object.keys(out).map(f => 'out/' + f))
for (const [file, sha] of Object.entries(out)) {
  const bytes = extractFile(asar, path.join('out', file))
  assert.equal(digest(bytes), sha, file)
}
const main = extractFile(asar, path.join('out', 'main', 'index.js')).toString()
assert(/function resolveAmapKey\([^)]*\)\s*\{[^}]*const bundled\s*=\s*(?:""|'')\s*;/.test(main),
  'Cannot verify that the public build has an empty AMap fallback')
report.bundledAmapKey = false
report.compiled = signature(out)
report.asar = info(asar)
assert.equal(hash(path.join(resources, 'icon.ico')), hash('build/icon.ico'))
const coreFiles = tree(core)
assert.deepEqual(coreFiles, tree('dist/brouter-core'))
report.routingCore = signature(coreFiles)
const profiles = ['cycling-distance.brf', 'cycling-frontage-first.brf', 'cycling-main-road.brf']
const tiles = ['E115_N20.rd5', 'E115_N25.rd5']
assert.deepEqual(Object.keys(coreFiles).filter(f => f.endsWith('.brf')), profiles.map(f => 'profiles2/' + f))
assert.deepEqual(Object.keys(coreFiles).filter(f => f.endsWith('.rd5')), tiles.map(f => 'segments4/' + f))
const manifest = JSON.parse(read(path.join(core, 'asset-manifest.json')))
for (const f of profiles) {
  report[f] = info(path.join(core, 'profiles2', f))
  assert.equal(report[f].sha256, hash(path.join('resources/profiles', f)))
}
for (const f of tiles) {
  report[f] = info(path.join(core, 'segments4', f))
  assert.equal(report[f].sha256, manifest.tiles.find(t => t.name === f).sha256)
  assert.equal(report[f].sha256, hash(path.join('dist/.brouter-assets', f)))
}
const modules = run(path.join(core, 'jre/bin/java.exe'), ['--list-modules']).toString().trim().split(/\r?\n/)
assert.equal(modules.length, 1)
assert.match(modules[0], /^java\.base@17/)
report.java = { modules, brouter: manifest.brouter.version }

const yml = read(path.join(directory, 'latest.yml'))
const installer = fs.readFileSync(path.join(directory, setup))
assert(yml.includes('version: ' + version) && yml.includes('path: ' + setup) && yml.includes('size: ' + installer.length))
const hash512 = digest(installer, 'sha512', 'base64')
assert.deepEqual([...yml.matchAll(/sha512: (\S+)/g)].map(m => m[1]), [hash512, hash512])
report.latestYmlSha512 = true
const files = tree(unpacked)
assert(files['Meridian.exe'])
report.unpacked = signature(files)
const seven = process.env.SEVEN_ZIP || path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-verify-'))
try {
  for (const exe of [setup, portable]) {
    const input = path.join(directory, exe)
    const destination = path.join(temp, exe)
    const inner = path.join(destination, 'app-64.7z')
    const payload = path.join(destination, 'files')
    run(seven, ['e', '-bd', '-y', '-o' + destination, input, '$PLUGINSDIR\\app-64.7z'])
    run(seven, ['t', '-bd', inner])
    run(seven, ['x', '-bd', '-y', '-o' + payload, inner])
    const extracted = tree(payload)
    assert.deepEqual(extracted, files, exe + ' payload differs from win-unpacked')
    report.executables[exe] = { ...info(input), ...signature(extracted), internal7zTest: 'passed' }
    console.log(exe, Object.keys(extracted).length, 'matching files')
  }
} finally {
  assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()))
  assert.match(path.basename(temp), /^meridian-verify-[\w-]+$/)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}

assert.equal(git('rev-parse', 'HEAD').toString().trim(), commit)
assert.equal(git('status', '--porcelain', '--untracked-files=no').length, 0)
fs.mkdirSync(target)
const write = (file, data) => fs.writeFileSync(path.join(target, file), data, { flag: 'wx' })
write(source, zip)
write(verification, JSON.stringify(report, null, 2) + '\n')
for (const file of [setup, portable, setup + '.blockmap', 'latest.yml']) {
  fs.copyFileSync(path.join(directory, file), path.join(target, file), fs.constants.COPYFILE_EXCL)
}
const sums = [setup, portable, source, setup + '.blockmap', 'latest.yml', verification].map(file => {
  const sha = hash(path.join(target, file))
  const line = sha + '  ' + file + '\n'
  if (file === source || report.executables[file]) {
    assert.equal(sha, (file === source ? report.source : report.executables[file]).sha256)
    write(file + '.sha256', line)
  }
  return line
})
write('SHA256SUMS.txt', sums.join(''))
console.log(target, commit, sums.join(''))
