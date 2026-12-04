import type { Noda } from '@praxem/core'
import { nodaExpress } from '@praxem/node-ws'
import express from 'express'

/**
 * The Express app, API only. Kept apart from `server.ts` so the test can
 * serve exactly this without a client build or a Vite dev server.
 */
export function createApi(noda: Noda) {
  const app = express()
  // Your own middleware and routes sit beside Noda's as usual. A body parser
  // before Noda is fine: it reads the body that was already parsed.
  app.use(express.json())
  app.get('/health', (_request, response) => void response.json({ ok: true }))

  const api = nodaExpress(noda) // routes under /api, matching createNoda's default prefix
  app.use(api.prefix, api.routes)
  return { app, api }
}
