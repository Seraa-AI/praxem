import type { Action, ActionInputOf } from './action'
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

/**
 * What a driver accepts beyond what Noda knows about — priority, attempts,
 * a queue name, a dead-letter target.
 *
 * Empty here and widened by the application:
 *
 * ```ts
 * declare module '@noda/core' {
 *   interface JobOptions {
 *     priority?: number
 *     attempts?: number
 *   }
 * }
 * ```
 *
 * Declaration merging rather than a type parameter, because a plugin is
 * written without knowing which app installs it. Threading the queue's type
 * through would make every plugin generic in a fact it has no business
 * knowing, to describe something that is one per process anyway — so the
 * application widens the type once and every `ctx.schedule` in every plugin
 * accepts it, checked at the call site.
 */
export interface JobOptions {}

export interface BuiltinEnqueueOptions {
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

export type EnqueueOptions = BuiltinEnqueueOptions & JobOptions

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
 * Takes an Action object for the same reason `invoke` does: the action and its
 * input are checked against each other at the call site. A scheduled call is
 * the one that most needs it — an input that cannot satisfy the target's schema
 * is a bug worth hearing about now, not at 3am in a process nobody is watching,
 * and a misspelled action id would not fail until then either.
 *
 * The string form remains for the protocol boundary, where a name arrives from
 * outside and has to be resolved at runtime regardless.
 */
export interface Schedule {
  <A extends Action<any, any, any, any>>(
    action: A,
    input: ActionInputOf<A>,
    options?: EnqueueOptions,
  ): Promise<string>

  (actionId: string, input?: unknown, options?: EnqueueOptions): Promise<string>
}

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
