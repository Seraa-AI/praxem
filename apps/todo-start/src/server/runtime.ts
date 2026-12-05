import { createPraxem, type Praxem } from '@praxem/core'
import { redis } from '@praxem/redis'
import { integrationsHosts } from '../integrations/host'
import { app } from './app'

/**
 * The whole of standing up Praxem.
 *
 * What is not here is the interesting part. No durability ports assembled by
 * hand, no job-queue/runtime cycle closed with a mutable reference, no
 * globalThis dance to survive a dev-server reload, and no `onMessage` — which
 * plugin answers a conversation is declared by the plugin that hosts it, not
 * by whatever process happens to be serving HTTP.
 */
export function createTodoPraxem(): Praxem {
  return createPraxem({
    app,
    // Where this application's data lives, stated once. `null` is in-memory and
    // says so at boot; a URL is Redis. There is no third state where half of it
    // is durable.
    storage: redis(process.env.REDIS_URL ?? null),

    // No `runners` and no `principal`: both are the application's, declared in
    // `app.ts`. What is left here is what a deployment actually decides.
    prefix: '/api',

    // What enforces the integrations' exposure and connection rules and runs
    // their watchers. Required: `seraa.exposure` refuses to start without it.
    extensionHosts: integrationsHosts({ plugins: app.plugins }),

    // No `log` either. The default sink already shows everything while
    // developing, drops `debug` in production, writes JSON where a collector is
    // reading, and takes `PRAXEM_LOG_LEVEL` when you need more from something
    // already running. A deployment that wants a different one passes it here.
    onError: (error) =>
      praxem.runtime.log.error('http.failed', 'An HTTP request failed.', { error }),

    // One runtime per process. The web process and the worker are separate
    // processes, so they no longer need distinct keys to avoid colliding —
    // and a process that imports both entry points is a mistake worth having
    // share one runtime rather than silently running two.
    singleton: 'todo',
  })
}

/**
 * This application's runtime. Which role it opens in is chosen by whichever
 * entry point imports it — `start()` here in the server, `work()` in the
 * worker — and never by this file.
 */
export const praxem = createTodoPraxem()
