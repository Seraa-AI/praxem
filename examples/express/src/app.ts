import type { Praxem } from '@praxem/core'
import { praxemExpress } from '@praxem/node-ws'
import express from 'express'

/**
 * The Express app, API only. Kept apart from `server.ts` so the test can
 * serve exactly this without a client build or a Vite dev server.
 */
export function createApi(praxem: Praxem) {
  const app = express()
  // Your own middleware and routes sit beside Praxem's as usual. A body parser
  // before Praxem is fine: it reads the body that was already parsed.
  app.use(express.json())
  app.get('/health', (_request, response) => void response.json({ ok: true }))

  // Routes under /api, matching createPraxem's default prefix: the actions, and
  // the MCP server at /api/mcp that createNotesPraxem configures.
  const api = praxemExpress(praxem)
  app.use(api.prefix, api.routes)
  return { app, api }
}
