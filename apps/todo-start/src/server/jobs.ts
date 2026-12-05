import {
  DelayedError,
  Queue,
  UnrecoverableError,
  Worker,
  type Job as BullJob,
  type ConnectionOptions,
} from 'bullmq'
import { defineRunner, inlineRunner, isTerminal, retryAfterOf, spreadIf } from '@praxem/core'
import type { Job, Logger, Runner, RunnerOptionsOf } from '@praxem/core'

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
    background: {
      /** Higher runs sooner. BullMQ's own semantics, unchanged. */
      priority?: number
      /** How many times BullMQ retries before the job is dead-lettered. */
      attempts?: number
    }
  }
}

/**
 * BullMQ as Praxem's job queue, which is most of what this file demonstrates:
 * the port is one method, so a real driver is a thin wrapper rather than an
 * integration.
 *
 * The application owns retries, backoff, concurrency and dead letters, because
 * BullMQ already has opinions about all of them and a second set inside Praxem
 * would only be a worse copy.
 */

const QUEUE = 'praxem-jobs'

/**
 * What this driver puts on the queue: Praxem's job, plus its own bookkeeping.
 *
 * A sibling field rather than a wrapper object, so a job enqueued before this
 * existed still reads as a job — the counter is absent and absent means none.
 * Wrapping would have made every queued job written by the previous deploy
 * unreadable by this one, which is the failure the schema note is about.
 */
export type Queued = Job & { deferrals?: number }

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
 * This application's `background` runner, described once — how to open it, how
 * to put work on it, how to take work off it, and how to close it.
 *
 * Registered under an execution class rather than a vendor name, so a plugin
 * asks for `background` and never learns that BullMQ is what answers. Adding a
 * `durable: temporalRunner(...)` alongside it would be a second entry in
 * `app.ts` and no edit to any plugin.
 *
 * Nothing here says whether this process consumes. That is the entry point's to
 * choose: `praxem.run()` serves and consumes, `praxem.work()` is a worker,
 * `praxem.start()` enqueues and leaves the running to someone else.
 *
 * BullMQ when there is a Redis to reach, an in-process timer otherwise. That
 * choice lives here because it is a fact about this driver, and because
 * constructing a BullMQ connection with nothing to connect to is not a decision
 * worth making at import time.
 */
/** What the BullMQ driver opens, and every other method is handed. */
interface BullValue {
  queue: Queue
  log: Logger
}

export const background: Runner = usingBull()
  ? defineRunner<BullValue, RunnerOptionsOf<'background'>>({
      name: 'bullmq:praxem-jobs',

      // The logger is captured here and threaded into every other method, which
      // is what `defineRunner` passing the started value along is for. A driver
      // is built before the runtime exists, so this is the first moment it can
      // reach the one sink — and a second logger would be a second format.
      start: ({ log }) => {
        const queue = new Queue(QUEUE, { connection: connection() })
        // Without a handler an unreachable Redis takes the web server down with
        // it, which is a poor trade: the queue is one feature, and the app
        // should say so rather than refusing to boot.
        queue.on('error', (error) => reportOnce(log, error))
        return { queue, log }
      },

      enqueue: async ({ queue }, job, options) => {
        const added = await queue.add(job.actionId, job, {
          ...spreadIf('delay', options.delayMs),
          // Declared by this app above, so a plugin can ask for them by name.
          ...spreadIf('priority', options.priority),
          ...spreadIf('attempts', options.attempts),
          // The key becomes BullMQ's job id, so an enqueue retried by the caller
          // does not schedule the work twice. It becomes the invocation's
          // request key when the job runs, which covers the other direction: a
          // redelivery replays the first outcome rather than executing again.
          ...spreadIf('jobId', options.key),
          removeOnComplete: { age: 3600 },
          removeOnFail: { age: 86_400 },
        })

        return String(added.id)
      },

      /**
       * The whole contract: take the job, hand it back to Praxem.
       *
       * Everything an action gets from an HTTP call it gets here — validation,
       * middleware, the commit boundary, idempotency, and projection to every
       * connected client. There is no job-shaped execution path to drift.
       *
       * `run` arrives from the runtime at the moment this process starts
       * consuming, so this file never holds a runtime of its own.
       */
      consume: ({ log }, run) => {
        const worker = new Worker<Queued>(QUEUE, (job, token) => deliver(run, job, token), {
          connection: connection(),
          concurrency: 4,
        })

        worker.on('error', (error) => reportOnce(log, error))
        worker.on('failed', (job, error) => {
          log.warn('runner.job-failed', 'BullMQ reported a failed job.', {
            error,
            actionId: job?.name,
            jobId: job?.id,
            attempt: job?.attemptsMade,
          })
        })
        worker.on('completed', (job) => {
          log.info('runner.job-ran', 'BullMQ finished a job.', {
            actionId: job.name,
            jobId: job.id,
          })
        })

        return { close: () => worker.close() }
      },

      stop: ({ queue }) => queue.close(),
    })
  : // One process, one timer: it enqueues and runs its own work, because there
    // is nowhere else for the work to go.
    inlineRunner()

/**
 * How many times one job may be deferred before a refusal is allowed to fail.
 *
 * Only reached when a request key stays claimed across this many leases, which
 * means either an Action that has run for that long or a holder nothing can
 * see. Either way it has stopped being a scheduling question and become one for
 * a person, and a job that keeps deferring is a job nobody is told about.
 */
const MAX_DEFERRALS = 5

/**
 * Run one job, and tell BullMQ what to do about a failure.
 *
 * The runtime classifies its own refusals, so this is the whole translation: a
 * terminal one becomes `UnrecoverableError`, which BullMQ dead-letters without
 * spending the rest of the attempts. Everything else rejects as before and
 * keeps the driver's retry policy, including the failures the runtime declines
 * to classify — a domain error may well succeed on a second try, and the
 * application is the one that decided how many tries that is worth.
 *
 * Which is the division the runner port is for. Praxem says whether repeating is
 * capable of helping; BullMQ owns how many times and how far apart.
 */
export async function deliver(
  run: (job: Job, jobId: string) => Promise<void>,
  job: BullJob<Queued>,
  token: string | undefined,
): Promise<void> {
  try {
    await run(job.data, String(job.id))
    return
  } catch (error) {
    if (isTerminal(error)) {
      throw new UnrecoverableError(error instanceof Error ? error.message : String(error))
    }

    const retryAfterMs = retryAfterOf(error)
    if (retryAfterMs === undefined || token === undefined) throw error

    // Deferred rather than failed, which is the whole reason the runtime
    // distinguishes the two. `moveToDelayed` does not count an attempt, so work
    // refused because another attempt holds its request key waits the claim out
    // instead of racing a retry budget against a lease — the crash this app
    // measured in `crash/crash-claim.ts`, where a process died holding a claim
    // and the queue gave up while the claim it was refused by was still live.
    //
    // Bounded, because a claim that is being renewed is refused for as long as
    // the work takes, and an unbounded deferral is a job that never resolves
    // either way. `deferrals` counts them; past the bound the refusal is allowed
    // to fail normally and spend an attempt, so the job ends up somewhere a
    // person can see it.
    const deferrals = Number(job.data.deferrals ?? 0)
    if (deferrals >= MAX_DEFERRALS) throw error

    await job.updateData({ ...job.data, deferrals: deferrals + 1 })
    await job.moveToDelayed(Date.now() + retryAfterMs, token)
    throw new DelayedError()
  }
}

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

/**
 * One line, once. A queue that cannot reach Redis will say so on every retry
 * otherwise, and a log that repeats teaches people to stop reading it.
 */
let reported = false
function reportOnce(log: Logger, error: Error): void {
  if (reported) return
  reported = true
  log.error(
    'runner.unreachable',
    'Redis is unavailable. Scheduling will fail until it is reachable — start Redis and set ' +
      'REDIS_URL, or unset it to run the whole app in memory.',
    { error },
  )
}
