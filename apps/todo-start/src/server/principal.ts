import type { Principal } from '@praxem/core'

/**
 * Minimal principal for the spike — a real app resolves this through a session
 * binding (see docs/ideas/auth-ideas.md).
 *
 * A request may opt out of being signed in with `x-praxem-anonymous: 1`, which is
 * how the app-wide session rule and its `session` exemption can be exercised
 * without building a login flow:
 *
 *     curl -X POST .../actions/session.whoami   -H 'x-praxem-anonymous: 1'   -> 200
 *     curl -X POST .../actions/todos.list       -H 'x-praxem-anonymous: 1'   -> 401
 *
 * One resolver, used by the HTTP surface and the socket alike — they disagreed
 * about this header until they shared it.
 *
 * Its own module rather than living beside `createPraxem`, because the app now
 * declares it and `runtime.ts` imports the app: keeping it there would be a
 * cycle. That is the file layout telling the truth about which way the
 * dependency runs.
 */
export function principalFor(request: Request): Principal {
  const anonymous = request.headers.get('x-praxem-anonymous') === '1'
  return anonymous ? { orgId: 'demo-org' } : { orgId: 'demo-org', userId: 'demo-user' }
}
