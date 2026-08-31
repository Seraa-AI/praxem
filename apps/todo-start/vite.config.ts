import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import { nodaServer } from './src/server/vite-plugin'
import { noda } from './src/server/runtime'
import { webRole } from './src/server/role'

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    // Shared with TanStack's server entry, which opens the same runtime.
    nodaServer(noda, { role: webRole }),
    tanstackStart(),
    viteReact(),
  ],
})
