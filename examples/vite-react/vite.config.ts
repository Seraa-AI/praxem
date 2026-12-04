import { noda } from '@praxem/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    // The dev server is the host: it serves /api and the /_ai socket.
    noda({
      noda: async () => (await import('@noda-examples/notes/server')).createNotesNoda(),
      mount: '/api',
    }),
    react(),
  ],
})
