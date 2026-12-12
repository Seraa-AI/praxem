// BullMQ as Praxem's job queue, through `@praxem/bullmq`: the queues are the
// ones the plugins declare, and everything a plugin does not route goes to
// `praxem-jobs`. BullMQ owns retries, backoff and concurrency, because it
// already has opinions about all of them and a second set inside Praxem would
// only be a worse copy.
import type { ConnectionOptions } from 'bullmq'
import { bullmq, type BullmqJobOptions } from '@praxem/bullmq'
import { inlineRunner } from '@praxem/core'
import type { Runner } from '@praxem/core'

/** The package's delivery, which the crash harnesses drive on workers of their own. */
export { deliver, type Queued } from '@praxem/bullmq'

/**
 * What this driver accepts beyond what Praxem knows about, under the name the
 * app gives it in `runners`.
 *
 * Declared once by the application; from here every plugin's `ctx.schedule`
 * takes these with `runner: 'background'` and checks them, without any plugin
 * knowing BullMQ exists, and no other runner is offered them.
 */
declare module '@praxem/core' {
  interface RunnerOptions {
    background: BullmqJobOptions
  }
}

/**
 * Built by hand rather than passed as the URL: this app keeps its jobs in a
 * database of its own (9, or `REDIS_DB`) whatever the URL names, and fails an
 * enqueue fast when Redis is gone, which a URL has no way to ask for.
 */
function connection(): ConnectionOptions {
  const url = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379')
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    // A distinct database so a shared Redis cannot collide with anything else
    // running against it.
    db: Number(process.env.REDIS_DB ?? 9),

    // Fail the enqueue instead of queueing it in the client forever.
    //
    // ioredis retries indefinitely by default, so an unreachable Redis turns
    // `todos.schedule` into a request that never answers — the caller hangs,
    // the browser shows nothing, and the only symptom is silence. A scheduling
    // call that fails loudly is far easier to act on than one that waits.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 2,
    retryStrategy: (times: number) => (times > 5 ? null : Math.min(times * 200, 2000)),
  }
}

/**
 * This application's `background` runner. Registered under an execution class
 * rather than a vendor name, so a plugin asks for `background` and never learns
 * that BullMQ is what answers.
 *
 * Nothing here says whether this process consumes. That is the entry point's to
 * choose: `praxem.run()` serves and consumes, `praxem.work()` is a worker,
 * `praxem.start()` enqueues and leaves the running to someone else.
 *
 * BullMQ when there is a Redis to reach, an in-process timer otherwise.
 */
export const background: Runner = usingBull()
  ? bullmq({
      connection: connection(),
      defaultQueue: 'praxem-jobs',
      defaults: { concurrency: 4 },
    })
  : // One process, one timer: it enqueues and runs its own work, because there
    // is nowhere else for the work to go.
    inlineRunner()

/**
 * Whether this process has a Redis to run jobs against.
 *
 * The same variable that chooses storage, so an app is durable in one piece or
 * in memory in one piece — never a durable queue writing into a thread log
 * that forgets, which is the combination that looks like it works.
 */
function usingBull(): boolean {
  return Boolean(process.env.REDIS_URL)
}
