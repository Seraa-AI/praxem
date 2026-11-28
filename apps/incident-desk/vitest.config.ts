import { defineConfig } from 'vitest/config'

// Its own config so the tests do not start the dev server's Noda plugin.
export default defineConfig({
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
})
