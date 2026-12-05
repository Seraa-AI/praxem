import type { Server as HttpServer } from 'node:http'
import type { MountOptions, Praxem } from '@praxem/core'
import { attachNodeSockets, type NodeWebSocketOptions } from '@praxem/node-ws'

/**
 * What srvx hands a plugin: the server being built, which carries the Node
 * HTTP server once it exists. Described here rather than imported, so this
 * package does not pin a srvx version.
 */
export interface SrvxServerLike {
  readonly node?: { server?: unknown }
}

/** A srvx server plugin. srvx calls it once, while the server is being constructed. */
export type SrvxPlugin = (server: SrvxServerLike) => void

export interface PraxemStartOptions extends MountOptions {
  /** Passed to `attachNodeSockets`: the socket path, frame limits, session revalidation. */
  sockets?: NodeWebSocketOptions
}

/**
 * The production server entry of a TanStack Start app.
 *
 * ```ts
 * // src/server.ts
 * import handler, { createServerEntry } from '@tanstack/react-start/server-entry'
 * import { praxemStart } from '@praxem/tanstack-start'
 * import { praxem } from './server/praxem'
 *
 * export default await praxemStart(praxem, createServerEntry({ fetch: handler.fetch }))
 * ```
 *
 * Opens the runtime (and closes it on SIGTERM and SIGINT) as `praxem.mount`
 * does, and adds a srvx plugin that takes the WebSocket upgrade for `/_ai`.
 * `srvx serve --entry dist/server/server.js` reads `plugins` from the entry's
 * default export, so the socket is attached to the server that serves the
 * app, by the runtime the build bundled, with no separate server script.
 *
 * Start's fetch-style entry has no upgrade hook of its own: without this, a
 * deployed Start app serves Praxem's HTTP routes and never its socket.
 */
export async function praxemStart<Entry extends object>(
  praxem: Praxem,
  entry: Entry,
  options: PraxemStartOptions = {},
): Promise<Entry & { plugins: SrvxPlugin[] }> {
  const { sockets, ...mount } = options
  const mounted = await praxem.mount(entry, mount)
  const existing: unknown = 'plugins' in mounted ? mounted.plugins : undefined
  return {
    ...mounted,
    plugins: [...(Array.isArray(existing) ? existing : []), praxemSockets(praxem, sockets)],
  }
}

/**
 * The srvx plugin on its own, for an entry assembled by hand.
 *
 * srvx runs plugins inside its constructor, before it has created the Node
 * server, and creates and starts listening on it before the constructor
 * returns. Attaching one microtask later finds the server, and is still
 * before any connection can arrive. Under srvx's dev loader there is no
 * server at all; in development `@praxem/vite` takes the upgrade instead.
 */
export function praxemSockets(praxem: Praxem, options?: NodeWebSocketOptions): SrvxPlugin {
  return (server) => {
    queueMicrotask(() => {
      const http = server.node?.server
      if (!isHttpServer(http)) return
      const adapter = attachNodeSockets(praxem, options)
      adapter.attach(http)
      http.once('close', () => adapter.close())
    })
  }
}

function isHttpServer(value: unknown): value is HttpServer {
  return (
    typeof value === 'object' &&
    value !== null &&
    'on' in value &&
    typeof value.on === 'function' &&
    'once' in value &&
    typeof value.once === 'function'
  )
}
