import { createNoda, type Principal } from '@noda/core'
import { redis } from '@noda/redis'
import { app } from './app'
import { todoJobs } from './jobs'

/**
 * The whole of standing up Noda.
 *
 * What is not here is the interesting part. No durability ports assembled by
 * hand, no job-queue/runtime cycle closed with a mutable reference, no
 * globalThis dance to survive a dev-server reload, and no `onMessage` — which
 * plugin answers a conversation is declared by the plugin that hosts it, not
 * by whatever process happens to be serving HTTP.
 */
export const noda = createNoda({
  app,
  // Where this application's data lives, stated once. `null` is in-memory and
  // says so at boot; a URL is Redis. There is no third state where half of it
  // is durable.
  storage: redis(process.env.REDIS_URL ?? null),

  // Given the runtime it dispatches into, so nothing here has to hold a
  // half-built reference to close the cycle. BullMQ when REDIS_URL is set, an
  // in-process timer otherwise — the same switch as storage, so the app is
  // durable in one piece or in memory in one piece.
  //
  // `NODA_ROLE=worker` is the only thing that differs between this process and
  // the worker: same app, same storage, same runtime, one of them consuming.
  // A plugin cannot tell which it is running in, which is the point.
  jobs: todoJobs({ consume: process.env.NODA_ROLE === 'worker' }),
  principal: principalFor,
  prefix: '/api',
  onError: (error) => console.error('[noda:http]', error),
})

/**
 * Minimal principal for the spike — a real app resolves this through a session
 * binding (see docs/ideas/auth-ideas.md).
 *
 * A request may opt out of being signed in with `x-noda-anonymous: 1`, which is
 * how the app-wide session rule and its `session` exemption can be exercised
 * without building a login flow:
 *
 *     curl -X POST .../actions/session.whoami   -H 'x-noda-anonymous: 1'   -> 200
 *     curl -X POST .../actions/todos.list       -H 'x-noda-anonymous: 1'   -> 401
 *
 * One resolver, used by the HTTP surface and the socket alike — they disagreed
 * about this header until they shared it.
 */
export function principalFor(request: Request): Principal {
  const anonymous = request.headers.get('x-noda-anonymous') === '1'
  return anonymous ? { orgId: 'demo-org' } : { orgId: 'demo-org', userId: 'demo-user' }
}
