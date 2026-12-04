/**
 * The deployed worker for `crash-schema.ts`: the Action after its input got
 * stricter. `priority` is required and the queued job does not have one.
 */
import '../src/server/env'
import { consoleSink, createPraxem, defineApp, defineRunner, definePlugin } from '@praxem/core'
import type { Job } from '@praxem/core'
import { redis as redisStorage } from '@praxem/redis'
import { Queue, Worker } from 'bullmq'
import Redis from 'ioredis'
import { z } from 'zod'

const REDIS_URL = process.env.REDIS_URL!
const queueName = process.env.SCHEMA_QUEUE!
const runsKey = process.env.SCHEMA_RUNS_KEY!
const url = new URL(REDIS_URL)
const connection = {
  host: url.hostname,
  port: Number(url.port || 6379),
  db: 12,
  maxRetriesPerRequest: null,
}
const counter = new Redis(REDIS_URL, { maxRetriesPerRequest: null })

const plugin = definePlugin({
  id: 'notes',
  actions: (action) => ({
    create: action({
      effect: 'mutate',
      // The deploy. The queued job was accepted against `{ title }` alone.
      input: z.object({ title: z.string(), priority: z.enum(['low', 'high']) }),
      execute: async (input, ctx) => {
        await counter.incr(runsKey)
        ctx.log.info('note.created', 'the Action body ran', { priority: input.priority })
        return { ok: true }
      },
    }),
  }),
})

const runner = defineRunner({
  name: 'bullmq:schema',
  start: ({ log }) => ({ queue: new Queue(queueName, { connection }), log }),
  enqueue: async ({ queue }, job) => String((await queue.add(job.actionId, job)).id),
  consume: ({ log }, run) => {
    const worker = new Worker(queueName, (job) => run(job.data as Job, String(job.id)), {
      connection,
      concurrency: 1,
    })
    worker.on('failed', (job, error) =>
      log.warn('runner.job-failed', 'BullMQ reported a failed job.', {
        error,
        jobId: job?.id,
        actionId: job?.name,
        attemptsMade: job?.attemptsMade,
      }),
    )
    return { close: () => worker.close(true) }
  },
  stop: ({ queue }) => queue.close(),
})

const praxem = createPraxem({
  app: defineApp({ plugins: [plugin], runners: { background: runner } }),
  storage: redisStorage(REDIS_URL, { namespace: queueName }),
  singleton: false,
  log: consoleSink({ level: 'debug' }),
})

praxem.log.info('worker.up', 'the deployed worker is consuming')
await praxem.work()
