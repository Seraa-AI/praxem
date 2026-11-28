import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { attachNodeSockets, createNodeMiddleware } from '@noda/node-ws'
import type { Plugin } from 'vite'
import { createDesk } from './app'
import { seed } from './seed'

/**
 * The dev server is the host: it mounts Noda's HTTP handler under `/api` and
 * takes the WebSocket upgrade for `/_ai`. Production would do the same two
 * things in whatever server it runs; the app itself does not change.
 */
export function incidentDesk(): Plugin {
  const desk = createDesk()
  return {
    name: 'incident-desk',
    async configureServer(server) {
      await desk.noda.startCombined()
      await seed(desk)

      server.middlewares.use('/api', createNodeMiddleware(desk.noda.handler, { prefix: '/api' }))

      const sockets = attachNodeSockets(desk.noda)
      server.httpServer?.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        // Vite's own HMR socket shares this server; only ours is handed over.
        if (new URL(request.url ?? '/', 'http://localhost').pathname !== sockets.path) return
        sockets.handleUpgrade(request, socket, head)
      })
      server.httpServer?.once('close', () => {
        sockets.close()
        void desk.noda.close()
      })
    },
  }
}
