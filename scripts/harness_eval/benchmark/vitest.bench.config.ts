import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, '../../../src/shared'),
      '@runtime': resolve(__dirname, '../../../src/runtime'),
      '@main': resolve(__dirname, '../../../src/main'),
      '@renderer': resolve(__dirname, '../../../src/renderer')
    }
  },
  test: {
    include: ['scripts/harness_eval/benchmark/**/*.bench.test.ts'],
    environment: 'node'
  }
})
