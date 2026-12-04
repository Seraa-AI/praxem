import { praxem } from '@praxem/vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    // Dev only, and only the socket: the /api/$ route serves HTTP. In
    // production `praxemStart` in src/server.ts takes the socket instead.
    praxem({ praxem: async () => (await import('./src/server/praxem')).praxem }),
    tanstackStart(),
    viteReact(),
  ],
})
