import { praxem } from '@praxem/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    // The dev server is the host: it serves /api and the /_ai socket.
    praxem({
      praxem: async () => (await import('@praxem-examples/notes/server')).createNotesPraxem(),
      mount: '/api',
    }),
    react(),
  ],
})
