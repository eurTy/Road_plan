declare const __MERIDIAN_DEFAULT_AMAP_KEY__: string

export function resolveAmapKey(personal?: string): string | undefined {
  if (process.argv.includes('--offline-routing')) return undefined
  const bundled = typeof __MERIDIAN_DEFAULT_AMAP_KEY__ === 'string' ? __MERIDIAN_DEFAULT_AMAP_KEY__ : ''
  // An explicitly empty environment variable disables the bundled fallback for isolated runs.
  return personal?.trim() || (process.env.AMAP_WEB_SERVICE_KEY ?? bundled).trim() || undefined
}
