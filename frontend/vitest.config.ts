import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'build-*.test.mjs'],
    globals: true,
    setupFiles: ['./src/setup-tests.ts'],
  },
})
