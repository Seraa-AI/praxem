import { defineConfig } from 'vitest/config'

// Its own config so vitest does not load vite.config.ts, whose TanStack Start
// plugins build an app server rather than a test environment.
export default defineConfig({
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
})
