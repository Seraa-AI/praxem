import { defineConfig } from 'vitest/config'

// Its own config so vitest does not load vite.config.ts, whose TanStack Start
// plugins build the site rather than a test environment.
export default defineConfig({
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
})
