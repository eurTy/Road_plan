import { afterEach, expect, it, vi } from 'vitest'
import { resolveAmapKey } from '../main/routing/amap-key'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('prefers a personal key, then environment, then local build credentials', () => {
  vi.stubGlobal('__MERIDIAN_DEFAULT_AMAP_KEY__', 'bundled-fixture')
  vi.stubEnv('AMAP_WEB_SERVICE_KEY', undefined)
  expect(resolveAmapKey(' ')).toBe('bundled-fixture')
  vi.stubEnv('AMAP_WEB_SERVICE_KEY', 'from-environment')
  expect(resolveAmapKey()).toBe('from-environment')
  expect(resolveAmapKey(' personal ')).toBe('personal')
  vi.stubEnv('AMAP_WEB_SERVICE_KEY', '')
  expect(resolveAmapKey()).toBeUndefined()
})

it('does not enable provider queries in strict offline mode', () => {
  vi.stubGlobal('__MERIDIAN_DEFAULT_AMAP_KEY__', 'bundled-fixture')
  vi.stubGlobal('process', { ...process, argv: [...process.argv, '--offline-routing'] })
  expect(resolveAmapKey('personal')).toBeUndefined()
  expect(resolveAmapKey()).toBeUndefined()
})
