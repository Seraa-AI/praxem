// Through the package's entry, so an export dropped from it fails here.
import { z } from 'zod'
import type { Job as BullJob } from 'bullmq'
import { definePlugin, runJobOptions, type Runtime, type Service } from '@praxem/core'
import {
  bullmq,
  deliver,
  queue,
  queues,
  type AppQueue,
  type BullmqJobOptions,
  type BullmqOptions,
  type BullmqRunner,
  type JobEvent,
  type JobFailure,
  type JobHandler,
  type KeepJobs,
  type PluginQueues,
  type QueueContext,
  type QueueEvents,
  type QueueHooks,
  type Queued,
  type QueueSettings,
} from './index'

declare module '@praxem/core' {
  interface RunnerOptions {
    background: BullmqJobOptions
  }
}

interface Alerts {
  page(message: string): void
}

const runner: BullmqRunner = bullmq({ connection: 'redis://127.0.0.1:6379' })

// A Worker of your own runs Praxem's jobs with the runtime's own `runJob`.
declare const runtime: Runtime
declare const bullJob: BullJob<unknown, unknown>
void deliver(
  (job, jobId, delivery) => runtime.runJob(job, runJobOptions(jobId, delivery)),
  bullJob,
  undefined,
)
// @ts-expect-error what reaches a worker is unknown until checked
const notAString: string = bullJob.data

// A plugin's hooks are built from the services it names; job data is unknown.
definePlugin({
  id: 'mail',
  extensions: [
    queues(
      { queues: { email: { concurrency: 2 } }, default: 'email' },
      {
        server: ({ alerts }: { alerts: Service<Alerts> }) => ({
          email: {
            on: { dead: ({ job }) => alerts().page(job.name) },
            handlers: {
              bounce: (job) => {
                // @ts-expect-error anything can be put on a queue: check it first
                const address: string = job.data.address
                return address
              },
            },
          },
        }),
      },
    ),
  ],
  actions: (action) => ({
    digest: action({ input: z.object({}), extensions: [queue('digests')], execute: () => {} }),
  }),
})

// @ts-expect-error a queue name is a string
queue(42)
// @ts-expect-error a declaration names a queue, a default, or both
queues({})

// A schedule's BullMQ options are checked where the app declared them.
const good: BullmqJobOptions = { priority: 1, repeat: { pattern: '0 8 * * *', tz: 'UTC' } }
// @ts-expect-error priority is a number
const wrongPriority: BullmqJobOptions = { priority: 'high' }
// @ts-expect-error a cron rule is a pattern
const wrongRepeat: BullmqJobOptions = { repeat: { cron: '0 8 * * *' } }
// @ts-expect-error BullMQ computes these two backoffs; a custom one is a function
const wrongBackoff: QueueSettings = { backoff: { type: 'linear', delay: 1 } }

// What a dashboard or health check reads is typed, not any.
async function health() {
  const job = await runner.queue('email').getJob('x')
  // @ts-expect-error job data is unknown until checked
  const total: number = job?.data.total
  return total
}

type Exported = [
  AppQueue,
  BullmqOptions,
  JobEvent,
  JobFailure,
  JobHandler,
  KeepJobs,
  PluginQueues,
  QueueContext,
  QueueEvents,
  QueueHooks,
  Queued,
]
void [good, wrongPriority, wrongRepeat, wrongBackoff, health, notAString]
export type { Exported }
