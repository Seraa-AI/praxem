/**
 * Which browser origins may call this runtime.
 *
 * A list of origins (`'https://app.example.com'`), `'*'` for any, or a
 * function deciding per origin. Leaving it out allows only the page's own
 * origin.
 */
export type AllowedOrigins = '*' | readonly string[] | ((origin: string) => boolean)

/** The two headers an origin check reads, from whatever request shape a host has. */
export interface OriginHeaders {
  origin: string | null | undefined
  host: string | null | undefined
}

/**
 * Whether a request may act as whoever its cookies say.
 *
 * Browsers attach cookies to cross-site WebSocket handshakes and form POSTs,
 * so with cookie auth a page on another site could otherwise open a socket or
 * run an action as the signed-in user. Browsers always send `Origin` on both,
 * so a request without one is not a browser acting for another site, and
 * passes: a server, a script, a test.
 *
 * Same-origin compares the `Origin` host with `Host`. Behind a proxy that
 * rewrites `Host`, list the public origin in `allowed`.
 */
export function originAllowed(headers: OriginHeaders, allowed?: AllowedOrigins): boolean {
  const origin = headers.origin
  if (!origin) return true
  if (allowed === '*') return true
  if (typeof allowed === 'function') return allowed(origin)

  const normalized = normalize(origin)
  // `Origin: null` (sandboxed frames, file pages) names no site to compare.
  if (normalized === undefined) return false
  if (allowed?.some((entry) => normalize(entry) === normalized)) return true
  return headers.host != null && new URL(normalized).host === headers.host.toLowerCase()
}

function normalize(origin: string): string | undefined {
  try {
    const url = new URL(origin)
    return url.origin === 'null' ? undefined : url.origin
  } catch {
    return undefined
  }
}
