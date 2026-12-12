import type { Action, ActionInputOf, ActionRef, NoInput, RefInputOf } from './action'
import type { Principal, TraceMeta } from './context'
import type { Surface } from './guard'
import { spreadIf } from './optional'
import { unrefIfPossible } from './timers'
import { defineService } from './service'
import type { ServiceKind } from './service'
import type { LifecycleContext, LifecycleHooks } from './lifecycle'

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
   * The surface the scheduling invocation ran on, so a job an agent scheduled
   * runs as the agent. Without it a queue would be a way to turn a tool call
   * into a button press. Absent means `'ui'`.
   */
  surface?: Surface
  /**
   * Causal identity captured when the job is scheduled.
   *
   * The worker creates a new invocation id, but retains this trace id and
   * names the scheduling invocation as its parent. Queue delivery is a process
   * boundary, not a reason for the trace to disappear.
   */
  trace?: Pick<TraceMeta, 'traceId' | 'parentInvocationId'>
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
  /**
   * The version of the action's plugin when the job was scheduled. A process
   * running an older one refuses the job, as retryable, rather than read it.
   * Absent means 1: a job recorded before plugins had versions.
   */
  pluginVersion?: number
  /**
   * Set on a job scheduled with `replace`: which replacement it is. The key
   * stays the queue's handle; the arming joins it in the request key, so this
   * job runs even when one under its key already ran, while a redelivery of it
   * replays. Absent on a plain schedule, whose key alone is its intent.
   */
  arming?: string
}

/**
 * Options every runner accepts, beyond what Praxem knows about. Most options
 * belong to one driver and are declared per runner in `RunnerOptions`; this
 * is for the few every runner the app has understands.
 *
 * Empty here and widened by the application:
 *
 * ```ts
 * declare module '@praxem/core' {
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
  /**
   * Take back whatever is queued under `key` and queue this in its place, as
   * one step: moving a reminder, re-arming a debounce. It runs even when a job
   * under this key already ran, where a plain schedule of a used key replays
   * that run. Needs a `key`, and a runner with `cancel`.
   */
  replace?: boolean
  /**
   * Which runner carries this work, by execution class — `background`,
   * `durable`, whatever the application named them.
   *
   * A class rather than a vendor. The call site says what kind of execution the
   * work needs; the application decides that `durable` is Temporal this quarter
   * and something else next, and nothing in a plugin has to be edited when it
   * changes.
   *
   * Omitted means the app's default runner, which is the only runner when there
   * is one.
   */
  runner?: string
}

/**
 * Each runner's own options, by the name the app gives the runner in
 * `runners`. Empty here and widened by the application:
 *
 * ```ts
 * declare module '@praxem/core' {
 *   interface RunnerOptions {
 *     background: { priority?: number; attempts?: number } // BullMQ
 *     durable: { workflowTimeout?: string } // Temporal
 *   }
 * }
 * ```
 *
 * `ctx.schedule` then takes a runner's options only with that runner named:
 * `{ runner: 'background', priority: 1 }` is accepted, and
 * `{ runner: 'durable', priority: 1 }` is a type error. An option for one
 * driver can no longer be handed to another that ignores it. Without a named
 * runner a call is offered only what every runner accepts, since which runner
 * is the default is a fact of the deployment, not of the types.
 *
 * Still declaration merging, for the reason `JobOptions` is: a plugin is
 * written without knowing which app installs it, and the names are the app's.
 */
export interface RunnerOptions {}

/** The runners the app declared options for, by name. */
export type RunnerName = keyof RunnerOptions & string

type SharedEnqueueOptions = BuiltinEnqueueOptions & JobOptions

/**
 * What `ctx.schedule` accepts. While no `RunnerOptions` are declared, the
 * shared options and any runner name, as before. Once they are, a union
 * keyed on `runner`: each declared runner with its own options, or no runner
 * with the shared ones.
 */
export type EnqueueOptions = [RunnerName] extends [never]
  ? SharedEnqueueOptions
  : | (SharedEnqueueOptions & { runner?: undefined })
    | {
        [Name in RunnerName]: SharedEnqueueOptions & { runner: Name } & RunnerOptions[Name]
      }[RunnerName]

/**
 * What a driver serving `Name` is handed: the shared options, and its own.
 * Its own are optional here even if declared required, because a call to the
 * app's default runner may name no runner, and then carries only the shared
 * options.
 */
export type RunnerOptionsOf<Name extends RunnerName> = SharedEnqueueOptions &
  Partial<RunnerOptions[Name]>

/**
 * Something that carries an execution request away and brings it back later.
 *
 * "Runner" rather than "queue" because not every one is a queue. BullMQ is;
 * Temporal is a workflow engine with its own history and retry semantics; an
 * inline one is a timer in this process. What they share is the shape — take a
 * deferred invocation, run it somewhere, later — and that is what this names.
 *
 * An application declares them by execution class rather than by vendor:
 *
 * ```ts
 * runners: {
 *   background: bullmq,   // quick work, retried, at-least-once
 *   durable: temporal,    // long work that must survive a deploy
 * }
 * ```
 *
 * A plugin asks for a class and never learns which product answers it, so
 * swapping Temporal for something else is an edit in one file. Retries,
 * backoff, dead letters, concurrency and priority belong to the driver, which
 * already has opinions about all of them.
 */
export interface Runner extends LifecycleHooks {
  /** Diagnostic name, used in lifecycle errors. */
  readonly name?: string
  /** Always `'runner'` for anything `defineRunner` built. */
  readonly kind?: ServiceKind
  enqueue(job: Job, options: EnqueueOptions): Promise<string>
  /**
   * Start taking jobs off the queue and running them.
   *
   * The other half of the same queue. A driver already knows its connection,
   * its queue name, its retry policy and how a job is represented; describing
   * consumption anywhere else means restating all four in a second file and
   * keeping them in step by hand.
   *
   * `run` is a callback into Praxem rather than a runtime the driver captured
   * when it was built. That is what removes the queue/runtime cycle: the driver
   * is constructible on its own, and the runtime hands it a way in at the
   * moment this process decides to consume.
   *
   * The runtime decides whether this process consumes. The driver decides how.
   *
   * Optional because a driver may be enqueue-only — a queue whose consumer is
   * a different system entirely.
   */
  consume?(run: RunJob): JobConsumer | Promise<JobConsumer>
  /**
   * Take back the job queued under `key`, if it has not started: a delayed job
   * is removed, and a repeating one stops repeating. Nothing queued under it is
   * not an error, so cancelling twice, or after the job ran, is the same as once.
   * It also frees the id of a job under `key` that already finished: `replace`
   * cancels, then enqueues under the same id, which a queue still holding the
   * finished job would ignore.
   *
   * Optional because not every queue can take work back. `unschedule` names the
   * runner when one cannot, rather than reporting a cancel that did nothing.
   */
  cancel?(key: string): Promise<void>
  /**
   * Whether a job under `key` is waiting or running, as this queue holds it:
   * `undefined` once it has finished, failed for good, been taken back, or
   * never existed. A repeating job is `'queued'` while its rule stands.
   *
   * Optional because not every queue can say. `runtime.scheduled` names the
   * runner when one cannot.
   */
  state?(key: string): Promise<ScheduledState | undefined>
}

/** Where a keyed job stands: waiting its turn, or being run. */
export type ScheduledState = 'queued' | 'running'

/**
 * How a runner hands Praxem a job: the job, the id it is stored under, and
 * what the runner knows about this delivery.
 */
export type RunJob = (job: Job, jobId: string, delivery?: Delivery) => Promise<void>

/**
 * What `runtime.runJob` takes, from what a runner hands its `run`: the job id,
 * and the attempt when the runner counts one, left out when it doesn't.
 *
 * ```ts
 * runner.consume?.((job, jobId, delivery) => runtime.runJob(job, runJobOptions(jobId, delivery)))
 * ```
 */
export function runJobOptions(jobId: string, delivery?: Delivery): { jobId: string } & Delivery {
  return { jobId, ...spreadIf('attempt', delivery?.attempt) }
}

/** What a runner knows about one delivery of a job. */
export interface Delivery {
  /**
   * Which attempt this is, from 1, as the runner counts them: BullMQ's
   * `attemptsMade + 1`. A deferral, or a redelivery after a stall, keeps the
   * number. Reaches the action as `ctx.execution.attempt`. Absent when the
   * runner doesn't count; `runJobOptions` keeps it absent.
   */
  attempt?: number
}

/**
 * A running consumer.
 *
 * A child of the queue's lifetime, closed before the queue's own connection
 * is: taking new work must stop before the thing the work runs against is
 * released.
 */
export interface JobConsumer {
  close(): Promise<void>
}

/**
 * A queue, described once — how to open it, how to put work on it, how to take
 * work off it, and how to close it.
 *
 * A builder rather than the interface itself, so each method is handed the
 * opened value and the driver never keeps its own mutable reference to one.
 * That is why these signatures take an extra first parameter that `Runner`'s
 * do not: `enqueue(transport, job, options)` here becomes `enqueue(job, options)`
 * on the built object.
 */
export interface RunnerDefinition<Value, Options extends object = EnqueueOptions> {
  name: string
  start(context: LifecycleContext): Value | Promise<Value>
  /**
   * `Options` is what this driver reads, `RunnerOptionsOf<'background'>` for
   * the runner the app names `background`. The runtime hands a runner only
   * options checked at the schedule call site for that runner, or the shared
   * options every runner accepts.
   */
  enqueue(value: Value, job: Job, options: Options): Promise<string>
  consume?(value: Value, run: RunJob): JobConsumer | Promise<JobConsumer>
  /** See `Runner.cancel`. */
  cancel?(value: Value, key: string): Promise<void>
  /** See `Runner.state`. */
  state?(value: Value, key: string): Promise<ScheduledState | undefined>
  stop?(value: Value, context: LifecycleContext): void | Promise<void>
}

/**
 * Declares a runner. Listed on `defineApp({ runners })` under the execution
 * class it serves, opened and closed by the runtime.
 *
 * It is a service — same counted starts, same lifecycle, same use-before-start
 * error — with two things a plain service does not have: somewhere to put work,
 * and somewhere to take it from. `kind: 'runner'` improves diagnostics;
 * `enqueue` and `consume` are what give it behaviour.
 *
 * On the app rather than the deployment because `runJob` resolves an action id
 * against the whole app: a consumer takes any job and may execute any action,
 * so a runner declared per-plugin would be written in one place and used from
 * another. Which runners exist is a property of the application.
 */
export function defineRunner<Value, Options extends object = EnqueueOptions>(
  typed: RunnerDefinition<Value, Options>,
): Runner {
  // Held as the general definition the runtime calls. Method parameters are
  // checked both ways, which is what lets a driver read its own options typed;
  // the schedule call site is where they were checked against this runner.
  const definition: RunnerDefinition<Value> = typed
  // The lifecycle, the counted starts and the use-before-start error are all
  // exactly a service's, so this is one rather than a second copy of them.
  const opened = defineService({
    name: definition.name,
    start: definition.start,
    ...(definition.stop ? { stop: definition.stop } : {}),
  })

  const consume = definition.consume
  const cancel = definition.cancel
  const state = definition.state

  return {
    name: definition.name,
    kind: 'runner',
    // Wrapped rather than passed through: `LifecycleHooks` declares both
    // optional, and `defineService` always supplies them.
    onStart: (context) => opened.onStart?.(context),
    onStop: (context) => opened.onStop?.(context),
    // `async` so a use-before-start rejects rather than throwing synchronously.
    // `enqueue` is declared to return a promise, and a caller that wrote
    // `.catch()` would otherwise miss the one error this can raise before the
    // driver is ever reached.
    enqueue: async (job, options) => definition.enqueue(opened(), job, options),
    ...(consume ? { consume: (run) => consume(opened(), run) } : {}),
    ...(cancel ? { cancel: async (key) => cancel(opened(), key) } : {}),
    ...(state ? { state: async (key) => state(opened(), key) } : {}),
  }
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

  <R extends ActionRef<any, any>>(
    ref: R,
    ...args: RefInputOf<R> extends NoInput
      ? [input?: RefInputOf<R>, options?: EnqueueOptions]
      : [input: RefInputOf<R>, options?: EnqueueOptions]
  ): Promise<string>

  (actionId: string, input?: unknown, options?: EnqueueOptions): Promise<string>
}

/** Which runner `unschedule` goes to: one the app declared, once it declares any. */
export interface UnscheduleOptions {
  runner?: [RunnerName] extends [never] ? string : RunnerName
}

/**
 * Take back a job scheduled under `key`, before it runs: a delayed job is
 * removed, a repeating one stops. Inside an action it waits for the commit, as
 * `schedule` does, so an action that rolls back cancels nothing. To queue
 * another in its place, schedule with `replace` instead.
 */
export type Unschedule = (key: string, options?: UnscheduleOptions) => Promise<void>

/**
 * A runner that keeps jobs in memory and runs them on a timer, in this process.
 *
 * Enough to develop against and to test scheduling without infrastructure, and
 * honest about what it is not: nothing survives a restart, so a job scheduled
 * for tomorrow does not exist after a deploy tonight, and nothing reaches a
 * second process.
 */
export function inlineRunner(): Runner {
  let counter = 0
  let runner: RunJob | undefined
  // Jobs whose timer fired before anything was consuming. Held rather than
  // dropped: one process owns both sides here, so the only way to reach this
  // is an ordering accident, and a silently discarded job is the worst
  // possible way to learn about one.
  const waiting: Array<{ job: Job; jobId: string }> = []
  // What is queued and not yet due, by id, so it can be taken back.
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  // What is running now, by id, so `state` can tell it from what is waiting.
  // Counted: a key enqueued again while it runs is dispatched again, and the
  // first run to finish must not clear the one still going.
  const running = new Map<string, number>()

  const dispatch = (job: Job, jobId: string): void => {
    if (!runner) {
      waiting.push({ job, jobId })
      return
    }
    running.set(jobId, (running.get(jobId) ?? 0) + 1)
    // In memory, with no retry: every delivery is the first.
    void runner(job, jobId, { attempt: 1 })
      .catch(() => {
        // Delivery failures belong to the driver. This one has no retry, and
        // says so rather than pretending.
      })
      .finally(() => {
        const left = (running.get(jobId) ?? 1) - 1
        if (left > 0) running.set(jobId, left)
        else running.delete(jobId)
      })
  }

  return {
    name: 'inline',
    kind: 'runner',

    async enqueue(job, options) {
      const jobId = options.key ?? `job_${++counter}`
      // The same key twice is one job, as a queue keyed on job ids keeps it.
      if (timers.has(jobId) || waiting.some((held) => held.jobId === jobId)) return jobId
      const timer = setTimeout(() => {
        timers.delete(jobId)
        dispatch(job, jobId)
      }, options.delayMs ?? 0)
      timers.set(jobId, timer)

      unrefIfPossible(timer)
      return jobId
    },

    async cancel(key) {
      clearTimeout(timers.get(key))
      timers.delete(key)
      // A job due before anything consumed it has not started either.
      for (let i = waiting.length - 1; i >= 0; i--) {
        if (waiting[i]?.jobId === key) waiting.splice(i, 1)
      }
    },

    async state(key) {
      if (running.has(key)) return 'running'
      if (timers.has(key) || waiting.some((held) => held.jobId === key)) return 'queued'
      return undefined
    },

    consume(run) {
      runner = run
      const held = waiting.splice(0)
      for (const { job, jobId } of held) dispatch(job, jobId)

      return {
        close: async () => {
          runner = undefined
        },
      }
    },
  }
}
