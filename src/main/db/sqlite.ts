import { createRequire } from 'node:module'
import type { SqlJsStatic } from 'sql.js'

const require = createRequire(import.meta.url)
const initSqlJs: typeof import('sql.js').default = require('sql.js/dist/sql-wasm-inline.js')
let sqlite: Promise<SqlJsStatic> | undefined

// The CommonJS build embeds SQLite without resolving a separate WASM file.
export function getSqlJs(): Promise<SqlJsStatic> {
  return sqlite ??= initSqlJs()
}
