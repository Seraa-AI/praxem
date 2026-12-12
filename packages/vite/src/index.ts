import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { App, Praxem, ProcessRole } from '@praxem/core'
import {
  attachNodeSockets,
  createNodeMiddleware,
  type NodeWebSocketAdapter,
  type NodeWebSocketOptions,
} from '@praxem/node-ws'
import type { Plugin } from 'vite'

/**
 * Closes the runtime the current dev server opened. Process-wide, because a
 * restart builds a new plugin instance from a freshly loaded config.
 */
const ACTIVE = Symbol.for('praxem.vite.active')
type ActiveHost = typeof globalThis & { [ACTIVE]?: () => Promise<void> }

/**
 * Generic in the app, so `onStart` is handed the runtime as typed as the one
 * passed in: its runners, its actions, its callers.
 */
export interface PraxemViteOptions<A extends App<any> = App<any>> {
  /**
   * The runtime, or a function returning it. Pass a function.
   *
   * A function is called when the dev server starts rather than when the
   * config is read, so `vite build` never constructs a runtime it will not
   * serve, and a restart gets a fresh runtime with the app's new code. A
   * runtime passed directly was created when the config loaded, which on a
   * restart is before the previous dev server has closed it, so it can only
   * serve the first start.
   */
  praxem: Praxem<A> | (() => Praxem<A> | Promise<Praxem<A>>)
  /**
   * Serve Praxem's HTTP routes from the dev server under this path, such as
   * `'/api'`. Pass the same value as `createPraxem({ prefix })`.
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
  onStart?: (praxem: Praxem<A>) => void | Promise<void>
  /** Passed to `attachNodeSockets`: the socket path, frame limits, session revalidation. */
  sockets?: NodeWebSocketOptions
}

/**
 * Run a Praxem app inside `vite dev`.
 *
 * Starts the runtime with the dev server and closes it with the dev server,
 * optionally mounts the HTTP routes, and takes the WebSocket upgrade for the
 * socket path. Vite's own hot-reload socket shares the same server; only
 * upgrades for Praxem's path are handed over.
 *
 * ```ts
 * // vite.config.ts
 * import { praxem } from '@praxem/vite'
 *
 * export default defineConfig({
 *   plugins: [praxem({ praxem: () => import('./src/server/praxem').then((m) => m.praxem), mount: '/api' })],
 * })
 * ```
 *
 * Development only. In production the same runtime is mounted by whatever
 * server runs the app: `createNodeMiddleware` and `attachNodeSockets` from
 * `@praxem/node-ws`, `praxem.mount` for a fetch-style server entry, or the Nest
 * module.
 */
export function praxem<A extends App<any>>(options: PraxemViteOptions<A>): Plugin {
  let runtime: Praxem<A> | undefined
  let sockets: NodeWebSocketAdapter | undefined
  let detach: (() => void) | undefined
  let closing: Promise<void> | undefined

  const close = (): Promise<void> => {
    if (closing) return closing
    const host: ActiveHost = globalThis
    if (host[ACTIVE] === close) delete host[ACTIVE]
    detach?.()
    detach = undefined
    sockets?.close()
    sockets = undefined
    closing = runtime ? runtime.close() : Promise.resolve()
    return closing
  }

  return {
    name: 'praxem',
    // Serving is a dev-server concern; `vite build` and `vite preview` have no
    // runtime to start.
    apply: 'serve',

    async configureServer(server) {
      // Vite builds the new dev server before it closes the old one. Left to
      // that order, this plugin would find the old runtime still registered,
      // attach the socket to it, and then watch the old server close it:
      // HTTP moved to a new runtime, sockets stayed on a closed one. So the
      // previous runtime closes first, and only then is the new one created.
      const host: ActiveHost = globalThis
      const restarting = host[ACTIVE] !== undefined
      await host[ACTIVE]?.()

      if (restarting && typeof options.praxem !== 'function') {
        throw new Error(
          'The dev server restarted, and @praxem/vite was given a runtime rather than a ' +
            'function returning one. That runtime was created when the config loaded, before ' +
            'the previous server closed it. Pass a function instead: ' +
            "praxem({ praxem: () => import('./src/server/praxem').then((m) => m.praxem) }).",
        )
      }
      host[ACTIVE] = close
      runtime = typeof options.praxem === 'function' ? await options.praxem() : options.praxem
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
            opened.log.error('vite.close-failed', 'The dev server failed to close Praxem.', {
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
