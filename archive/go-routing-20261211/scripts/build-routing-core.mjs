import { mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const output = path.join(root, 'dist', 'engine')
mkdirSync(output, { recursive: true })
const windows = process.platform === 'win32'
const compiler = process.env.ROADPLAN_GO_EXE || 'go'
const binary = path.join(output, windows ? 'roadplan-router.exe' : 'roadplan-router')
const env = { ...process.env, CGO_ENABLED: '0', ...(windows && { GOOS: 'windows', GOARCH: 'amd64' }) }
const result = spawnSync(compiler, ['build', '-trimpath', '-ldflags=-s -w', '-o', binary, '.'], {
  cwd: path.join(root, 'engine'), env, stdio: 'inherit', windowsHide: true
})
if (result.error?.code === 'ENOENT') console.error('Go 1.24 or newer is required to build the routing service.')
else if (result.error) console.error(result.error.message)
process.exitCode = result.status ?? 1
