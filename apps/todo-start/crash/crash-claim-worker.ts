/**
 * One worker for the crash-claim harness. See `crash-claim.ts`.
 *
 * `CRASH_MODE=at-claim` makes this process die inside app middleware — after
 * `invoke` has taken the idempotency claim and before the Action body runs.
 * Middleware is the cleanest place that window is addressable from outside
 * core: the chain is composed after `store.begin` returns `fresh` and called
 * before `action.execute`, so a SIGKILL there is precisely "crash before the
 * Action begins" and nothing else. `action.context` runs in the same window and
 * would work, but it exists to build facilities — staging a crash inside it
 * would read as a broken factory rather than as the experiment it is.
 */
import '../src/server/env'
import { consoleSink, createPraxem, defineApp, defineRunner, definePlugin } from '@praxem/core'
import type { Middleware } from '@praxem/core'
import { deliver, type Queued } from '../src/server/jobs'
import { redis as redisStorage } from '@praxem/redis'
import { Queue, Worker } from 'bullmq'
import Redis from 'ioredis'

const name = process.env.WORKER_NAME ?? '?'
const REDIS_URL = process.env.REDIS_URL!
const queueName = process.env.CRASH_QUEUE!
const runsKey = process.env.CRASH_RUNS_KEY!
const namespace = process.env.CRASH_NAMESPACE!
const claimedKey = process.env.CRASH_CLAIMED_KEY!
const url = new URL(REDIS_URL)
const connection = {
  host: url.hostname,
  port: Number(url.port || 6379),
  db: 13,
  maxRetriesPerRequest: null,
}
const counter = new Redis(REDIS_URL, { maxRetriesPerRequest: null })

/**
 * The claim is taken and the body has not started. Killing this process leaves
 * the claim in Redis with nothing alive to renew, complete, or release it —
 * which is the state the scenario is about.
 */
const dieAtClaim: Middleware = async (ctx) => {
  // Incremented from strictly inside the window, which is the only direct
  // evidence that the claim was taken and the body was not reached. Without it
  // a worker that died before claiming — a slow boot, a Redis that refused the
  // connection — is indistinguishable from the scenario, and the harness reads
  // its own staging failure as a result.
  await counter.incr(claimedKey)
  ctx.log.info('crash.claimed', 'the claim is taken; dying before the Action body runs')
  // Give the sink a tick to reach stdout. SIGKILL takes the process out with no
  // unwind after that, so nothing releases the claim.
  await new Promise((resolve) => setTimeout(resolve, 100))
  process.kill(process.pid, 'SIGKILL')
}

const plugin = definePlugin({
  id: 'crash',
  actions: (action) => ({
    work: action({
      effect: 'mutate',
      execute: async (_input, ctx) => {
        const run = await counter.incr(runsKey)
        ctx.log.info('crash.began', `the Action body ran (run #${run})`)
        return { run }
      },
    }),
  }),
})

const runner = defineRunner({
  name: 'bullmq:crash-claim',
  start: ({ log }) => ({ queue: new Queue(queueName, { connection }), log }),
  enqueue: async ({ queue }, job) => String((await queue.add(job.actionId, job)).id),
  consume: ({ log }, run) => {
    // The app's own delivery, not a copy of it. The scenario is about what
    // happens to a job refused by a claim nothing is executing, and that answer
    // lives in the driver — measuring a second implementation here would prove
    // something about the harness rather than about the app.
    const worker = new Worker<Queued>(queueName, (job, token) => deliver(run, job, token), {
      connection,
      concurrency: 1,
      // Short, so the killed worker's job is noticed as stalled quickly.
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
  app: defineApp({
    plugins: [plugin],
    runners: { background: runner },
    ...(process.env.CRASH_MODE === 'at-claim' ? { middleware: [dieAtClaim] } : {}),
  }),
  storage: redisStorage(REDIS_URL, { namespace }),
  invocationLeaseMs: Number(process.env.CRASH_LEASE_MS),
  singleton: false,
  log: consoleSink({ level: 'debug' }),
})

praxem.log.info('crash.worker-up', `worker ${name} consuming`, { worker: name })
await praxem.work()
