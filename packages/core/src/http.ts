import { MAX_CLIENT_FRAME_BYTES, statusForCode } from '@praxem/protocol'
import type { CollectionEntryWire } from '@praxem/protocol'
import { spreadIf } from './optional'
import { originAllowed } from './origin'
import type { AllowedOrigins } from './origin'
import type { Principal } from './context'
import type { Runtime } from './runtime'
import type { ResourceListInput } from './resource'
import type { Change } from './store'
import type { Logger } from './logger'
import { RuntimeError, toEntryWire, toWireError } from './runtime'

/** What an action call reports back about the resources it touched. */
export type WireChange =
  | {
      kind: 'updated'
      resource: { type: string; id: string }
      data: unknown
      version?: string | number
    }
  | { kind: 'deleted'; resource: { type: string; id: string }; version?: string | number }
  /** A per-viewer record changed: read it again, as yourself. */
  | { kind: 'invalidated'; resource: { type: string; id: string } }
  | {
      kind: 'collection'
      collection: string
      /** Present for a mergeable list: apply these rather than reading again. */
      added?: CollectionEntryWire[]
      removed?: { type: string; id: string }[]
    }

/**
 * HTTP retrieves canonical state and runs ordinary request/response actions
 * (brief §11). Live work belongs on the socket. Portable Request/Response only —
 * no framework types leak in (brief §15).
 */
export interface HttpHandlerOptions {
  /** Resolve the caller from the request. Minimal for the spike (brief §22). */
  principal?: (request: Request) => Principal | Promise<Principal>
  /** Path prefix the handler is mounted under, e.g. `/api`. */
  prefix?: string
  /** Observe failures with their stack; the response body stays terse. */
  onError?: (error: unknown, context: { actionId?: string }) => void
  /**
   * Requests this handler works on at once. Past it, a request is answered
   * immediately with 503 `overloaded`, retryable, and a `Retry-After`.
   *
   * Without a ceiling, a process past its capacity accepts everything and
   * gets slower for everyone until callers time out — and a timed-out
   * mutation is one the caller cannot tell happened or not. A deliberate
   * refusal is cheap, says to come back, and leaves nothing ambiguous.
   * Defaults to `DEFAULT_MAX_IN_FLIGHT`; `Infinity` turns it off.
   */
  maxInFlight?: number
  /**
   * Browser origins whose requests may run actions and reads. Defaults to the
   * page's own origin. See `originAllowed`.
   */
  allowedOrigins?: AllowedOrigins
  /**
   * The largest request body read, in bytes. A larger one is refused with 413
   * `too_large` before it is buffered: a body read whole with no ceiling lets
   * one request hold as much memory as it cares to send. Defaults to
   * `DEFAULT_MAX_BODY_BYTES`, the same ceiling as a socket frame, so an input
   * is accepted or refused the same way on either transport.
   */
  maxBodyBytes?: number
  /**
   * More endpoints served beside the actions, by path: under the prefix, such
   * as `/mcp`, or absolute, such as `/.well-known/…`. Each answers its whole
   * request, after the origin check and inside the in-flight ceiling.
   */
  endpoints?: ReadonlyMap<string, (request: Request) => Promise<Response>>
}

/** See `HttpHandlerOptions.maxInFlight`. */
export const DEFAULT_MAX_IN_FLIGHT = 1_024

/** See `HttpHandlerOptions.maxBodyBytes`. */
export const DEFAULT_MAX_BODY_BYTES = MAX_CLIENT_FRAME_BYTES

/** How long an overloaded caller is told to wait. */
const OVERLOADED_RETRY_MS = 1_000

export function createHttpHandler(runtime: Runtime, options: HttpHandlerOptions = {}) {
  const prefix = options.prefix ?? '/api'
  const resolvePrincipal = options.principal ?? (() => ({ orgId: 'default' }))
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT
  const maxBodyBytes = bodyLimitOf(options)
  let inFlight = 0

  return async function handle(request: Request): Promise<Response> {
    // Refused before the body is read or the principal resolved: under
    // overload, the refusal is the one thing that must stay cheap.
    if (inFlight >= maxInFlight) {
      return errorResponse(
        new RuntimeError('overloaded', 'The server is at capacity; try again shortly.', {
          retryable: true,
          retryAfterMs: OVERLOADED_RETRY_MS,
        }),
        runtime.log,
      )
    }
    inFlight++
    try {
      return await serve(request)
    } finally {
      inFlight--
    }
  }

  async function serve(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname

    if (crossSiteWrite(request, options.allowedOrigins)) {
      return errorResponse(crossOrigin(), runtime.log)
    }

    try {
      const endpoint = options.endpoints?.get(path)
      if (endpoint) return await endpoint(request)

      // GET /actions — the manifest a model or a client reads.
      // Filtered by the caller's guards, so it lists only what they may call.
      if (request.method === 'GET' && path === '/actions') {
        return json({
          actions: await runtime.manifest(await resolvePrincipal(request), { remote: true }),
        })
      }

      // POST /actions/:id — invoke.
      if (request.method === 'POST' && path.startsWith('/actions/')) {
        const actionId = decodeURIComponent(path.slice('/actions/'.length))
        const body = await readJson(request, maxBodyBytes)
        const principal = await resolvePrincipal(request)
        const { output, changes, resources, depends } = await runtime.invoke(actionId, body, {
          principal,
          signal: request.signal,
          remote: true,
          // Names one intent, so a retried request replays its first outcome
          // rather than running the work again — and, whether or not it is ever
          // retried, gives the invocation an attempt to be fenced by. A job
          // gets this from its queue; this is where a browser gets it.
          ...spreadIf('requestKey', request.headers.get('idempotency-key')),
          // Sent by a live read, which calls again on every change and reconnect.
          ...(request.headers.get('praxem-read-only') === '1' ? { readOnly: true } : {}),
        })
        // The ChangeSet travels with the response, so a client with no socket
        // still updates its cache; `resources` does the same for reads, which
        // mutate nothing and therefore produce no ChangeSet.
        // `depends` names the topics a computed read is re-run on; see `dependsOn`.
        return json({
          data: output,
          changes: wireChanges(changes),
          resources,
          ...spreadIf('depends', depends),
        })
      }

      // POST /resources/:type/list — uniform search
      if (request.method === 'POST' && path.startsWith('/resources/') && path.endsWith('/list')) {
        const type = decodeURIComponent(path.slice('/resources/'.length, -'/list'.length))
        const body = (await readJson(request, maxBodyBytes)) as ResourceListInput | undefined
        const principal = await resolvePrincipal(request)
        const result = await runtime.list(type, body ?? {}, { principal, signal: request.signal })
        return json(result)
      }

      // POST /resources/:type/resolve — batch by identity
      if (
        request.method === 'POST' &&
        path.startsWith('/resources/') &&
        path.endsWith('/resolve')
      ) {
        const type = decodeURIComponent(path.slice('/resources/'.length, -'/resolve'.length))
        const body = (await readJson(request, maxBodyBytes)) as { ids?: string[] } | undefined
        const principal = await resolvePrincipal(request)
        const result = await runtime.resolve(type, body?.ids ?? [], {
          principal,
          signal: request.signal,
        })
        return json(result)
      }

      return errorResponse(new RuntimeError('not_found', `No route for ${path}`), runtime.log)
    } catch (error) {
      options.onError?.(error, {})
      return errorResponse(error, runtime.log)
    }
  }
}

/**
 * The response Praxem's own routes send for a failure: the status for its code,
 * the same `{ error }` body, and `Retry-After` when the refusal says how long
 * to wait. `praxem.route` answers through this; a host serving routes without
 * `createPraxem` calls it itself, so a refusal reads the same to a client
 * whichever route it came from.
 *
 * An error that is not a `RuntimeError` was not classified, so its text may be
 * a driver's: it is logged to `log` and answered with a generic 500.
 */
export function errorResponse(error: unknown, log: Logger): Response {
  if (!(error instanceof RuntimeError)) {
    log.error('http.unhandled', 'A request failed with an unclassified error.', { error })
    return json({ error: toWireError(error) }, 500)
  }
  return json(
    {
      error: {
        code: error.code,
        message: error.message,
        // What the caller should re-read. Set only when a mutation
        // failed, and also published to the topics so every other open
        // client repairs itself rather than only this one.
        ...spreadIf('invalidate', error.invalidate),
        // Whether a second attempt could go differently. Omitted when the
        // runtime does not know, so a caller reading it absent keeps its
        // own policy rather than inheriting a guess as an answer.
        ...spreadIf('retryable', error.retryable),
        ...spreadIf('retryAfterMs', error.retryAfterMs),
      },
    },
    statusForCode(error.code),
    // The same fact in the form an HTTP client already understands, so a
    // caller that never reads the body still waits the right amount. Whole
    // seconds and at least one, because that is what the header can say —
    // the body keeps the millisecond value for anyone who wants it.
    error.retryAfterMs === undefined
      ? {}
      : { 'retry-after': String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))) },
  )
}

/**
 * Whether a request would run, as whoever its cookies name, on behalf of a page
 * on another site. Only a write can: a GET or HEAD reads, so it never is one.
 */
function crossSiteWrite(request: Request, allowed: AllowedOrigins | undefined): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return false
  return !originAllowed(
    {
      origin: request.headers.get('origin'),
      // A Request built in code, as a test builds one, has no Host header.
      host: request.headers.get('host') ?? new URL(request.url).host,
    },
    allowed,
  )
}

const crossOrigin = () =>
  new RuntimeError('forbidden', 'Requests from this origin are not allowed.')

const bodyTooLarge = (maxBytes: number) =>
  new RuntimeError('too_large', `Request body exceeds ${maxBytes} bytes`)

/**
 * `maxBodyBytes`, defaulted and checked. A limit read from an unset variable
 * is NaN, and every comparison with NaN is false, so it would turn the limit off.
 */
function bodyLimitOf(options: { maxBodyBytes?: number }): number {
  const limit = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  if (!(limit >= 0)) throw new Error('maxBodyBytes must be zero or more.')
  return limit
}

/**
 * A route the host writes, kept to four of the rules Praxem's own routes keep:
 * a write from another site is refused, the principal is resolved before the
 * handler runs, the body is cut off past `maxBodyBytes`, and a failure is
 * reported to `onError` and answered by `errorResponse`. It is not counted
 * toward `maxInFlight`. `praxem.route` is this with the deployment's options.
 */
export function hostRoute(
  runtime: Runtime,
  options: HttpHandlerOptions,
  handler: (request: Request, principal: Principal) => Response | Promise<Response>,
): (input: RouteInput) => Promise<Response> {
  const resolvePrincipal = options.principal ?? (() => ({ orgId: 'default' }))
  const maxBodyBytes = bodyLimitOf(options)

  return async (input) => {
    const request = requestOf(input)
    // Answered before anything is reported, as the handler answers it.
    if (crossSiteWrite(request, options.allowedOrigins)) {
      return errorResponse(crossOrigin(), runtime.log)
    }
    let body: CountedBody | undefined
    try {
      if (declaresTooMany(request, maxBodyBytes)) throw bodyTooLarge(maxBodyBytes)
      // Before the body is wrapped, so a resolver that reads it still can.
      const principal = await resolvePrincipal(request)
      body = countBody(request, maxBodyBytes)
      return await handler(body.request, principal)
    } catch (thrown) {
      // A reader of a cut-off body fails in its own words: `formData()` with a
      // TypeError, or the handler with its own error. The reason is the limit.
      const error = body?.exceeded() ? bodyTooLarge(maxBodyBytes) : thrown
      options.onError?.(error, {})
      return errorResponse(error, runtime.log)
    }
  }
}

/** Whether `Content-Length` declares more than `maxBytes`: an honest oversized request, refused unread. */
function declaresTooMany(request: Request, maxBytes: number): boolean {
  return request.body !== null && Number(request.headers.get('content-length')) > maxBytes
}

interface CountedBody {
  request: Request
  /** Whether more than the limit arrived, which errored the body. */
  exceeded: () => boolean
}

/**
 * The request with a body that errors once more than `maxBytes` arrive. For a
 * chunked request, or one whose `Content-Length` lied, which `declaresTooMany`
 * can't catch.
 */
function countBody(request: Request, maxBytes: number): CountedBody {
  let exceeded = false
  if (!request.body) return { request, exceeded: () => exceeded }
  let size = 0
  const counted = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength
        if (size > maxBytes) {
          exceeded = true
          controller.error(bodyTooLarge(maxBytes))
          return
        }
        controller.enqueue(chunk)
      },
    }),
  )
  // Built from its parts, not `new Request(request, …)`: a host's own request
  // class, such as srvx's, isn't one undici can copy. `duplex` is required by
  // Node for a streamed body, and missing from the DOM types.
  const init: RequestInit & { duplex: 'half' } = {
    method: request.method,
    headers: request.headers,
    signal: request.signal,
    body: counted,
    duplex: 'half',
  }
  return { request: new Request(request.url, init), exceeded: () => exceeded }
}

/** Resource changes in wire form; collection invalidations keep their name. */
function wireChanges(changes: Change[]): WireChange[] {
  return changes.map((change) =>
    change.kind === 'collection'
      ? {
          kind: 'collection',
          collection: change.collection,
          ...spreadIf('added', change.added?.map(toEntryWire)),
          ...spreadIf('removed', change.removed),
        }
      : change.kind === 'deleted'
        ? {
            kind: 'deleted',
            resource: change.ref,
            ...spreadIf('version', change.version),
          }
        : change.kind === 'invalidated'
          ? { kind: 'invalidated', resource: change.ref }
          : {
              kind: 'updated',
              resource: change.ref,
              data: change.data,
              ...spreadIf('version', change.version),
            },
  )
}

async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const text = await readText(request, maxBytes)
  if (!text) return undefined
  try {
    const value: unknown = JSON.parse(text)
    // `null` on the wire means "no input" — an optional schema accepts
    // undefined but rejects null, so normalize it here.
    return value === null ? undefined : value
  } catch {
    throw new RuntimeError('bad_request', 'Invalid JSON body')
  }
}

/** The body as text, refusing past `maxBytes`. */
async function readText(request: Request, maxBytes: number): Promise<string> {
  if (declaresTooMany(request, maxBytes)) throw bodyTooLarge(maxBytes)
  const body = countBody(request, maxBytes)
  try {
    return await body.request.text()
  } catch (error) {
    throw body.exceeded() ? bodyTooLarge(maxBytes) : error
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/**
 * Handlers a host mounts in its own route file.
 *
 * Hosts disagree about what they hand a route: TanStack Start passes
 * `{ request }`, Next and Hono pass the `Request` itself. Accepting either means
 * the same export drops into any of them without a wrapper:
 *
 * ```ts
 * // TanStack Start — src/routes/api.$.ts
 * export const Route = createFileRoute('/api/$')({
 *   server: { handlers: praxem },
 * })
 *
 * // Next — app/api/[...praxem]/route.ts
 * export const { GET, POST } = praxem
 *
 * // Hono
 * app.all('/api/*', (c) => praxem.handler(c.req.raw))
 * ```
 *
 * A bundler plugin is not required for any of this — Praxem is a function that
 * takes a `Request` and returns a `Response`, and mounting it is the host's job.
 */
export interface RouteHandlers {
  GET: (input: RouteInput) => Promise<Response>
  POST: (input: RouteInput) => Promise<Response>
  /** The same dispatcher, for hosts that route by pattern rather than method. */
  handler: (request: Request) => Promise<Response>
}

export type RouteInput = Request | { request: Request }

export function createRouteHandlers(
  runtime: Runtime,
  options: HttpHandlerOptions = {},
): RouteHandlers {
  const handler = createHttpHandler(runtime, options)
  const dispatch = (input: RouteInput) => handler(requestOf(input))

  return { GET: dispatch, POST: dispatch, handler }
}

function requestOf(input: RouteInput): Request {
  return input instanceof Request ? input : input.request
}
