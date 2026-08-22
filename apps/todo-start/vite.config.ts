import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import { nodaServer } from './src/server/vite-plugin'

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [nodaServer(), tanstackStart(), viteReact()],
})
