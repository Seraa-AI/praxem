import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import { praxem as praxemDev } from '@praxem/vite'
import { webRole } from './src/server/role'

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    // Shared with TanStack's server entry, which opens the same runtime.
    // The socket upgrade only: `routes/api.$.tsx` serves HTTP as a Start route.
    // A function, so each dev server restart builds the runtime from current code.
    praxemDev({
      praxem: () => import('./src/server/runtime').then((m) => m.praxem),
      role: webRole,
    }),
    tanstackStart(),
    viteReact(),
  ],
})
