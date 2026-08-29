import { Queue, Worker, type ConnectionOptions } from 'bullmq'
import { createMemoryJobQueue } from '@noda/core'
import type { Job, JobQueue, Runtime } from '@noda/core'

/**
 * What this driver accepts beyond what Noda knows about.
 *
 * Declared once by the application; from here every plugin's `ctx.schedule`
 * takes these and checks them, without any plugin knowing BullMQ exists.
 */
declare module '@noda/core' {
  interface JobOptions {
    /** Higher runs sooner. BullMQ's own semantics, unchanged. */
    priority?: number
    /** How many times BullMQ retries before the job is dead-lettered. */
    attempts?: number
  }
}

/**
 * BullMQ as Noda's job queue, which is most of what this file demonstrates:
 * the port is one method, so a real driver is a thin wrapper rather than an
 * integration.
 *
 * The application owns retries, backoff, concurrency and dead letters, because
 * BullMQ already has opinions about all of them and a second set inside Noda
 * would only be a worse copy.
 */

const QUEUE = 'noda-jobs'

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
 * This application's queue, built with the runtime it dispatches into.
 *
 * A factory rather than a value because the cycle is real: the worker calls
 * `runJob`, and the runtime needs the queue at construction. Noda closes that
 * itself now, so this is the shape a driver takes — take the runtime, return
 * the queue, start whatever the driver needs.
 *
 * BullMQ when there is a Redis to reach, an in-process timer otherwise. The
 * choice lives here rather than in the composition root because it is a fact
 * about this driver, and because constructing a BullMQ worker with nothing to
 * connect to is not a decision worth making at import time.
 *
 * The worker runs in this process, which is what lets the in-memory backplane
 * publish to browsers watching. A separate worker process needs storage both
 * processes share; that is the follow-up in TODO.md, not a different worker.
 */
export interface TodoJobsOptions {
  /**
   * Whether this process runs the work, or only asks for it.
   *
   * The whole difference between the web process and the worker. Everything
   * else — the app graph, the storage, the runtime — is identical, which is
   * the property worth keeping: a plugin cannot tell which process executes
   * it, so there is no worker-shaped code path to drift.
   *
   * Defaults to the in-memory case, where one process is both.
   */
  consume?: boolean
}

export function todoJobs(options: TodoJobsOptions = {}): (runtime: Runtime) => JobQueue {
  return (runtime) => {
    if (!usingBull()) {
      // One process, one timer: it enqueues and runs its own work, because
      // there is nowhere else for the work to go.
      return createMemoryJobQueue((job, jobId) =>
        runtime.runJob(job, { jobId }).then(() => undefined),
      )
    }

    const queue = createBullJobQueue()
    const worker = options.consume ? startJobWorker(runtime) : undefined

    return {
      enqueue: queue.enqueue,
      // Closed by `Noda.close()`, so a dev-server reload does not leave a
      // worker behind consuming jobs for a runtime nobody can reach.
      close: async () => {
        await worker?.close()
        await queue.close()
      },
    }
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

function createBullJobQueue(): JobQueue & { close: () => Promise<void> } {
  const queue = new Queue(QUEUE, { connection: connection() })

  // Without a handler an unreachable Redis takes the web server down with it,
  // which is a poor trade: the queue is one feature, and the app should say so
  // rather than refusing to boot.
  queue.on('error', reportOnce)

  return {
    async enqueue(job, options) {
      const added = await queue.add(job.actionId, job, {
        ...(options.delayMs ? { delay: options.delayMs } : {}),
        // Declared by this app above, so a plugin can ask for them by name.
        ...(options.priority !== undefined ? { priority: options.priority } : {}),
        ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
        // The key becomes BullMQ's job id, so an enqueue retried by the caller
        // does not schedule the work twice. It becomes the invocation's request
        // key when the job runs, which covers the other direction: a redelivery
        // replays the first outcome rather than executing again.
        ...(options.key ? { jobId: options.key } : {}),
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 86_400 },
      })

      return String(added.id)
    },

    close: () => queue.close(),
  }
}

/**
 * The worker, which is the whole contract: take the job, call `runJob`.
 *
 * Everything an action gets from an HTTP call it gets here — validation,
 * middleware, the commit boundary, idempotency, and projection to every
 * connected client. There is no job-shaped execution path to drift.
 *
 * Runs in the web process for this demo, which is what lets the in-memory
 * backplane publish to browsers watching. A separate worker process needs a
 * backplane both processes share; the port exists, the Redis implementation
 * does not yet (see TODO.md).
 */
function startJobWorker(runtime: Runtime): Worker {
  const worker = new Worker(
    QUEUE,
    async (job) => {
      const payload = job.data as Job
      const { output } = await runtime.runJob(payload, { jobId: String(job.id) })
      return output
    },
    { connection: connection(), concurrency: 4 },
  )

  worker.on('error', reportOnce)

  worker.on('failed', (job, error) => {
    console.warn(`[jobs] ${job?.name ?? 'job'} failed: ${error.message}`)
  })

  worker.on('completed', (job) => {
    console.info(`[jobs] ${job.name} ran (job ${job.id})`)
  })

  return worker
}

/**
 * One line, once. A queue that cannot reach Redis will say so on every retry
 * otherwise, and a log that repeats teaches people to stop reading it.
 */
let reported = false
function reportOnce(error: Error): void {
  if (reported) return
  reported = true
  console.warn(
    `[jobs] Redis unavailable (${error.message}). Scheduling will fail until it is reachable — ` +
      `start Redis and set REDIS_URL, or unset it to run the whole app in memory.`,
  )
}
