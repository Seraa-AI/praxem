import { attachNodeSockets } from '@noda/node-ws'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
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
  let sockets: ReturnType<typeof attachNodeSockets> | undefined
  let shutdown: Promise<void> | undefined
  let detachUpgrade: (() => void) | undefined

  const close = () => {
    if (shutdown) return shutdown
    detachUpgrade?.()
    detachUpgrade = undefined
    sockets?.close()
    sockets = undefined
    shutdown = noda.close()
    return shutdown
  }

  return {
    name: 'noda-websocket',
    async configureServer(server) {
      // Opens whatever the app and its plugins declared, before the first
      // request can arrive. A dev server is a host like any other: it is the
      // thing that knows when the process is coming up and going down, so it
      // is the thing that says so.
      // Vite owns the process loop, so this is the non-blocking full-stack
      // entry: open the app and consume its local jobs. A split production web
      // process uses `start()` instead and leaves consumption to `work()`.
      await noda.startCombined()
      server.httpServer?.once('close', () => void close().catch(console.error))

      // The runtime resolves the principal, so the socket and the HTTP surface
      // agree about who is asking — they did not when this passed its own.
      const adapter = attachNodeSockets(noda)
      sockets = adapter
      const http = server.httpServer
      if (http) {
        const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
          const url = new URL(request.url ?? '/', 'http://localhost')
          if (url.pathname !== adapter.path) return
          adapter.handleUpgrade(request, socket, head)
        }
        http.on('upgrade', upgrade)
        detachUpgrade = () => http.off('upgrade', upgrade)
      }
    },
    // Vite invokes the bundler close hook during dev-server shutdown. Closing
    // here matters because waiting for the HTTP server's `close` event can be a
    // cycle: upgraded WebSocket sockets may themselves keep that event away.
    async closeBundle() {
      await close()
    },
  }
}
