import type { Server as HttpServer } from 'node:http'
import type { Praxem } from '@praxem/core'
import { createNodeMiddleware } from './http'
import { attachNodeSockets, type NodeWebSocketAdapter, type NodeWebSocketOptions } from './index'

export interface PraxemExpressOptions {
  /**
   * Where the routes are mounted, as in `app.use(prefix, …)`. Pass the same
   * value as `createPraxem({ prefix })`. Defaults to `'/api'`, which is
   * `createPraxem`'s default too.
   */
  prefix?: string
  /** Passed to `attachNodeSockets`: the socket path, frame limits, session revalidation. */
  sockets?: NodeWebSocketOptions
}

export interface PraxemExpress {
  /** The mount path, to pass to `app.use`. */
  readonly prefix: string
  /** Middleware serving Praxem's HTTP routes: `app.use(api.prefix, api.routes)`. */
  readonly routes: ReturnType<typeof createNodeMiddleware>
  /**
   * Take the WebSocket upgrade on the server `app.listen` returned, and close
   * the sockets and the runtime when that server closes.
   */
  attach(server: HttpServer): NodeWebSocketAdapter
}

/**
 * Praxem in an Express (or Connect, or any `(req, res, next)`) app.
 *
 * ```ts
 * const api = praxemExpress(praxem)
 * app.use(api.prefix, api.routes)
 * await praxem.startCombined()
 * api.attach(app.listen(3000))
 * ```
 *
 * Works after `express.json()` too: a body another middleware parsed is used
 * as it is, rather than read again from a stream that is already empty.
 */
export function praxemExpress(praxem: Praxem, options: PraxemExpressOptions = {}): PraxemExpress {
  const prefix = options.prefix ?? '/api'
  return {
    prefix,
    routes: createNodeMiddleware(praxem.handler, { prefix }),
    attach(server) {
      const sockets = attachNodeSockets(praxem, options.sockets)
      sockets.attach(server)
      server.once('close', () => {
        sockets.close()
        void praxem.close().catch((error: unknown) =>
          praxem.log.error('express.close-failed', 'Closing Praxem with the server failed.', {
            error,
          }),
        )
      })
      return sockets
    },
  }
}
