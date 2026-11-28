export { createNodeMiddleware, sendWebResponse, toWebRequest } from './http'
export type { NodeRequestOptions } from './http'
export { nodaExpress } from './express'
export type { NodaExpress, NodaExpressOptions } from './express'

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
  /** Passed to each session. See `SessionOptions.maxFramesInFlight`. */
  maxFramesInFlight?: number
  /**
   * Is this socket's session still good, and as whom?
   *
   * Return `false` to end it — logged out elsewhere, expired, credentials
   * revoked — and the socket is closed (4401) after the client is told. Return
   * a principal to carry on as that identity: roles or memberships changed.
   * Return `true` to carry on as it is. Every outcome re-checks each topic the
   * socket holds, and drops what is now refused.
   *
   * Asked every `revalidateEveryMs`, and whenever `revalidate` or
   * `runtime.revalidateSessions` names this socket. The policy is yours: Noda
   * does not decide what an expired session is.
   */
  validateSession?: (principal: Principal) => boolean | Principal | Promise<boolean | Principal>
  /** How often to ask `validateSession`. Defaults to a minute; `0` only on demand. */
  revalidateEveryMs?: number
}

/** "Unauthorized": the close code for a socket whose session ended. */
const SESSION_ENDED = 4401

/** Which live sockets a revalidation is for. Absent fields match everyone. */
export interface SessionMatch {
  orgId?: string
  userId?: string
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
  /**
   * Re-check the sockets this process holds that match — see
   * `validateSession`. `runtime.revalidateSessions` reaches every process.
   */
  revalidate(match?: SessionMatch): Promise<void>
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

  /** Every socket this process has bound, with how to re-check it. */
  const live = new Set<{ principal: () => Principal; revalidate: () => Promise<void> }>()
  const matches = (principal: Principal, match: SessionMatch) =>
    (match.orgId === undefined || match.orgId === principal.orgId) &&
    (match.userId === undefined || match.userId === principal.userId)
  const revalidate = async (match: SessionMatch = {}) => {
    await Promise.all(
      [...live]
        .filter((entry) => matches(entry.principal(), match))
        .map((entry) => entry.revalidate()),
    )
  }

  // Told by any process — the one that changed someone's access may not hold
  // their sockets.
  const control = noda.runtime
    .subscribe(noda.runtime.topics.sessionControl(), (message) => {
      if (message.t !== 'sessions.revalidate') return
      void revalidate({
        ...(message.orgId !== undefined ? { orgId: message.orgId } : {}),
        ...(message.userId !== undefined ? { userId: message.userId } : {}),
      }).catch((error: unknown) =>
        report('socket.revalidate-failed', 'Revalidating WebSocket sessions failed.', error),
      )
    })
    .catch((error: unknown) => {
      report('socket.control-failed', 'Could not listen for session revalidation.', error)
      return undefined
    })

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
      ...(options.maxFramesInFlight !== undefined
        ? { maxFramesInFlight: options.maxFramesInFlight }
        : {}),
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

    const check = async () => {
      if (socket.readyState !== socket.OPEN) return
      let verdict: boolean | Principal = true
      if (options.validateSession) {
        try {
          verdict = await options.validateSession(session.currentPrincipal)
        } catch (error) {
          // A check that cannot answer ends the session rather than extend it.
          report('socket.validate-failed', 'A WebSocket session could not be validated.', error)
          verdict = false
        }
      }
      if (verdict === false) {
        send({ t: 'error', code: 'unauthorized', message: 'Session ended' })
        socket.close(SESSION_ENDED, 'Session ended')
        return
      }
      await session.revalidate(verdict === true ? undefined : verdict)
    }
    const entry = { principal: () => session.currentPrincipal, revalidate: check }
    live.add(entry)
    const every = options.revalidateEveryMs ?? 60_000
    const timer =
      options.validateSession && every > 0
        ? setInterval(
            () =>
              void check().catch((error: unknown) =>
                report(
                  'socket.revalidate-failed',
                  'Revalidating a WebSocket session failed.',
                  error,
                ),
              ),
            every,
          )
        : undefined
    timer?.unref()
    const end = () => {
      live.delete(entry)
      if (timer) clearInterval(timer)
      session.close()
    }

    socket.on('close', end)
    socket.on('error', (error) => {
      report('socket.failed', 'A WebSocket connection failed.', error)
      end()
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
    revalidate,
    close() {
      void control.then((subscription) => subscription?.close())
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
