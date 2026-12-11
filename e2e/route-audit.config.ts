import { defineConfig } from 'vitest/config'
import baseline from '../vitest.config'

export default defineConfig({
  ...baseline,
  test: {
    ...baseline.test,
    include: ['e2e/route-audit.test.ts'],
    testTimeout: 15000
  }
})
