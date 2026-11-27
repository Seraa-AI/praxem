export { createNodeMiddleware, sendWebResponse, toWebRequest } from './http'
export type { NodeRequestOptions } from './http'

import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Noda, Principal } from '@noda/core'
import { createSession, toWireError } from '@noda/core'
import {
  FrameError,
  MAX_CLIENT_FRAME_BYTES,
  decodeClientFrame,
  encodeFrame,
  HANDSHAKE,
  type ServerFrame,
} from '@noda/protocol'
import { WebSocketServer, type WebSocket } from 'ws'
import { toWebRequest } from './http'

/**
 * Node owns the HTTP server and the WebSocket upgrade; the framework host keeps
 * serving normal requests (brief §16). Nothing here reaches plugin code — the
 * socket is turned into a `Session` and never handed further down.
 */
export interface NodeWebSocketOptions {
  /** Upgrade path. Defaults to the protocol's `/_ai`. */
  path?: string
  /**
   * Resolve the caller from the upgrade request, overriding the one the runtime
   * was built with. Rarely wanted: an upgrade carries the same cookies and
   * headers an ordinary request does, so the same resolver should answer both.
   */
  principal?: (request: Request) => Principal | Promise<Principal>
  onError?: (error: unknown) => void
  /**
   * The largest message a client may send. Larger ones close the connection
   * (1009) before they are buffered. Defaults to `MAX_CLIENT_FRAME_BYTES`.
   */
  maxFrameBytes?: number
  /**
   * How much may wait unsent for one client before it is dropped (1013).
   *
   * A client that stops reading — a backgrounded tab, a stalled network —
   * would otherwise make this process hold everything published to its topics
   * until memory runs out. Dropping it is the bound; it reconnects and resumes
   * from its cursors. Defaults to `DEFAULT_MAX_BUFFERED_BYTES`.
   */
  maxBufferedBytes?: number
  /** Passed to each session. See `SessionOptions.maxHeldFrames`. */
  maxHeldFrames?: number
}

/** See `NodeWebSocketOptions.maxBufferedBytes`. */
export const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024

/** "Try again later": the close code for a peer dropped for not keeping up. */
const OVERLOADED = 1013

export interface NodeWebSocketAdapter {
  /** Attach to a Node server: handles only upgrades on `path`. */
  attach(server: HttpServer): void
  /** Or drive the upgrade yourself, e.g. from a Vite dev server. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void
  close(): void
  readonly path: string
}

/**
 * Attach Noda's socket surface to a Node server.
 *
 * Takes the assembled runtime rather than its pieces, which is what keeps the
 * two doors agreeing: the principal resolver here is the one the HTTP surface
 * uses, so a header that makes a caller anonymous over HTTP makes them
 * anonymous over the socket too. Supplying them separately is how those two
 * quietly diverged.
 */
export function attachNodeSockets(
  noda: Noda,
  options: NodeWebSocketOptions = {},
): NodeWebSocketAdapter {
  const path = options.path ?? HANDSHAKE.path
  const resolvePrincipal = options.principal ?? ((request: Request) => noda.principal(request))
  const maxFrameBytes = options.maxFrameBytes ?? MAX_CLIENT_FRAME_BYTES
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES
  // `maxPayload` refuses an oversized message as it arrives, before `ws` has
  // assembled it; the decoder's limit then covers any host bypassing this.
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxFrameBytes })
  const attached = new Map<
    HttpServer,
    (request: IncomingMessage, socket: Duplex, head: Buffer) => void
  >()
  const report = (event: string, message: string, error: unknown) => {
    if (options.onError) options.onError(error)
    else noda.log.error(event, message, { error })
  }

  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    void bind(socket, request)
  })

  async function bind(socket: WebSocket, request: IncomingMessage): Promise<void> {
    const drop = (reason: string) => {
      noda.log.warn('socket.overloaded', 'Dropped a WebSocket client that was not keeping up.', {
        reason,
      })
      // A close reason is capped at 123 bytes by the protocol.
      socket.close(OVERLOADED, reason.slice(0, 120))
    }
    const send = (frame: ServerFrame) => {
      if (socket.readyState !== socket.OPEN) return
      if (socket.bufferedAmount > maxBufferedBytes) {
        drop(`more than ${maxBufferedBytes} bytes unsent`)
        return
      }
      socket.send(encodeFrame(frame))
    }

    let principal: Principal
    try {
      // The upgrade as a web Request: same shape the HTTP surface resolves
      // against, so one resolver can answer both without a second signature.
      principal = await resolvePrincipal(await toWebRequest(request))
    } catch (error) {
      report('socket.principal-failed', 'A WebSocket principal could not be resolved.', error)
      send({ t: 'error', code: 'unauthorized', message: 'Rejected' })
      socket.close()
      return
    }

    const session = createSession({
      runtime: noda.runtime,
      threads: noda.threads,
      principal,
      send,
      ...(options.maxHeldFrames !== undefined ? { maxHeldFrames: options.maxHeldFrames } : {}),
      overloaded: drop,
    })

    socket.on('message', (raw: Buffer | string) => {
      void (async () => {
        try {
          await session.handle(decodeClientFrame(raw.toString(), { maxBytes: maxFrameBytes }))
        } catch (error) {
          // A malformed frame is the client's mistake, and its message says
          // what was wrong without echoing what was sent — not a fault of ours
          // worth reporting.
          if (error instanceof FrameError) {
            send({ t: 'error', code: error.code, message: error.message })
            return
          }
          report('socket.frame-failed', 'A WebSocket frame could not be handled.', error)
          // A refusal is not an internal error. Flattening every failure to
          // `internal` tells a client to retry something it must not retry,
          // and hides an authorization decision behind what looks like a bug.
          const { code, message } = toWireError(error)
          send({ t: 'error', code, message })
        }
      })()
    })

    socket.on('close', () => session.close())
    socket.on('error', (error) => {
      report('socket.failed', 'A WebSocket connection failed.', error)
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
      if (attached.has(server)) return
      const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        // Anything not addressed to us is left alone — Vite's HMR socket, for one.
        if (url.pathname !== path) return
        handleUpgrade(request, socket, head)
      }
      attached.set(server, upgrade)
      server.on('upgrade', upgrade)
    },
    handleUpgrade,
    close() {
      for (const [server, upgrade] of attached) server.off('upgrade', upgrade)
      attached.clear()
      // `WebSocketServer.close()` stops admission but deliberately leaves
      // existing clients open in `noServer` mode. They are ours, so shutdown
      // must release their upgraded sockets as well.
      for (const client of wss.clients) client.terminate()
      wss.close()
    },
  }
}
