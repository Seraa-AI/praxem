import { statusForCode } from '@noda/protocol'
import type { Principal } from './context'
import type { Runtime } from './runtime'
import { RuntimeError } from './runtime'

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
}

export function createHttpHandler(runtime: Runtime, options: HttpHandlerOptions = {}) {
  const prefix = options.prefix ?? '/api'
  const resolvePrincipal = options.principal ?? (() => ({ orgId: 'default' }))

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname

    try {
      // GET /actions — the manifest a model or a client reads.
      if (request.method === 'GET' && path === '/actions') {
        return json({ actions: runtime.manifest() })
      }

      // POST /actions/:id — invoke.
      if (request.method === 'POST' && path.startsWith('/actions/')) {
        const actionId = decodeURIComponent(path.slice('/actions/'.length))
        const body = await readJson(request)
        const principal = await resolvePrincipal(request)
        const { output } = await runtime.invoke(actionId, body, {
          principal,
          signal: request.signal,
        })
        return json({ data: output })
      }

      return json({ error: { code: 'not_found', message: `No route for ${path}` } }, 404)
    } catch (error) {
      options.onError?.(error, {})
      if (error instanceof RuntimeError) {
        return json(
          { error: { code: error.code, message: error.message } },
          statusForCode(error.code),
        )
      }
      const message = error instanceof Error ? error.message : String(error)
      return json({ error: { code: 'internal', message } }, 500)
    }
  }
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text()
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new RuntimeError('bad_request', 'Invalid JSON body')
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}
