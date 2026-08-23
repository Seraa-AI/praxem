import { createNodeWebSocket } from '@noda/node-ws'
import type { Plugin } from 'vite'
import { getNoda, principalFor } from './runtime'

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
    configureServer(server) {
      const { runtime, threads } = getNoda()
      const sockets = createNodeWebSocket({ runtime, threads, principal: () => principalFor() })

      server.httpServer?.on('upgrade', (request, socket, head) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        // Leave Vite's HMR socket alone.
        if (url.pathname !== sockets.path) return
        sockets.handleUpgrade(request, socket, head)
      })
    },
  }
}
