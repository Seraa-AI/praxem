import { attachNodeSockets } from '@noda/node-ws'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Plugin } from 'vite'
import type { Noda, ProcessRole } from '@noda/core'

/**
 * The one thing a route file cannot do: take over an HTTP upgrade.
 *
 * Noda's HTTP surface is mounted as an ordinary server route (see
 * `routes/api.$.tsx`), so nothing about it needs a bundler plugin. A WebSocket
 * upgrade is different — it is negotiated on the server object itself, before
 * any router sees it — which is why this plugin still exists and why it now
 * does only that.
 *
 * Takes the runtime rather than importing it, for the same reason a store takes
 * its services: a host that reaches for a module-level runtime has decided
 * which one it serves, and a test or a second configuration cannot say
 * otherwise.
 */
export interface NodaServerOptions {
  /**
   * What this dev process is.
   *
   * `combined` — the default and the day-one shape — serves and runs its own
   * scheduled work. `server` serves and consumes nothing, which is what a
   * deployment with a separate worker wants.
   *
   * Chosen by the entry point, which is `vite.config.ts`. An environment
   * variable may decide which value is passed there; what it must never do is
   * change what importing the application means, and it does not — `app.ts` is
   * identical either way and a plugin still cannot tell which process runs it.
   */
  role?: Extract<ProcessRole, 'combined' | 'server'>
}

export function nodaServer(noda: Noda, options: NodaServerOptions = { role: 'combined' }): Plugin {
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
      // entry: open the app and consume its local jobs.
      //
      await (options.role === 'server' ? noda.start() : noda.startCombined())
      noda.log.info('web.started', 'The dev server opened its runtime.', { role: noda.role })
      server.httpServer?.once('close', () => {
        void close().catch((error: unknown) =>
          noda.log.error('web.close-failed', 'The dev server failed to close its runtime.', {
            error,
          }),
        )
      })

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
