declare module 'sql.js' {
  export interface SqlJsConfig {
    locateFile?: (file: string) => string
  }
  export interface Statement {
    bind(params?: unknown[]): boolean
    step(): boolean
    getAsObject(): Record<string, unknown>
    free(): boolean
  }
  export class Database {
    constructor(data?: Uint8Array | ArrayLike<number> | null)
    run(sql: string, params?: unknown[]): Database
    prepare(sql: string): Statement
    export(): Uint8Array
    close(): void
  }
  export interface SqlJsStatic {
    Database: typeof Database
  }
  export default function initSqlJs(config?: SqlJsConfig): Promise<SqlJsStatic>
}
