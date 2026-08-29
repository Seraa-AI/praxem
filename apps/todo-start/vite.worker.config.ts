import { defineConfig } from 'vite'

/**
 * The worker's config, which is deliberately empty of the web app's.
 *
 * `vite.config.ts` carries the router plugin, the React plugin and the
 * WebSocket upgrade plugin — all of them concerns of a process that serves
 * pages. A worker serves nothing: it needs TypeScript compiled and its
 * dependencies resolved, and loading the rest would have it stand up a dev
 * server in order to run a queue consumer.
 */
export default defineConfig({
  resolve: { tsconfigPaths: true },
})
