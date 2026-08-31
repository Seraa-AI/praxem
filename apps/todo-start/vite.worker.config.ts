import { defineConfig } from 'vite'

/**
 * A separate deployable entry for the optional worker process.
 *
 * The ordinary TanStack build owns the web entry. Keeping this build explicit
 * prevents a source-only `tsx` command from being mistaken for production
 * support, while `emptyOutDir: false` preserves the web artifacts emitted just
 * before it.
 */
export default defineConfig({
  build: {
    ssr: 'src/server/worker.ts',
    outDir: 'dist/worker',
    emptyOutDir: false,
    rollupOptions: {
      output: { entryFileNames: 'worker.js' },
    },
  },
})
