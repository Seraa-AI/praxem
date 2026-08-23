import type { Principal } from './context'

/**
 * Background work, and the smallest thing that could possibly be one.
 *
 * A job is **a deferred invocation** — an action id, its input, and who it runs
 * for. That is the whole model, and it is deliberately not a new execution
 * concept: a job that ran through some separate "job runtime" would need its
 * own validation, middleware, commit boundary, idempotency and projection, and
 * would drift from the ones actions already have. Instead the worker calls
 * `invoke`, so work scheduled for 3am meets exactly the rules a click meets.
 *
 * It also means jobs inherit the thesis. The same `todos.execute` runs from a
 * button, a model's tool call, and a queue, and the thread reads the same in
 * all three.
 */
export interface Job {
  actionId: string
  input?: unknown
  /**
   * Who the work runs for, captured when it was scheduled.
   *
   * A job that ran as "the system" would quietly escalate: every authorization
   * rule an action relies on is written against a principal, and a queue is not
   * a reason to stop asking who is asking.
   */
  principal: Principal
  /**
   * A thread to narrate into.
   *
   * Only the thread, not a message: the message the scheduling action was
   * writing into is long closed by the time a job runs, and appending to a
   * finished conversation reads as work arriving from nowhere. The job opens
   * its own message instead, which is what a reader wants — a new turn saying
   * what happened, at the time it happened.
   */
  thread?: { threadId: string }
}

export interface EnqueueOptions {
  /** Run no earlier than this many milliseconds from now. */
  delayMs?: number
  /**
   * Narrate the run into this thread.
   *
   * Without it a scheduled action runs with the null writer and every part it
   * writes is discarded — the work happens, the resource projects, and the
   * thread stays empty. Which is exactly the trap the reference app fell into
   * twice: once from a button, once from a queue.
   */
  threadId?: string
  /**
   * Names the intent, so a retried enqueue does not schedule twice.
   *
   * Passed to the driver as the job's id where the driver supports it, and used
   * as the invocation's `requestKey` when the job runs — which is what makes an
   * at-least-once queue safe to point at a mutating action.
   */
  key?: string
}

/**
 * Where jobs go. The application supplies this — BullMQ, SQS, a database table,
 * a `setTimeout` in tests — and the runtime never learns which.
 *
 * The port is one method because the runtime only ever needs one thing from a
 * queue: take this, give it back later. Retries, backoff, dead letters,
 * concurrency and priority belong to the driver, which already has opinions
 * about all of them.
 */
export interface JobQueue {
  enqueue(job: Job, options: EnqueueOptions): Promise<string>
}

/**
 * Schedule an action to run later. Available on every action's context.
 *
 * Validated at the call site rather than in the worker: an input that cannot
 * satisfy the target action's schema is a bug worth hearing about now, not at
 * 3am in a process nobody is watching.
 */
export type Schedule = (
  actionId: string,
  input?: unknown,
  options?: EnqueueOptions,
) => Promise<string>

/**
 * A queue that keeps jobs in memory and runs them on a timer.
 *
 * Enough to develop against and to test scheduling without infrastructure, and
 * honest about what it is not: nothing survives a restart, so a job scheduled
 * for tomorrow does not exist after a deploy tonight.
 */
export function createMemoryJobQueue(run: (job: Job, jobId: string) => Promise<void>): JobQueue {
  let counter = 0

  return {
    async enqueue(job, options) {
      const jobId = options.key ?? `job_${++counter}`
      const timer = setTimeout(() => {
        void run(job, jobId).catch(() => {
          // Delivery failures belong to the driver. This one has no retry, and
          // says so rather than pretending.
        })
      }, options.delayMs ?? 0)

      unrefIfPossible(timer)
      return jobId
    },
  }
}

/** Keep a pending job from holding a test process open. */
function unrefIfPossible(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    const candidate = (timer as { unref?: unknown }).unref
    if (typeof candidate === 'function') candidate.call(timer)
  }
}
