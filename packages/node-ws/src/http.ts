import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * Node's HTTP objects are not the web's, so a host built on Express, Connect,
 * Nest, Fastify or Vite needs a bridge. Praxem's own handler stays portable —
 * `Request` in, `Response` out — and this converts at the edge.
 *
 * Written once here rather than in each host, because the details that bite
 * (a stripped mount path, an array header, a body that must be consumed before
 * the request is built) are the same every time.
 */

export interface NodeRequestOptions {
  /**
   * Path the handler is mounted under. Connect-style middleware strips the
   * mount path from `req.url`, so it has to be put back or every request looks
   * like it arrived at the root.
   *
   * Note this is the mirror image of `HttpHandlerOptions.prefix`, which STRIPS
   * the mount path before matching. The same word, opposite directions, and
   * the defaults differ for that reason: nothing has been stripped until a host
   * mounts something, so the default here is `''` rather than `/api`. Pass the
   * same value to both — `createNodeMiddleware(praxem.handler, { prefix: '/api' })`
   * against `createPraxem({ prefix: '/api' })` — and they compose.
   */
  prefix?: string
}

export async function toWebRequest(
  incoming: IncomingMessage,
  options: NodeRequestOptions = {},
): Promise<Request> {
  const path = `${options.prefix ?? ''}${incoming.url ?? '/'}`
  const host = incoming.headers.host ?? 'localhost'
  const protocol = 'encrypted' in incoming.socket ? 'https' : 'http'
  const url = new URL(path, `${protocol}://${host}`)

  const headers = new Headers()
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (typeof value === 'string') headers.set(key, value)
    else if (Array.isArray(value)) for (const entry of value) headers.append(key, entry)
  }

  const method = incoming.method ?? 'GET'
  if (method === 'GET' || method === 'HEAD') return new Request(url, { method, headers })

  // A body parser that ran first (Express's `express.json()`, Nest's default)
  // has already drained the stream and left the result on `req.body`. Reading
  // the stream again would hand Praxem an empty body, which surfaces as a
  // validation error about input nobody sent.
  if (incoming.readableEnded && 'body' in incoming) {
    return new Request(url, { method, headers, body: parsedBody(incoming.body, headers) })
  }

  const chunks: Buffer[] = []
  for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
  return new Request(url, { method, headers, body: Buffer.concat(chunks) })
}

/** A body some earlier middleware parsed, back into bytes Praxem can read. */
function parsedBody(body: unknown, headers: Headers): Uint8Array<ArrayBuffer> | string {
  if (Buffer.isBuffer(body)) return new Uint8Array(body)
  if (typeof body === 'string') return body
  // Parsed from JSON, so it goes back as JSON: the content length the client
  // sent no longer describes it.
  headers.delete('content-length')
  headers.set('content-type', 'application/json')
  return JSON.stringify(body ?? null)
}

export async function sendWebResponse(outgoing: ServerResponse, response: Response): Promise<void> {
  outgoing.statusCode = response.status
  response.headers.forEach((value, key) => outgoing.setHeader(key, value))
  outgoing.end(Buffer.from(await response.arrayBuffer()))
}

/**
 * Connect-style middleware over a portable handler, for any Node host.
 *
 * ```ts
 * // Express or Nest
 * app.use('/api', createNodeMiddleware(praxem.handler, { prefix: '/api' }))
 * ```
 */
export function createNodeMiddleware(
  handler: (request: Request) => Promise<Response>,
  options: NodeRequestOptions = {},
) {
  return (
    incoming: IncomingMessage,
    outgoing: ServerResponse,
    next?: (error?: unknown) => void,
  ): void => {
    void (async () => {
      try {
        await sendWebResponse(outgoing, await handler(await toWebRequest(incoming, options)))
      } catch (error) {
        // Hand the failure back to the host rather than deciding how to render
        // it: an error page belongs to the application, not to Praxem.
        if (next) next(error)
        else {
          outgoing.statusCode = 500
          outgoing.end()
        }
      }
    })()
  }
}
