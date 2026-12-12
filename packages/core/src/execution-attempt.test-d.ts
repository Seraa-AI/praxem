/**
 * What a runner author writes, through the package's index, so a dropped
 * export fails here.
 */
import { defineRunner, runJobOptions } from './index'
import type { Delivery, ExecutionMeta, RunJob, Runtime } from './index'

declare const runtime: Runtime

// A consumer passes on what it was given, attempt or none.
const run: RunJob = (job, jobId, delivery) =>
  runtime.runJob(job, runJobOptions(jobId, delivery)).then(() => undefined)

defineRunner({
  name: 'counting',
  start: () => ({}),
  enqueue: async (_value, _job, options) => options.key ?? 'unkeyed',
  consume: (_value, consumed) => {
    const delivery: Delivery = { attempt: 2 }
    void consumed({ actionId: 'notes.touch', principal: { orgId: 'o' } }, 'j', delivery)
    return { close: async () => {} }
  },
})

declare const execution: ExecutionMeta
const attempt: number | undefined = execution.attempt
void run
void attempt
