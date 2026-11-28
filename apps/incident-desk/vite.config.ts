import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { incidentDesk } from './src/server/vite-plugin'

export default defineConfig({ plugins: [incidentDesk(), react()] })
