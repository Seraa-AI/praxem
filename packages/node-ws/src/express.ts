import type { Server as HttpServer } from 'node:http'
import type { Noda } from '@praxem/core'
import { createNodeMiddleware } from './http'
import { attachNodeSockets, type NodeWebSocketAdapter, type NodeWebSocketOptions } from './index'

export interface NodaExpressOptions {
  /**
   * Where the routes are mounted, as in `app.use(prefix, …)`. Pass the same
   * value as `createNoda({ prefix })`. Defaults to `'/api'`, which is
   * `createNoda`'s default too.
   */
  prefix?: string
  /** Passed to `attachNodeSockets`: the socket path, frame limits, session revalidation. */
  sockets?: NodeWebSocketOptions
}

export interface NodaExpress {
  /** The mount path, to pass to `app.use`. */
  readonly prefix: string
  /** Middleware serving Noda's HTTP routes: `app.use(api.prefix, api.routes)`. */
  readonly routes: ReturnType<typeof createNodeMiddleware>
  /**
   * Take the WebSocket upgrade on the server `app.listen` returned, and close
   * the sockets and the runtime when that server closes.
   */
  attach(server: HttpServer): NodeWebSocketAdapter
}

/**
 * Noda in an Express (or Connect, or any `(req, res, next)`) app.
 *
 * ```ts
 * const api = nodaExpress(noda)
 * app.use(api.prefix, api.routes)
 * await noda.startCombined()
 * api.attach(app.listen(3000))
 * ```
 *
 * Works after `express.json()` too: a body another middleware parsed is used
 * as it is, rather than read again from a stream that is already empty.
 */
export function nodaExpress(noda: Noda, options: NodaExpressOptions = {}): NodaExpress {
  const prefix = options.prefix ?? '/api'
  return {
    prefix,
    routes: createNodeMiddleware(noda.handler, { prefix }),
    attach(server) {
      const sockets = attachNodeSockets(noda, options.sockets)
      sockets.attach(server)
      server.once('close', () => {
        sockets.close()
        void noda.close().catch((error: unknown) =>
          noda.log.error('express.close-failed', 'Closing Noda with the server failed.', {
            error,
          }),
        )
      })
      return sockets
    },
  }
}
