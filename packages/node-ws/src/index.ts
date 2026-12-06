export { createNodeMiddleware, sendWebResponse, toWebRequest } from './http'
export type { NodeRequestOptions } from './http'
export { praxemExpress } from './express'
export type { PraxemExpress, PraxemExpressOptions } from './express'

import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import type { AllowedOrigins, Praxem, Principal } from '@praxem/core'
import { createSession, originAllowed, toWireError } from '@praxem/core'
import {
  FrameError,
  MAX_CLIENT_FRAME_BYTES,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  SOCKET_CLOSE,
  decodeClientFrame,
  encodeFrame,
  HANDSHAKE,
  type ClientFrame,
  type ServerFrame,
} from '@praxem/protocol'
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
   *
   * A `token` the client sends in `hello` arrives as `Authorization: Bearer`
   * on that request: the header a browser cannot set on an upgrade, so an app
   * authenticated by bearer tokens needs no second resolver for its sockets.
   */
  principal?: (request: Request) => Principal | Promise<Principal>
  /**
   * Browser origins that may open a socket, overriding the runtime's
   * `allowedOrigins`. A browser sends cookies with a cross-site handshake, so
   * without this check another site could open a socket as the signed-in user.
   */
  allowedOrigins?: AllowedOrigins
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
   * `runtime.revalidateSessions` names this socket. The policy is yours: Praxem
   * does not decide what an expired session is.
   */
  validateSession?: (principal: Principal) => boolean | Principal | Promise<boolean | Principal>
  /** How often to ask `validateSession`. Defaults to a minute; `0` only on demand. */
  revalidateEveryMs?: number
  /**
   * How long a new socket has to send `hello` before it is closed. Defaults to
   * `DEFAULT_HELLO_TIMEOUT_MS`.
   */
  helloTimeoutMs?: number
}

/** See `NodeWebSocketOptions.helloTimeoutMs`. */
export const DEFAULT_HELLO_TIMEOUT_MS = 10_000

/** Which live sockets a revalidation is for. Absent fields match everyone. */
export interface SessionMatch {
  orgId?: string
  userId?: string
}

/** See `NodeWebSocketOptions.maxBufferedBytes`. */
export const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024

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
 * Attach Praxem's socket surface to a Node server.
 *
 * Takes the assembled runtime rather than its pieces, which is what keeps the
 * two doors agreeing: the principal resolver here is the one the HTTP surface
 * uses, so a header that makes a caller anonymous over HTTP makes them
 * anonymous over the socket too. Supplying them separately is how those two
 * quietly diverged.
 */
export function attachNodeSockets(
  praxem: Praxem,
  options: NodeWebSocketOptions = {},
): NodeWebSocketAdapter {
  const path = options.path ?? HANDSHAKE.path
  const resolvePrincipal = options.principal ?? ((request: Request) => praxem.principal(request))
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
    else praxem.log.error(event, message, { error })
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
  const control = praxem.runtime
    .subscribe(praxem.runtime.topics.sessionControl(), (message) => {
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
      praxem.log.warn('socket.overloaded', 'Dropped a WebSocket client that was not keeping up.', {
        reason,
      })
      // A close reason is capped at 123 bytes by the protocol.
      socket.close(SOCKET_CLOSE.overloaded, reason.slice(0, 120))
    }
    const send = (frame: ServerFrame) => {
      if (socket.readyState !== socket.OPEN) return
      if (socket.bufferedAmount > maxBufferedBytes) {
        drop(`more than ${maxBufferedBytes} bytes unsent`)
        return
      }
      socket.send(encodeFrame(frame))
    }

    // Listening from the first byte. A frame that arrived while the principal
    // was still being resolved used to reach no listener at all, and was lost:
    // with a resolver that reads a database, the first joins of a connection
    // silently never became ready.
    const early: string[] = []
    let receive: ((raw: string) => void) | undefined
    let greet: ((raw: string | undefined) => void) | undefined
    const greeting = new Promise<string | undefined>((resolve) => (greet = resolve))
    const helloTimer = setTimeout(
      () => greet?.(undefined),
      options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS,
    )
    helloTimer.unref()
    socket.on('message', (raw: Buffer | string) => {
      const text = raw.toString()
      if (receive) receive(text)
      else if (greet) {
        const first = greet
        greet = undefined
        first(text)
      } else early.push(text)
    })
    socket.once('close', () => greet?.(undefined))

    const first = await greeting
    greet = undefined
    clearTimeout(helloTimer)
    if (socket.readyState !== socket.OPEN) return
    const hello = first === undefined ? undefined : helloOf(first, maxFrameBytes)
    if (!hello) {
      send({ t: 'error', code: 'bad_request', message: 'Expected hello as the first frame' })
      socket.close(SOCKET_CLOSE.incompatible, `Send hello with v ${PROTOCOL_VERSION}`)
      return
    }
    if (hello.v < MIN_PROTOCOL_VERSION || hello.v > PROTOCOL_VERSION) {
      const supported = `${MIN_PROTOCOL_VERSION}-${PROTOCOL_VERSION}`
      send({
        t: 'error',
        code: 'bad_request',
        message: `Protocol version ${hello.v} is not supported; this server speaks ${supported}`,
      })
      socket.close(SOCKET_CLOSE.incompatible, `Supports ${supported}`)
      return
    }

    let principal: Principal
    try {
      // The upgrade as a web Request: same shape the HTTP surface resolves
      // against, so one resolver can answer both without a second signature.
      principal = await resolvePrincipal(withToken(await toWebRequest(request), hello.token))
    } catch (error) {
      report('socket.principal-failed', 'A WebSocket principal could not be resolved.', error)
      send({ t: 'error', code: 'unauthorized', message: 'Rejected' })
      socket.close(SOCKET_CLOSE.unauthorized, 'Rejected')
      return
    }
    // Gone while the principal was resolving: nothing to bind.
    if (socket.readyState !== socket.OPEN) return

    const session = createSession({
      runtime: praxem.runtime,
      threads: praxem.threads,
      principal,
      send,
      ...(options.maxHeldFrames !== undefined ? { maxHeldFrames: options.maxHeldFrames } : {}),
      ...(options.maxFramesInFlight !== undefined
        ? { maxFramesInFlight: options.maxFramesInFlight }
        : {}),
      overloaded: drop,
    })

    const handle = (raw: string) => {
      void (async () => {
        try {
          const frame = decodeClientFrame(raw, { maxBytes: maxFrameBytes })
          // Once per socket: a second hello cannot re-bind a bound session.
          if (frame.t === 'hello') throw new FrameError('hello was already accepted')
          await session.handle(frame)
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
    }
    send({ t: 'welcome', v: PROTOCOL_VERSION })
    // In the order they arrived, then live.
    for (const raw of early.splice(0)) handle(raw)
    receive = handle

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
        socket.close(SOCKET_CLOSE.sessionEnded, 'Session ended')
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
    const origin = { origin: request.headers.origin, host: request.headers.host }
    if (!originAllowed(origin, options.allowedOrigins ?? praxem.allowedOrigins)) {
      // Refused before the handshake: the client sees a failed connection,
      // and no session ever exists to act as the cookie's user.
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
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

/** The client's `hello`, or `undefined` for anything else in its place. */
function helloOf(raw: string, maxBytes: number): Extract<ClientFrame, { t: 'hello' }> | undefined {
  try {
    const frame = decodeClientFrame(raw, { maxBytes })
    return frame.t === 'hello' ? frame : undefined
  } catch {
    return undefined
  }
}

/**
 * The upgrade with `hello`'s token as its `Authorization` header. The token
 * wins over a header the upgrade already carried: it is what the client chose
 * to send for this connection.
 */
function withToken(request: Request, token: string | undefined): Request {
  if (token === undefined) return request
  const headers = new Headers(request.headers)
  headers.set('authorization', `Bearer ${token}`)
  return new Request(request.url, { method: request.method, headers })
}
