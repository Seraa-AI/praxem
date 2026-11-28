import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { createNotesNoda } from '@noda-examples/notes/server'
import express from 'express'
import { createApi } from './app'

const production = process.env.NODE_ENV === 'production'
const port = Number(process.env.PORT ?? 3032)
const root = fileURLToPath(new URL('..', import.meta.url))

const noda = createNotesNoda()
const { app, api } = createApi(noda)
// Created first, so Vite's hot reload can share it with Noda's socket.
const server = createServer(app)

if (production) {
  // `pnpm build` wrote the client here.
  const dist = fileURLToPath(new URL('../dist', import.meta.url))
  app.use(express.static(dist))
  app.get('/{*path}', (_request, response) => response.sendFile('index.html', { root: dist }))
} else {
  const { createServer: createVite } = await import('vite')
  const vite = await createVite({
    root,
    server: { middlewareMode: true, hmr: { server } },
    appType: 'spa',
  })
  app.use(vite.middlewares)
}

await noda.startCombined()
// The socket upgrade for /_ai. Vite's HMR upgrade on the same server is left alone.
api.attach(server)
server.listen(port, () => console.log(`Express example on http://localhost:${port}`))
