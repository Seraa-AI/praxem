import { attachNodeSockets } from '@noda/node-ws'
import type { Plugin } from 'vite'
import { noda } from './runtime'

/**
 * The one thing a route file cannot do: take over an HTTP upgrade.
 *
 * Noda's HTTP surface is mounted as an ordinary server route (see
 * `routes/api.$.tsx`), so nothing about it needs a bundler plugin. A WebSocket
 * upgrade is different — it is negotiated on the server object itself, before
 * any router sees it — which is why this plugin still exists and why it now
 * does only that.
 */
export function nodaServer(): Plugin {
  return {
    name: 'noda-websocket',
    async configureServer(server) {
      // Opens whatever the app and its plugins declared, before the first
      // request can arrive. A dev server is a host like any other: it is the
      // thing that knows when the process is coming up and going down, so it
      // is the thing that says so.
      await noda.start()
      server.httpServer?.on('close', () => void noda.close())

      // The runtime resolves the principal, so the socket and the HTTP surface
      // agree about who is asking — they did not when this passed its own.
      const sockets = attachNodeSockets(noda)

      server.httpServer?.on('upgrade', (request, socket, head) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        // Leave Vite's HMR socket alone.
        if (url.pathname !== sockets.path) return
        sockets.handleUpgrade(request, socket, head)
      })
    },
  }
}
