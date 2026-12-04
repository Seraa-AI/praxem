import { noda } from '@praxem/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    // Built when the dev server starts, so a build never constructs a runtime.
    noda({
      noda: async () => (await import('./src/server/app')).createDesk().noda,
      mount: '/api',
      onStart: async (started) => (await import('./src/server/seed')).seed(started),
    }),
    react(),
  ],
})
