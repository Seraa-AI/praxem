import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// The client only. Nest is the server, in dev and in production.
export default defineConfig({ plugins: [react()] })
