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
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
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

    // GETs read only the manifest.
    if (!sentFromAllowedOrigin(request, options.allowedOrigins)) {
      return errorResponse(crossOrigin(), runtime.log)
    }

    try {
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
        const { output, changes, resources } = await runtime.invoke(actionId, body, {
          principal,
          signal: request.signal,
          remote: true,
          // Names one intent, so a retried request replays its first outcome
          // rather than running the work again — and, whether or not it is ever
          // retried, gives the invocation an attempt to be fenced by. A job
          // gets this from its queue; this is where a browser gets it.
          ...spreadIf('requestKey', request.headers.get('idempotency-key')),
        })
        // The ChangeSet travels with the response, so a client with no socket
        // still updates its cache; `resources` does the same for reads, which
        // mutate nothing and therefore produce no ChangeSet.
        return json({ data: output, changes: wireChanges(changes), resources })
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
 * Whether a request that writes may run as whoever its cookies name. A page on
 * another site must not be able to send one; a GET or HEAD only reads.
 */
function sentFromAllowedOrigin(request: Request, allowed: AllowedOrigins | undefined): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return true
  return originAllowed(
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

/** What a host route gets besides the request: who is calling. */
export interface HostRouteOptions {
  principal: (request: Request) => Principal | Promise<Principal>
  onError?: HttpHandlerOptions['onError']
  allowedOrigins?: AllowedOrigins
  /** The largest body the route may read. */
  maxBodyBytes: number
}

/**
 * A route the host writes, held to the rules Praxem's own routes keep: the
 * origin check, a body ceiling counted while the body is read, the principal
 * resolved before the handler runs, and failures reported to `onError` and
 * answered by `errorResponse`. `praxem.route` is this with the deployment's
 * options filled in.
 */
export function hostRoute(
  runtime: Runtime,
  options: HostRouteOptions,
  handler: (request: Request, principal: Principal) => Response | Promise<Response>,
): (input: RouteInput) => Promise<Response> {
  return async (input) => {
    const request = input instanceof Request ? input : input.request
    const limited = limitBody(request, options.maxBodyBytes)
    try {
      if (!sentFromAllowedOrigin(request, options.allowedOrigins)) throw crossOrigin()
      if (limited.declaredTooLarge) throw bodyTooLarge(options.maxBodyBytes)
      return await handler(limited.request, await options.principal(request))
    } catch (thrown) {
      // Whatever read the body failed in its own words, `formData()` with a
      // TypeError; the reason it failed is that the body was cut off here.
      const error = limited.exceeded() ? bodyTooLarge(options.maxBodyBytes) : thrown
      options.onError?.(error, {})
      return errorResponse(error, runtime.log)
    }
  }
}

/**
 * The request with its body cut off past `maxBytes`. `Content-Length` refuses
 * an honest oversized request before anything is read; counting refuses a
 * chunked one, or one whose header lied, once it passes the limit.
 */
function limitBody(
  request: Request,
  maxBytes: number,
): { request: Request; declaredTooLarge: boolean; exceeded: () => boolean } {
  const declaredTooLarge = Number(request.headers.get('content-length')) > maxBytes
  let exceeded = false
  if (!request.body || declaredTooLarge) {
    return { request, declaredTooLarge, exceeded: () => exceeded }
  }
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
  // `duplex` is required by Node for a streamed body, and missing from the DOM types.
  const init: RequestInit & { duplex: 'half' } = { body: counted, duplex: 'half' }
  return { request: new Request(request, init), declaredTooLarge, exceeded: () => exceeded }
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

/**
 * The body as text, refusing past `maxBytes`. `Content-Length` refuses an
 * honest oversized request without reading it; counting while reading refuses
 * a chunked one, or one whose header lied, as soon as it passes the limit.
 */
async function readText(request: Request, maxBytes: number): Promise<string> {
  const tooLarge = () => bodyTooLarge(maxBytes)
  const declared = Number(request.headers.get('content-length'))
  if (declared > maxBytes) throw tooLarge()
  if (!request.body) return ''

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw tooLarge()
    }
    chunks.push(value)
  }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(body)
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
  const dispatch = (input: RouteInput) => handler(input instanceof Request ? input : input.request)

  return { GET: dispatch, POST: dispatch, handler }
}
