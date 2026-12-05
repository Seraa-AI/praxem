/**
 * One worker for the crash-lease harness. See `crash-lease.ts`.
 *
 * A real Praxem runtime on real Redis, consuming a real BullMQ queue. The action
 * sleeps and increments a counter in Redis, so "did the body run twice" is a
 * fact rather than an inference from log lines that may not have been flushed
 * when the process was killed.
 */
import '../src/server/env'
import { consoleSink, createPraxem, defineApp, defineRunner, definePlugin } from '@praxem/core'
import type { Job } from '@praxem/core'
import { redis as redisStorage } from '@praxem/redis'
import { Queue, Worker } from 'bullmq'
import Redis from 'ioredis'

const name = process.env.WORKER_NAME ?? '?'
const url = new URL(process.env.REDIS_URL!)
const connection = {
  host: url.hostname,
  port: Number(url.port || 6379),
  db: 11,
  maxRetriesPerRequest: null,
}
const counter = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null })

const workMs = Number(process.env.CRASH_WORK_MS)
const runsKey = process.env.CRASH_RUNS_KEY!
const queueName = process.env.CRASH_QUEUE!

const plugin = definePlugin({
  id: 'crash',
  actions: (action) => ({
    work: action({
      effect: 'mutate',
      execute: async (_input, ctx) => {
        // Incremented before the sleep: an attempt that started counts, whether
        // or not it lived long enough to finish. That is the number the
        // "exactly once" promise is about — and it is about runtime state, not
        // about this.
        const run = await counter.incr(runsKey)
        ctx.log.info('crash.began', `attempt began (body run #${run})`)
        await new Promise((resolve) => setTimeout(resolve, workMs))
        ctx.log.info('crash.finished', `attempt finished (body run #${run})`)
        return { run }
      },
    }),
  }),
})

const runner = defineRunner({
  name: 'bullmq:crash',
  start: ({ log }) => ({ queue: new Queue(queueName, { connection }), log }),
  enqueue: async ({ queue }, job) => String((await queue.add(job.actionId, job)).id),
  consume: ({ log }, run) => {
    const worker = new Worker(queueName, (job) => run(job.data as Job, String(job.id)), {
      connection,
      concurrency: 1,
      // Short, so a killed worker's job is noticed as stalled quickly.
      lockDuration: Number(process.env.CRASH_LOCK_MS),
      stalledInterval: Number(process.env.CRASH_LOCK_MS),
    })
    worker.on('failed', (job, error) =>
      log.warn('crash.job-failed', 'BullMQ reported a failed job.', {
        error,
        jobId: job?.id,
        attemptsMade: job?.attemptsMade,
      }),
    )
    worker.on('stalled', (jobId) =>
      log.warn('crash.job-stalled', 'BullMQ saw a stalled job.', { jobId }),
    )
    return { close: () => worker.close(true) }
  },
  stop: ({ queue }) => queue.close(),
})

const praxem = createPraxem({
  app: defineApp({ plugins: [plugin], runners: { background: runner } }),
  storage: redisStorage(process.env.REDIS_URL!),
  invocationLeaseMs: Number(process.env.CRASH_LEASE_MS),
  singleton: false,
  log: consoleSink({ level: 'debug' }),
})

praxem.log.info('crash.worker-up', `worker ${name} consuming`, { worker: name })
await praxem.work()
