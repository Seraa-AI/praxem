export { createNodeMiddleware, sendWebResponse, toWebRequest } from './http'
export type { NodeRequestOptions } from './http'

import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Principal, Runtime, ThreadRuntime } from '@noda/core'
import { createSession } from '@noda/core'
import { decodeClientFrame, encodeFrame, HANDSHAKE, type ServerFrame } from '@noda/protocol'
import { WebSocketServer, type WebSocket } from 'ws'

/**
 * Node owns the HTTP server and the WebSocket upgrade; the framework host keeps
 * serving normal requests (brief §16). Nothing here reaches plugin code — the
 * socket is turned into a `Session` and never handed further down.
 */
export interface NodeWebSocketOptions {
  runtime: Runtime
  threads: ThreadRuntime
  /** Upgrade path. Defaults to the protocol's `/_ai`. */
  path?: string
  /** Resolve the caller from the upgrade request. Minimal for the spike (§22). */
  principal?: (request: IncomingMessage) => Principal | Promise<Principal>
  onError?: (error: unknown) => void
}

export interface NodeWebSocketAdapter {
  /** Attach to a Node server: handles only upgrades on `path`. */
  attach(server: HttpServer): void
  /** Or drive the upgrade yourself, e.g. from a Vite dev server. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void
  close(): void
  readonly path: string
}

export function createNodeWebSocket(options: NodeWebSocketOptions): NodeWebSocketAdapter {
  const path = options.path ?? HANDSHAKE.path
  const resolvePrincipal = options.principal ?? (() => ({ orgId: 'default' }))
  const wss = new WebSocketServer({ noServer: true })
  const onError = options.onError ?? ((error: unknown) => console.error('[noda/node-ws]', error))

  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    void bind(socket, request)
  })

  async function bind(socket: WebSocket, request: IncomingMessage): Promise<void> {
    const send = (frame: ServerFrame) => {
      if (socket.readyState === socket.OPEN) socket.send(encodeFrame(frame))
    }

    let principal: Principal
    try {
      principal = await resolvePrincipal(request)
    } catch (error) {
      onError(error)
      send({ t: 'error', code: 'unauthorized', message: 'Rejected' })
      socket.close()
      return
    }

    const session = createSession({
      runtime: options.runtime,
      threads: options.threads,
      principal,
      send,
    })

    socket.on('message', (raw: Buffer | string) => {
      void (async () => {
        try {
          await session.handle(decodeClientFrame(raw.toString()))
        } catch (error) {
          onError(error)
          send({
            t: 'error',
            code: 'internal',
            message: error instanceof Error ? error.message : 'Frame handling failed',
          })
        }
      })()
    })

    socket.on('close', () => session.close())
    socket.on('error', (error) => {
      onError(error)
      session.close()
    })
  }

  function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    wss.handleUpgrade(request, socket, head, (client) => {
      wss.emit('connection', client, request)
    })
  }

  return {
    path,
    attach(server) {
      server.on('upgrade', (request, socket, head) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        // Anything not addressed to us is left alone — Vite's HMR socket, for one.
        if (url.pathname !== path) return
        handleUpgrade(request, socket, head as Buffer)
      })
    },
    handleUpgrade,
    close() {
      wss.close()
    },
  }
}
