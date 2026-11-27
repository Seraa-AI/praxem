import react from '@vitejs/plugin-react'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { defineConfig } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import mdx from 'fumadocs-mdx/vite'
import { nitro } from 'nitro/vite'

export default defineConfig({
  server: { port: 8010 },
  plugins: [
    mdx(await import('./source.config')),
    tailwindcss(),
    // Every page is static, so it is rendered at build time and the server
    // only answers search and the llms.txt routes.
    tanstackStart({ prerender: { enabled: true } }),
    react(),
    nitro({ preset: 'node-server' }),
  ],
  resolve: { tsconfigPaths: true },
})
