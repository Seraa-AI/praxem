import type { IncomingMessage, ServerResponse } from 'node:http'
import { createNodeWebSocket } from '@noda/node-ws'
import type { Plugin } from 'vite'
import { getNoda, principalFor } from './runtime'

/**
 * Node owns the HTTP server and the WebSocket upgrade; TanStack Start keeps
 * serving pages (brief §16). In dev that server is Vite's, so this plugin is
 * the host adapter — the only file in the app that touches Node HTTP at all.
 *
 *   /api/*  -> Noda's portable Request/Response handler (canonical reads, actions)
 *   /_ai    -> WebSocket upgrade (threads, resource projections, cancellation)
 */
export function nodaServer(): Plugin {
  return {
    name: 'noda-server',
    configureServer(server) {
      const { http, runtime, threads } = getNoda()
      const sockets = createNodeWebSocket({ runtime, threads, principal: () => principalFor() })

      server.httpServer?.on('upgrade', (request, socket, head) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        // Leave Vite's HMR socket alone.
        if (url.pathname !== sockets.path) return
        sockets.handleUpgrade(request, socket, head)
      })

      server.middlewares.use('/api', (request, response, next) => {
        void handle(http, request, response).catch(next)
      })
    },
  }
}

async function handle(
  http: (request: Request) => Promise<Response>,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> {
  const response = await http(await toWebRequest(incoming))

  outgoing.statusCode = response.status
  response.headers.forEach((value, key) => outgoing.setHeader(key, value))
  outgoing.end(Buffer.from(await response.arrayBuffer()))
}

/** Node's IncomingMessage -> the portable Request the runtime expects. */
async function toWebRequest(incoming: IncomingMessage): Promise<Request> {
  // `middlewares.use('/api', ...)` strips the mount path, so restore it.
  const path = `/api${incoming.url ?? '/'}`
  const host = incoming.headers.host ?? 'localhost'
  const url = new URL(path, `http://${host}`)

  const headers = new Headers()
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (typeof value === 'string') headers.set(key, value)
    else if (Array.isArray(value)) for (const entry of value) headers.append(key, entry)
  }

  const method = incoming.method ?? 'GET'
  if (method === 'GET' || method === 'HEAD') return new Request(url, { method, headers })

  const chunks: Buffer[] = []
  for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
  return new Request(url, { method, headers, body: Buffer.concat(chunks) })
}
