import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Noda, ProcessRole } from '@praxem/core'
import {
  attachNodeSockets,
  createNodeMiddleware,
  type NodeWebSocketAdapter,
  type NodeWebSocketOptions,
} from '@praxem/node-ws'
import type { Plugin } from 'vite'

export interface NodaViteOptions {
  /**
   * The runtime, or a function returning it.
   *
   * A function is called when the dev server starts rather than when the
   * config is read, so building the app can wait for an `import()` and
   * `vite build` never constructs a runtime it will not serve.
   */
  noda: Noda | (() => Noda | Promise<Noda>)
  /**
   * Serve Noda's HTTP routes from the dev server under this path, such as
   * `'/api'`. Pass the same value as `createNoda({ prefix })`.
   *
   * Leave it out when a framework route already serves them: in TanStack
   * Start, an `/api/$` server route does, and this plugin only has to take
   * the socket upgrade that no route can.
   */
  mount?: string
  /**
   * What this dev process is. `'combined'`, the default, serves requests and
   * runs the app's local jobs. `'server'` only serves, for a setup with a
   * separate worker process.
   */
  role?: Extract<ProcessRole, 'combined' | 'server'>
  /** Runs once the runtime has started, before the first request: seed data, for instance. */
  onStart?: (noda: Noda) => void | Promise<void>
  /** Passed to `attachNodeSockets`: the socket path, frame limits, session revalidation. */
  sockets?: NodeWebSocketOptions
}

/**
 * Run a Noda app inside `vite dev`.
 *
 * Starts the runtime with the dev server and closes it with the dev server,
 * optionally mounts the HTTP routes, and takes the WebSocket upgrade for the
 * socket path. Vite's own hot-reload socket shares the same server; only
 * upgrades for Noda's path are handed over.
 *
 * ```ts
 * // vite.config.ts
 * import { noda } from '@praxem/vite'
 *
 * export default defineConfig({
 *   plugins: [noda({ noda: () => import('./src/server/noda').then((m) => m.noda), mount: '/api' })],
 * })
 * ```
 *
 * Development only. In production the same runtime is mounted by whatever
 * server runs the app: `createNodeMiddleware` and `attachNodeSockets` from
 * `@praxem/node-ws`, `noda.mount` for a fetch-style server entry, or the Nest
 * module.
 */
export function noda(options: NodaViteOptions): Plugin {
  let runtime: Noda | undefined
  let sockets: NodeWebSocketAdapter | undefined
  let detach: (() => void) | undefined
  let closing: Promise<void> | undefined

  const close = (): Promise<void> => {
    if (closing) return closing
    detach?.()
    detach = undefined
    sockets?.close()
    sockets = undefined
    closing = runtime ? runtime.close() : Promise.resolve()
    return closing
  }

  return {
    name: 'noda',
    // Serving is a dev-server concern; `vite build` and `vite preview` have no
    // runtime to start.
    apply: 'serve',

    async configureServer(server) {
      runtime = typeof options.noda === 'function' ? await options.noda() : options.noda
      const opened = runtime
      await (options.role === 'server' ? opened.start() : opened.startCombined())
      await options.onStart?.(opened)

      if (options.mount !== undefined) {
        server.middlewares.use(
          options.mount,
          createNodeMiddleware(opened.handler, { prefix: options.mount }),
        )
      }

      const adapter = attachNodeSockets(opened, options.sockets)
      sockets = adapter
      const http = server.httpServer
      if (http) {
        const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
          if (new URL(request.url ?? '/', 'http://localhost').pathname !== adapter.path) return
          adapter.handleUpgrade(request, socket, head)
        }
        http.on('upgrade', upgrade)
        detach = () => http.off('upgrade', upgrade)
        http.once('close', () => {
          void close().catch((error: unknown) =>
            opened.log.error('vite.close-failed', 'The dev server failed to close Noda.', {
              error,
            }),
          )
        })
      }
    },

    // Vite calls this while shutting the dev server down. Closing here as well
    // as on the HTTP server's `close` matters: an open WebSocket can keep that
    // event from ever firing.
    async closeBundle() {
      await close()
    },
  }
}
