import type {
  ActionManifestEntry,
  ReadDependency,
  ResourceEnvelope,
  WireChange,
} from '@praxem/core'
import { spreadIf } from '@praxem/core'
import type { ClientFrame, ServerFrame, Topic, WireError } from '@praxem/protocol'
import { PROTOCOL_VERSION, SOCKET_CLOSE, decodeServerFrame, encodeFrame } from '@praxem/protocol'

/** HTTP carries canonical reads and ordinary action calls (brief §11). */
export interface HttpTransport {
  call(
    actionId: string,
    input?: unknown,
    options?: {
      signal?: AbortSignal
      requestKey?: string
      /**
       * Ask the server to refuse anything but a read, with the
       * `praxem-read-only: 1` header; see `InvokeOptions.readOnly`. A transport
       * of your own must send it, or a mutation passed to `useRead` runs.
       */
      readOnly?: boolean
    },
  ): Promise<ActionResponse>
  /** Uniform discovery: `list` searches a type, `resolve` fetches by identity. */
  discover(
    type: string,
    operation: 'list' | 'resolve',
    body: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<DiscoveryResponse>
  /**
   * The actions this caller may invoke, as the server's guards answer it.
   * Optional, so a transport written before it existed still type-checks;
   * `client.manifest()` says plainly when it is missing.
   */
  manifest?(options?: { signal?: AbortSignal }): Promise<ActionManifestEntry[]>
}

export interface DiscoveryResponse {
  items: unknown[]
  nextCursor?: string
  resources?: ResourceEnvelope[]
}

/** An action's result, the changes it produced, and the resources it returned. */
export interface ActionResponse {
  data: unknown
  changes?: WireChange[]
  resources?: ResourceEnvelope[]
  /** What a read with `dependsOn` is computed from, as topics to join. */
  depends?: ReadDependency[]
}

export interface HttpTransportOptions {
  /**
   * Sent on every request. One named here wins over `token`'s, whatever its
   * case: `Authorization` replaces the bearer header rather than joining it.
   */
  headers?: Record<string, string> | (() => Record<string, string>)
  fetch?: typeof globalThis.fetch
  /**
   * The credential for each request, sent as `Authorization: Bearer <token>`:
   * the same supplier the socket takes, so one function signs both.
   *
   * Asked on every request, so an access token refreshed between calls is the
   * one sent. `undefined` sends none, for a guest. One that throws fails the
   * request as `unauthorized` without sending it.
   */
  token?: TokenSupplier
  /**
   * Whether the browser sends cookies with each request, as `fetch` takes it:
   * `'include'` for an API on another origin that authenticates by cookie,
   * `'omit'` for none, `'same-origin'` for fetch's own default. Sent only when
   * set, so a `fetch` of your own that sets it keeps working.
   */
  credentials?: RequestInit['credentials']
}

/**
 * Supplies the credential a transport sends: asked on every request or
 * connect, so a refreshed token is the one sent. `undefined` sends none.
 */
export type TokenSupplier = () => string | undefined | Promise<string | undefined>

export function httpTransport(baseUrl: string, options: HttpTransportOptions = {}): HttpTransport {
  const doFetch = options.fetch ?? globalThis.fetch
  const credentials = spreadIf('credentials', options.credentials)
  /** What a request carries: its own headers, then the token's, then the caller's. */
  const headers = async (base: Record<string, string> = {}): Promise<Record<string, string>> => {
    let token: string | undefined
    try {
      token = await options.token?.()
    } catch (error) {
      throw new ActionCallError(
        'unauthorized',
        `The HTTP transport's token supplier failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    // A `Headers` rather than a record, so a caller's `Authorization` replaces
    // the bearer header whatever its case, instead of being joined to it.
    const sent = new Headers(base)
    if (token) sent.set('authorization', `Bearer ${token}`)
    const own = typeof options.headers === 'function' ? options.headers() : (options.headers ?? {})
    for (const [name, value] of Object.entries(own)) sent.set(name, value)
    // Handed on as a plain record, so a `fetch` of your own that spreads
    // `init.headers` to add one keeps the rest; spreading a `Headers` copies nothing.
    return Object.fromEntries(sent)
  }

  return {
    async call(actionId, input, callOptions = {}) {
      const response = await doFetch(`${baseUrl}/actions/${encodeURIComponent(actionId)}`, {
        method: 'POST',
        headers: await headers({
          'content-type': 'application/json',
          // The name a client gives one intent. The runtime claims it, which is
          // what gives a browser's call the same attempt identity a queued job
          // has had all along — a lease, a fence, and an id in the logs.
          ...spreadIf('idempotency-key', callOptions.requestKey),
          ...(callOptions.readOnly ? { 'praxem-read-only': '1' } : {}),
        }),
        ...credentials,
        // No input, no body. The server reads an empty body exactly as it reads
        // `null`, and a strict JSON body parser in front of it (Express's
        // `express.json()`, Nest's default) refuses a top-level `null` before
        // Praxem ever sees the request. An empty body is skipped instead.
        ...(input === undefined || input === null ? {} : { body: JSON.stringify(input) }),
        ...spreadIf('signal', callOptions.signal),
      })
      const body = (await response.json()) as {
        data?: unknown
        changes?: WireChange[]
        resources?: ResourceEnvelope[]
        depends?: unknown
        error?: {
          code: string
          message: string
          invalidate?: WireError['invalidate']
          retryable?: boolean
          retryAfterMs?: number
        }
      }
      if (body.error) {
        throw new ActionCallError(body.error.code, body.error.message, body.error.invalidate, {
          ...spreadIf('retryable', body.error.retryable),
          ...spreadIf('retryAfterMs', body.error.retryAfterMs),
        })
      }
      if (!response.ok) throw new ActionCallError('internal', `Request failed (${response.status})`)
      return {
        data: body.data,
        ...spreadIf('changes', body.changes),
        ...spreadIf('resources', body.resources),
        ...spreadIf('depends', dependenciesIn(body.depends)),
      }
    },

    async manifest(callOptions = {}) {
      const response = await doFetch(`${baseUrl}/actions`, {
        headers: await headers(),
        ...credentials,
        ...spreadIf('signal', callOptions.signal),
      })
      if (!response.ok) {
        throw new ActionCallError('internal', `Reading the manifest failed (${response.status})`)
      }
      const body: unknown = await response.json()
      if (!isManifest(body)) throw new ActionCallError('internal', 'The manifest is malformed')
      return body.actions
    },

    async discover(type, operation, body, callOptions = {}) {
      const response = await doFetch(
        `${baseUrl}/resources/${encodeURIComponent(type)}/${operation}`,
        {
          method: 'POST',
          headers: await headers({ 'content-type': 'application/json' }),
          ...credentials,
          body: JSON.stringify(body ?? {}),
          ...spreadIf('signal', callOptions.signal),
        },
      )
      const result = (await response.json()) as DiscoveryResponse & {
        error?: {
          code: string
          message: string
          invalidate?: WireError['invalidate']
          retryable?: boolean
          retryAfterMs?: number
        }
      }
      if (result.error) {
        throw new ActionCallError(
          result.error.code,
          result.error.message,
          result.error.invalidate,
          {
            ...spreadIf('retryable', result.error.retryable),
            ...spreadIf('retryAfterMs', result.error.retryAfterMs),
          },
        )
      }
      return result
    },
  }
}

/**
 * A response that came back after `client.reset()`.
 *
 * It describes the previous principal's data, so it is neither written to the
 * cache nor handed to the caller: a view awaiting it after a sign-out would
 * otherwise show what it should no longer see. For a mutation, the server may
 * have done the work, as the previous principal.
 */
export class ClientResetError extends Error {
  constructor(what: string) {
    super(
      `The client was reset while ${what} was in flight; its result belongs to the previous principal.`,
    )
    this.name = 'ClientResetError'
  }
}

export class ActionCallError extends Error {
  /**
   * What the server says to stop trusting.
   *
   * Set when a *mutating* action failed: the caller cannot know how far it got,
   * so rather than guessing it re-reads what was touched. The same refs go out
   * on their topics, so a client watching them repairs itself without this —
   * this is for the caller that has not joined anything.
   */
  readonly invalidate?: WireError['invalidate']

  /**
   * Whether calling the same thing again could go differently.
   *
   * `false` is the server saying the request itself is the problem, so a caller
   * with a retry loop should stop rather than spend it. `undefined` means the
   * server did not say, which is the only honest answer for a domain failure —
   * and the case where the caller's own judgement is still the best available.
   */
  readonly retryable?: boolean

  /**
   * How long to wait before trying the same call again, when the server said.
   *
   * Present only with `retryable: true`, and an upper bound rather than a
   * promise. A caller with a backoff loop should prefer it to its own schedule:
   * the server knows why it refused and this one does not.
   */
  readonly retryAfterMs?: number

  constructor(
    readonly code: string,
    message: string,
    invalidate?: WireError['invalidate'],
    options: { retryable?: boolean; retryAfterMs?: number } = {},
  ) {
    super(message)
    this.name = 'ActionCallError'
    if (invalidate) this.invalidate = invalidate
    if (options.retryable !== undefined) this.retryable = options.retryable
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs
  }
}

/**
 * WebSocket carries live work: topic membership, thread streaming, resource
 * updates and cancellation (brief §11). One socket, many topics (brief §12).
 */
export interface RealtimeTransport {
  send(frame: ClientFrame): void
  onFrame(handler: (frame: ServerFrame) => void): () => void
  onStatus(handler: (status: RealtimeStatus) => void): () => void
  readonly status: RealtimeStatus
  connect(): void
  /**
   * Drop the current socket and open a fresh one now.
   *
   * A socket session is authenticated when it connects, so after the principal
   * changes the old one still speaks for the previous user. Frames it had
   * queued are discarded rather than sent under the new identity, and nothing
   * the old socket receives after this is delivered. Optional: a transport
   * without it leaves reconnection to the host.
   */
  reconnect?(): void
  close(): void
}

/**
 * Where the socket stands.
 *
 * `open` means the server accepted `hello`, not only that a connection exists.
 * `unauthorized` and `incompatible` are refusals, and the transport stops
 * there: reconnecting cannot help until the user signs in again or the page
 * loads newer code. `reconnect()` tries again when the app knows something
 * changed.
 */
export type RealtimeStatus =
  'idle' | 'connecting' | 'open' | 'closed' | 'unauthorized' | 'incompatible'

/**
 * The part of a WebSocket this transport uses. The browser's `WebSocket` fits,
 * and so does any implementation with the same four handlers and two methods,
 * which is what lets Node and tests supply their own.
 */
export interface WebSocketLike {
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  onerror: ((event: Event) => void) | null
  send(data: string): void
  close(): void
}

export type WebSocketConstructor = new (url: string) => WebSocketLike

export interface WebSocketTransportOptions {
  /** Injected so Node and browser both work, and tests can fake it. */
  WebSocketImpl?: WebSocketConstructor
  /** Backoff for reconnects, in ms. */
  retryDelays?: number[]
  /**
   * Frames that may wait for the socket to open. Past this, `send` throws
   * rather than queue without bound for a connection that may not return.
   * Defaults to `DEFAULT_MAX_PENDING_FRAMES`.
   */
  maxPendingFrames?: number
  /** A server frame that failed validation and was dropped. */
  onError?: (error: Error) => void
  /**
   * The credential for each connection, sent in `hello`. The server reads it
   * as `Authorization: Bearer <token>`, which a browser cannot set on a
   * WebSocket itself.
   *
   * Asked on every connect, so a reconnect after the session ended (an
   * expired access token) carries a fresh one. Leave it out when cookies
   * authenticate the socket. A function that throws is treated as no
   * credential the server will accept: the transport stops as `unauthorized`.
   */
  token?: TokenSupplier
}

/** See `WebSocketTransportOptions.maxPendingFrames`. */
export const DEFAULT_MAX_PENDING_FRAMES = 1_000

export function websocketTransport(
  url: string,
  options: WebSocketTransportOptions = {},
): RealtimeTransport {
  const Impl: WebSocketConstructor = options.WebSocketImpl ?? globalThis.WebSocket
  const retryDelays = options.retryDelays ?? [250, 500, 1000, 2000, 5000]
  const frameHandlers = new Set<(frame: ServerFrame) => void>()
  const statusHandlers = new Set<(status: RealtimeStatus) => void>()
  /** Frames sent while the socket was down; flushed on open. */
  const pending: ClientFrame[] = []

  let socket: WebSocketLike | undefined
  let status: RealtimeStatus = 'idle'
  let attempt = 0
  let closedByUser = false
  /** Refused by the server, or by `token`: no reconnect until `reconnect()`. */
  let refused = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const setStatus = (next: RealtimeStatus) => {
    status = next
    for (const handler of statusHandlers) handler(next)
  }

  const connect = () => {
    if (socket || closedByUser || refused) return
    setStatus('connecting')
    const next = new Impl(url)
    socket = next

    next.onopen = () => {
      void (async () => {
        let token: string | undefined
        try {
          token = await options.token?.()
        } catch (error) {
          options.onError?.(error instanceof Error ? error : new Error(String(error)))
          refuse(next, 'unauthorized')
          return
        }
        // Replaced or closed while the token was being fetched.
        if (socket !== next) return
        // Only `hello` until the server answers; queued frames wait for
        // `welcome`, so none is read before the session is bound.
        next.send(encodeFrame({ t: 'hello', v: PROTOCOL_VERSION, ...(token ? { token } : {}) }))
      })()
    }
    next.onmessage = (event: MessageEvent) => {
      let frame: ServerFrame
      try {
        frame = decodeServerFrame(String(event.data))
      } catch (error) {
        // One bad frame is dropped, not fatal: throwing here would escape into
        // the socket's event loop with nowhere to report it.
        options.onError?.(error instanceof Error ? error : new Error(String(error)))
        return
      }
      if (frame.t === 'welcome') {
        // Accepted, not merely connected: only now does a reconnect count as
        // having worked, and only now may the queued frames go.
        attempt = 0
        setStatus('open')
        while (pending.length) {
          const queued = pending.shift()
          if (queued) next.send(encodeFrame(queued))
        }
        return
      }
      for (const handler of [...frameHandlers]) handler(frame)
    }
    next.onclose = (event: CloseEvent) => {
      if (socket !== next) return
      socket = undefined
      if (event.code === SOCKET_CLOSE.unauthorized) return refuse(next, 'unauthorized')
      if (event.code === SOCKET_CLOSE.incompatible) return refuse(next, 'incompatible')
      setStatus('closed')
      if (closedByUser) return
      const delay = retryDelays[Math.min(attempt++, retryDelays.length - 1)] ?? 5000
      timer = setTimeout(connect, delay)
    }
    next.onerror = () => next.close()
  }

  /** Stop for good: retrying a refusal would only be refused again. */
  const refuse = (which: WebSocketLike, reason: 'unauthorized' | 'incompatible') => {
    if (socket === which) {
      socket = undefined
      which.onclose = null
      which.close()
    }
    refused = true
    setStatus(reason)
  }

  return {
    get status() {
      return status
    },
    connect,
    send(frame) {
      if (socket && status === 'open') socket.send(encodeFrame(frame))
      else {
        const limit = options.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES
        if (pending.length >= limit) {
          throw new Error(
            `${limit} frames are already waiting for the connection; refusing another ` +
              'rather than queueing without bound.',
          )
        }
        pending.push(frame)
        connect()
      }
    },
    onFrame(handler) {
      frameHandlers.add(handler)
      return () => frameHandlers.delete(handler)
    },
    onStatus(handler) {
      statusHandlers.add(handler)
      return () => statusHandlers.delete(handler)
    },
    reconnect() {
      if (closedByUser) return
      // The app knows something changed — signed in again, say — so a
      // refusal is worth asking again.
      refused = false
      if (timer) clearTimeout(timer)
      const previous = socket
      socket = undefined
      pending.length = 0
      if (previous) {
        // Detached before closing, so a late frame or the close event from the
        // old session cannot reach a handler or schedule a second connect.
        previous.onmessage = null
        previous.onclose = null
        previous.onerror = null
        previous.close()
      }
      attempt = 0
      setStatus('closed')
      connect()
    },
    close() {
      closedByUser = true
      if (timer) clearTimeout(timer)
      socket?.close()
      socket = undefined
      setStatus('closed')
    },
  }
}

/** Reference-counted topic membership so N consumers cause one join (brief §12). */
export class TopicManager {
  private readonly counts = new Map<Topic, number>()
  private readonly cursors = new Map<Topic, string>()
  /** Joins sent and not yet acknowledged, each with how to say it settled. */
  private readonly pending = new Map<Topic, { settled: Promise<void>; settle: () => void }>()

  constructor(
    private readonly transport: RealtimeTransport,
    /** Told of every join as it is sent, so a caller can mark what replays next. */
    private readonly onJoin?: (topic: Topic) => void,
  ) {}

  /**
   * Membership is state, not a message queue. While the socket is down a join
   * or leave only changes the count: `rejoinAll` on open sends what is wanted
   * then. Queuing the frame as well would send every join made while offline
   * twice — once from the queue and once from the rejoin.
   */
  join(topic: Topic): () => void {
    const count = this.counts.get(topic) ?? 0
    this.counts.set(topic, count + 1)
    if (count === 0) {
      if (this.transport.status === 'open') this.sendJoin(topic)
      else this.transport.connect()
    }
    return () => this.leave(topic)
  }

  private leave(topic: Topic): void {
    const count = (this.counts.get(topic) ?? 1) - 1
    if (count > 0) {
      this.counts.set(topic, count)
      return
    }
    this.counts.delete(topic)
    // A fresh socket has no memberships, so there is nothing to leave on one.
    if (this.transport.status === 'open') this.transport.send({ t: 'topic.leave', topic })
  }

  private sendJoin(topic: Topic): void {
    this.onJoin?.(topic)
    if (!this.pending.has(topic)) {
      let settle = () => {}
      const settled = new Promise<void>((resolve) => (settle = resolve))
      this.pending.set(topic, { settled, settle })
    }
    const cursor = this.cursors.get(topic)
    this.transport.send({ t: 'topic.join', topic, ...(cursor ? { cursor } : {}) })
  }

  /**
   * The topic's join was acknowledged (`topic.ready`) or refused, or the
   * socket it was sent on is gone. Whatever waited on it may proceed.
   */
  settle(topic?: Topic): void {
    const topics = topic === undefined ? [...this.pending.keys()] : [topic]
    for (const each of topics) {
      this.pending.get(each)?.settle()
      this.pending.delete(each)
    }
  }

  /**
   * A promise for a join in flight for `topic` to settle, within `timeoutMs`
   * so a lost acknowledgement delays a read rather than stalling it — or
   * `undefined` when there is none, so a caller with nothing to wait for does
   * not wait a tick for nothing.
   */
  whenJoined(topic: Topic, timeoutMs = 3_000): Promise<void> | undefined {
    const join = this.pending.get(topic)
    if (!join) return undefined
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      void join.settled.then(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  /** Remember how far a topic has been consumed, so a reconnect resumes there. */
  rememberCursor(topic: Topic, cursor: string): void {
    this.cursors.set(topic, cursor)
  }

  /**
   * Forget how far every topic was consumed. After a change of principal the
   * old cursors describe someone else's threads.
   */
  forgetCursors(): void {
    this.cursors.clear()
  }

  /** Re-join everything after a reconnect, resuming from the last cursor. */
  rejoinAll(): void {
    for (const topic of this.counts.keys()) this.sendJoin(topic)
  }

  get topics(): Topic[] {
    return [...this.counts.keys()]
  }
}

/**
 * `depends` as the server sent it, keeping only entries of the right shape:
 * each names a topic this client will join.
 */
function dependenciesIn(value: unknown): ReadDependency[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((entry: unknown): ReadDependency[] => {
    if (typeof entry !== 'object' || entry === null || !('topic' in entry)) return []
    const { topic } = entry
    if (typeof topic !== 'string') return []
    if ('type' in entry && typeof entry.type === 'string') return [{ topic, type: entry.type }]
    if ('collection' in entry && typeof entry.collection === 'string') {
      return [{ topic, collection: entry.collection }]
    }
    return []
  })
}

function isManifest(value: unknown): value is { actions: ActionManifestEntry[] } {
  if (typeof value !== 'object' || value === null || !('actions' in value)) return false
  const actions = value.actions
  return (
    Array.isArray(actions) &&
    actions.every(
      (entry: unknown) =>
        typeof entry === 'object' &&
        entry !== null &&
        'id' in entry &&
        typeof entry.id === 'string' &&
        'effect' in entry &&
        typeof entry.effect === 'string',
    )
  )
}
