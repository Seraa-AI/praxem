import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import { noda as nodaDev } from '@praxem/vite'
import { noda } from './src/server/runtime'
import { webRole } from './src/server/role'

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    // Shared with TanStack's server entry, which opens the same runtime.
    // The socket upgrade only: `routes/api.$.tsx` serves HTTP as a Start route.
    nodaDev({ noda, role: webRole }),
    tanstackStart(),
    viteReact(),
  ],
})
