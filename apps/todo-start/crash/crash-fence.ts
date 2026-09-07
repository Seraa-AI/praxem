/**
 * Crash test: a healthy attempt runs longer than one lease interval.
 *
 * From `docs/ideas/noda-execution-journal.md`:
 *
 * A live attempt renews its claim, so elapsed wall time alone must not let a
 * second process take over. Separately, completion still compares the token:
 * if renewal is ever refused, the old attempt cannot return or publish.
 *
 * `crash-lease.ts` could not reach this, because it kills attempt 1 — a dead
 * attempt never comes back to complete over its replacement. Here both stay
 * alive: attempt 1 is simply slower than its lease, which is what happens the
 * moment an Action outlives `invocationLeaseMs`.
 *
 * Two runtimes, one Redis. In one process because the fence lives in the
 * idempotency store rather than in either runtime, so a process boundary would
 * add nothing but wall-clock.
 *
 *     pnpm --filter docker dev
 *     pnpm --filter todo-start exec tsx crash/crash-fence.ts
 */
import '../src/server/env'
import { consoleSink, createNoda, defineApp, definePlugin } from '@noda/core'
import { redis as redisStorage } from '@noda/redis'
import Redis from 'ioredis'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6381'
const KEY = `fence-${Date.now()}`

/** Long enough that attempt 1 is still running when attempt 2 claims. */
const WORK_MS = 8_000
/** Short enough to require several renewals while the Action runs. */
const LEASE_MS = 1_500
/** When attempt 2 arrives — after the original TTL, before attempt 1 ends. */
const SECOND_ATTEMPT_AFTER_MS = 3_000

const counter = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
const RUNS = `fence:runs:${KEY}`
await counter.del(RUNS)

function runtimeFor(name: string) {
  const plugin = definePlugin({
    id: 'fence',
    actions: (action) => ({
      slow: action({
        effect: 'mutate',
        execute: async (_input, ctx) => {
          const run = await counter.incr(RUNS)
          ctx.log.info('fence.began', `${name} began (body run #${run})`, { attempt: name })
          await new Promise((resolve) => setTimeout(resolve, WORK_MS))
          ctx.log.info('fence.ending', `${name} finished its work`, { attempt: name })
          return { ranBy: name, run }
        },
      }),
    }),
  })

  return createNoda({
    app: defineApp({ plugins: [plugin] }),
    storage: redisStorage(REDIS_URL),
    invocationLeaseMs: LEASE_MS,
    singleton: false,
    log: consoleSink({ level: 'info' }),
  })
}

const principal = { orgId: 'o', userId: 'u' }
const one = runtimeFor('attempt-1')
const two = runtimeFor('attempt-2')
await one.start()
await two.start()

console.log(
  `lease ${LEASE_MS}ms | work ${WORK_MS}ms | second attempt at ${SECOND_ATTEMPT_AFTER_MS}ms\n`,
)

const settle = async (label: string, promise: Promise<unknown>) => {
  try {
    return { label, outcome: 'returned', value: await promise }
  } catch (error) {
    return { label, outcome: 'threw', value: (error as Error).message }
  }
}

const first = settle(
  'attempt-1',
  one.runtime.invoke('fence.slow', {}, { principal, requestKey: KEY }),
)
await new Promise((resolve) => setTimeout(resolve, SECOND_ATTEMPT_AFTER_MS))
console.log(`\n→ the original TTL elapsed; a second attempt tries the same request key\n`)
const second = settle(
  'attempt-2',
  two.runtime.invoke('fence.slow', {}, { principal, requestKey: KEY }),
)

const results = await Promise.all([first, second])

// What a later caller with the same intent is told happened. This is the
// accepted outcome — the one the runtime advanced to, whichever attempt
// produced it.
const replayed = await settle(
  'replay',
  two.runtime.invoke('fence.slow', {}, { principal, requestKey: KEY }),
)

console.log('\n─────────────────────────────────────────────')
for (const { label, outcome, value } of results) {
  console.log(`${label.padEnd(10)} ${outcome.padEnd(9)} ${JSON.stringify(value)}`)
}
const runs = Number((await counter.get(RUNS)) ?? 0)
console.log(`the action body ran        ${runs} time(s)`)
console.log(`replayed outcome           ${JSON.stringify(replayed.value)}`)
console.log('─────────────────────────────────────────────')

const [firstResult, secondResult] = results
const failed =
  firstResult?.outcome !== 'returned' ||
  secondResult?.outcome !== 'threw' ||
  !String(secondResult.value).includes('already in flight') ||
  replayed.outcome !== 'returned' ||
  runs !== 1

await one.close()
await two.close()
await counter.quit()

if (failed) {
  throw new Error('A slow live invocation lost its claim or replay executed the Action again')
}

// Same reason as `crash-lease.ts`: open Redis connections keep the loop alive.
process.exit(0)
