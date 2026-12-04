import { praxem } from '@praxem/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    // Built when the dev server starts, so a build never constructs a runtime.
    praxem({
      praxem: async () => (await import('./src/server/app')).createDesk().praxem,
      mount: '/api',
      onStart: async (started) => (await import('./src/server/seed')).seed(started),
    }),
    react(),
  ],
})
