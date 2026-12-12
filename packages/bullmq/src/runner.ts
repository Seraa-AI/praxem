import { randomUUID } from 'node:crypto'
import {
  DelayedError,
  Queue,
  UnrecoverableError,
  Worker,
  type ConnectionOptions,
  type Job as BullJob,
  type JobsOptions,
} from 'bullmq'
import { RuntimeError, defineRunner, isJob, isTerminal, retryAfterOf, spreadIf } from '@praxem/core'
import type {
  BuiltinEnqueueOptions,
  Delivery,
  Job,
  Logger,
  Runner,
  Runtime,
  StandardSchemaV1,
} from '@praxem/core'
import { jobIdOf, keyOf } from './keys'
import {
  DEFAULT_MAX_DEFERRALS,
  checkOptions,
  planFrom,
  type BullmqOptions,
  type QueuePlan,
  type ResolvedSettings,
} from './plan'
import {
  formatIssues,
  readJobOptions,
  type BullmqJobOptions,
  type QueueContext,
  type QueueEvents,
} from './queues'

/** `redis://user:pass@host:port/db`, as BullMQ's connection options. */
export function connectionFromUrl(url: string): ConnectionOptions {
  const parsed = new URL(url)
  const db = parsed.pathname.slice(1)
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 6379),
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(db ? { db: Number(db) } : {}),
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
  }
}

/** A queue's settings as the defaults BullMQ applies to every job added to it. */
function jobDefaults(settings: ResolvedSettings): JobsOptions {
  return {
    attempts: settings.attempts,
    backoff: settings.backoff,
    removeOnComplete: settings.removeOnComplete,
    removeOnFail: settings.removeOnFail,
  }
}

/** What this driver keeps on a job beside Praxem's own fields. */
export type Queued = Job & { deferrals?: number }

/** Core's check of a job, and this driver's one field beside it. */
function isQueued(data: unknown): data is Queued {
  if (!isJob(data)) return false
  return !('deferrals' in data) || typeof data.deferrals === 'number'
}

/**
 * Run one job, and tell BullMQ what its failure means. Praxem says whether
 * repeating can help; BullMQ owns how often and how far apart.
 *
 * - A terminal refusal (validation, forbidden, not found) is unrecoverable:
 *   the remaining attempts would refuse the same way.
 * - A refusal with a known while (`retryAfterOf`) waits that long without
 *   spending an attempt, up to `maxDeferrals` times (5 unless given), so work
 *   refused because another attempt holds its request key outwaits the claim
 *   instead of racing a retry budget against it.
 * - Anything else fails the attempt, and BullMQ's backoff decides the next.
 *
 * `bullmq()` calls it for every Praxem job. Exported for a `Worker` of your
 * own, built with options this package does not offer; its `run` is
 * `(job, jobId, delivery) => runtime.runJob(job, runJobOptions(jobId, delivery))`.
 */
export async function deliver(
  run: (job: Job, jobId: string, delivery?: Delivery) => Promise<unknown>,
  bullJob: BullJob<unknown, unknown>,
  token: string | undefined,
  options: { maxDeferrals?: number } = {},
): Promise<void> {
  const data = bullJob.data
  if (!isQueued(data) || bullJob.id === undefined) {
    throw new UnrecoverableError(
      `Job "${bullJob.id}" on "${bullJob.queueName}" is not a Praxem job.`,
    )
  }
  const { deferrals = 0, ...job } = data
  try {
    // The key the runtime chose, so the request key matches every other runner's.
    // BullMQ counts an attempt once it ends, so this one is the next.
    await run(job, keyOf(bullJob.id), { attempt: bullJob.attemptsMade + 1 })
  } catch (error) {
    if (isTerminal(error)) {
      throw new UnrecoverableError(error instanceof Error ? error.message : String(error))
    }
    const retryAfterMs = retryAfterOf(error)
    const maxDeferrals = options.maxDeferrals ?? DEFAULT_MAX_DEFERRALS
    if (retryAfterMs === undefined || token === undefined || deferrals >= maxDeferrals) throw error
    await bullJob.updateData({ ...data, deferrals: deferrals + 1 })
    await bullJob.moveToDelayed(Date.now() + retryAfterMs, token)
    throw new DelayedError()
  }
}

/** Whether the job under an id is this replacement. */
function isArming(job: BullJob<unknown, unknown> | undefined, arming: string): boolean {
  const data = job?.data
  return isJob(data) && data.arming === arming
}

/**
 * Queue a replacement, and make sure it is the job that stands under its id.
 *
 * BullMQ keeps the first job added under an id and quietly drops the next.
 * The runtime cancels before it replaces, but a cancel cannot take back a job
 * that is running, nor one that finished after the cancel, and the
 * replacement would then be dropped with nothing said. So the job under the
 * id is read back after the add:
 *
 * - ours, or none at all (it ran or was taken back since): done;
 * - one that is running: the enqueue fails, and the caller hears it;
 * - any other: it is cleared, ours is added once more, and if another
 *   replacement got there first that one stands, and the enqueue fails.
 *
 * Nothing is removed unless ours is added straight after, so two processes
 * replacing one key at once leave one replacement standing, never none.
 */
async function addReplacement(
  target: Queue<unknown, unknown>,
  job: Job & { arming: string },
  id: string,
  options: JobsOptions,
): Promise<void> {
  const add = () => target.add(job.actionId, job, { ...options, jobId: id })
  await add()
  const standing = await target.getJob(id)
  if (!standing || isArming(standing, job.arming)) return

  const state = await standing.getState()
  if (state === 'active') {
    throw new Error(
      `Cannot replace "${keyOf(id)}" on queue "${target.name}" while the job under it is ` +
        'running. A transactional outbox queues the replacement once it finishes.',
    )
  }
  // Gone since it was read: nothing to clear.
  if (state !== 'unknown') await standing.remove()
  await add()
  const now = await target.getJob(id)
  if (!now || isArming(now, job.arming)) return
  throw new Error(
    `Cannot replace "${keyOf(id)}" on queue "${target.name}": another replacement under ` +
      'the same key was queued at the same moment, and stands.',
  )
}

/** The codes a socket gives when Redis cannot be reached, or stops answering. */
const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'EPIPE',
])

/**
 * Whether an error says Redis is out of reach, rather than that something
 * went wrong in reach of it. A queue and a worker both pass on every error
 * their connections raise, so an outage arrives as one per reconnect attempt.
 */
function isConnectionError(error: Error): boolean {
  const code = 'code' in error ? error.code : undefined
  return (
    (typeof code === 'string' && CONNECTION_CODES.has(code)) ||
    error.message === 'Connection is closed.' ||
    error.message.includes('ECONNREFUSED')
  )
}

interface Opened {
  plan: QueuePlan
  queues: ReadonlyMap<string, Queue<unknown, unknown>>
  log: Logger
  runtime: Runtime
}

/** The runner, and the queues it opened, as Nest's `@InjectQueue` gives them. */
export interface BullmqRunner extends Runner {
  /**
   * The BullMQ queue by its name, once the runner has started: to add a job a
   * `handlers` entry runs, or to read counts for a health check. Praxem's own
   * work goes through `ctx.schedule`, which routes and keys it; its jobs are
   * stored under an encoding of their key, so look them up through Praxem.
   */
  queue(name: string): Queue<unknown, unknown>
  /**
   * Stop this process's workers taking new jobs: one queue's, or every
   * queue's. Resolves once the jobs they were running have finished.
   *
   * In the process, not in Redis: BullMQ's `queue.pause()` is a flag in Redis
   * that every worker everywhere obeys, and that a flush clears. This one is
   * for a test harness that pauses before the app starts and flushes between
   * tests, or a process draining before it stops. Called before the runner
   * consumes, its workers open paused.
   */
  pause(queue?: string): Promise<void>
  /** Let this process's workers take jobs again: one queue's, or every queue's. */
  resume(queue?: string): Promise<void>
}

/** Calls one hook, so a hook that throws is reported and the worker carries on. */
async function safely(log: Logger, queueName: string, event: string, call: () => unknown) {
  try {
    await call()
  } catch (error) {
    log.error('runner.hook-failed', `A "${event}" hook on queue "${queueName}" threw.`, {
      error,
      queue: queueName,
    })
  }
}

/** How often one queue may say it cannot reach Redis: once a minute, not once a retry. */
const UNREACHABLE_EVERY_MS = 60_000

/**
 * BullMQ as the app's runner, with as many queues as its plugins declare:
 *
 * ```ts
 * defineApp({
 *   plugins: [todos, mail],
 *   runners: {
 *     background: bullmq({
 *       connection: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
 *       queues: { email: { concurrency: 4 } }, // tune what mail declared
 *     }),
 *   },
 * })
 * ```
 *
 * Plugins never name a queue at the call site: `ctx.schedule(mail.send, …)`
 * goes wherever `mail.send` is routed. The first match wins: the app's
 * `queues[name].actions`, the action's `queue` extension, its plugin's
 * `queues` default, then `defaultQueue`. Each queue has its own worker,
 * concurrency and rate limit, and BullMQ's job name is the action id, so a
 * dashboard reads in the app's own words.
 */
export function bullmq(options: BullmqOptions): BullmqRunner {
  // Checked now, so a misspelt setting fails where the app is defined.
  const checked = checkOptions(options)
  const connection =
    typeof options.connection === 'string'
      ? connectionFromUrl(options.connection)
      : options.connection
  const base = { connection, ...spreadIf('prefix', options.prefix) }

  // Kept for `queue(name)`, which is read outside any runner method.
  let started: Opened | undefined
  // What this process holds paused: with `all`, every queue but those in
  // `except`; without, the queues in `only`. Exceptions by name rather than a
  // list of every queue, so it holds before the app says which queues exist.
  // Read when workers open, so a pause can come before the runner consumes.
  let all = false
  const only = new Set<string>()
  const except = new Set<string>()
  const isPaused = (name: string) => (all ? !except.has(name) : only.has(name))
  /** This process's workers, by queue, and whether each has begun taking jobs. */
  const working = new Map<string, { worker: Worker<unknown, unknown>; begun: boolean }>()
  const unknownQueue = (method: string, name: string, known: Iterable<string>) =>
    new Error(
      `bullmq().${method}("${name}"): no such queue. This app has ${[...known].join(', ')}.`,
    )
  // Before the runner starts no queue is known; a name given then is checked
  // when it does, in `start`.
  const checkQueue = (method: string, name: string) => {
    if (started && !started.queues.has(name))
      throw unknownQueue(method, name, started.queues.keys())
  }
  const lastUnreachable = new Map<string, number>()
  /**
   * One line a minute per queue while Redis is out of reach, and every other
   * failure every time, under what it is: a lost lock, a result BullMQ could
   * not store, a repeating job it could not schedule again.
   */
  const report = (log: Logger, name: string, source: 'queue' | 'worker', error: Error) => {
    if (!isConnectionError(error)) {
      log.error('runner.worker-error', `BullMQ's ${source} for queue "${name}" failed.`, {
        error,
        queue: name,
      })
      return
    }
    const now = Date.now()
    if (now - (lastUnreachable.get(name) ?? -Infinity) < UNREACHABLE_EVERY_MS) return
    lastUnreachable.set(name, now)
    log.error(
      'runner.unreachable',
      `BullMQ queue "${name}" cannot reach Redis. Check the connection given to bullmq().`,
      { error, queue: name },
    )
  }

  const runner = defineRunner<Opened, BuiltinEnqueueOptions & BullmqJobOptions>({
    name: 'bullmq',

    // The app is read here, the first moment a runner sees it: plugins declare
    // their queues, so which queues exist is known only once they are installed.
    start: ({ runtime, log }) => {
      const plan = planFrom(runtime.app, checked)
      // A queue named to `pause` or `resume` before the queues were known,
      // checked before anything is opened that a refusal would leave open.
      for (const name of [...only, ...except]) {
        if (!plan.queues.has(name)) throw unknownQueue('pause', name, plan.queues.keys())
      }
      const opened = new Map<string, Queue<unknown, unknown>>()
      for (const [name, { settings }] of plan.queues) {
        const producer = new Queue(name, { ...base, defaultJobOptions: jobDefaults(settings) })
        producer.on('error', (error) => report(log, name, 'queue', error))
        opened.set(name, producer)
      }
      started = { plan, queues: opened, log, runtime }
      return started
    },

    enqueue: async ({ plan, queues: opened }, job, enqueue) => {
      const name = plan.routes.get(job.actionId) ?? plan.defaultQueue
      const target = opened.get(name)
      if (!target) throw new Error(`BullMQ queue "${name}" for "${job.actionId}" is not open.`)

      // Refused as terminal: no retry of this job would take these options,
      // so an outbox drops it, said, rather than offering it every pass.
      const issues: StandardSchemaV1.Issue[] = []
      const { options: perJob, repeat } = readJobOptions(enqueue, issues)
      if (repeat !== undefined && enqueue.key === undefined) {
        issues.push({ message: 'needs a key: it names the schedule', path: ['repeat'] })
      }
      if (repeat !== undefined && enqueue.delayMs !== undefined) {
        issues.push({ message: 'cannot be delayed: its rule says when', path: ['delayMs'] })
      }
      if (issues.length > 0) {
        throw new RuntimeError(
          'bad_request',
          formatIssues(`BullMQ options for "${job.actionId}"`, issues),
          { retryable: false },
        )
      }

      if (repeat !== undefined && enqueue.key !== undefined) {
        // One scheduler per key: scheduling the key again replaces its rule.
        await target.upsertJobScheduler(jobIdOf(enqueue.key), repeat, {
          name: job.actionId,
          data: job,
          opts: perJob,
        })
        return enqueue.key
      }

      // Every job has a key of Praxem's, never BullMQ's per-queue counter: a
      // counter restarts on each queue, so two queues' job 1 would share a
      // request key, and the id `enqueue` returned would not cancel anything.
      const key = enqueue.key ?? `job_${randomUUID()}`
      const queued = { ...perJob, ...spreadIf('delay', enqueue.delayMs) }
      const { arming } = job
      if (arming === undefined) {
        // The key as the job id: an intent enqueued twice is queued once.
        await target.add(job.actionId, job, { ...queued, jobId: jobIdOf(key) })
      } else {
        await addReplacement(target, { ...job, arming }, jobIdOf(key), queued)
      }
      return key
    },

    consume: ({ plan, log, runtime }, run) => {
      const workers = plan.consumed.flatMap((name) => {
        const planned = plan.queues.get(name)
        if (!planned) return []
        const { settings, handlers, on } = planned
        const context: QueueContext = { runtime, queue: name, log }
        const begins = !isPaused(name)
        const notify = (event: keyof QueueEvents, call: (hooks: QueueEvents) => unknown) =>
          Promise.all(on.map((hooks) => safely(log, name, event, () => call(hooks))))

        const worker = new Worker<unknown, unknown>(
          name,
          async (job, token) => {
            // A job by a handler's name is the handler's; anything else is Praxem's.
            const handler = handlers.get(job.name)
            if (handler) return handler(job, context)
            return deliver(run, job, token, { maxDeferrals: settings.maxDeferrals })
          },
          {
            ...base,
            concurrency: settings.concurrency ?? 1,
            ...spreadIf('limiter', settings.limiter),
            // Paused before it opened: it waits for `resume` to take a job.
            autorun: begins,
          },
        )
        working.set(name, { worker, begun: begins })
        worker.on('error', (error) => report(log, name, 'worker', error))
        worker.on('completed', (job) => {
          void notify('completed', (hooks) => hooks.completed?.({ ...context, job }))
        })
        worker.on('failed', (job, error) => {
          if (!job) return
          const fields = {
            error,
            queue: name,
            actionId: job.name,
            ...spreadIf('jobId', job.id),
            attempt: job.attemptsMade,
          }
          // Failed for good: out of attempts, or refused in a way no attempt
          // fixes. BullMQ counts the attempt before it says the job failed.
          const dead =
            error instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1)
          const failure = { ...context, job, error }
          if (dead) {
            log.error('runner.job-dead', `"${job.name}" failed for good.`, fields)
            void notify('dead', (hooks) => hooks.dead?.(failure))
          } else {
            log.warn('runner.job-failed', `"${job.name}" failed and will be retried.`, fields)
            void notify('failed', (hooks) => hooks.failed?.(failure))
          }
        })
        worker.on('stalled', (jobId) => {
          log.warn('runner.job-stalled', 'A job lost its worker and is offered again.', {
            queue: name,
            jobId,
          })
          void notify('stalled', (hooks) => hooks.stalled?.({ ...context, jobId }))
        })
        return [worker]
      })
      // Each worker finishes the jobs it holds before closing, for as long as
      // `closeTimeoutMs` allows. Past that, stopping goes on without it:
      // BullMQ's close waits on Redis and, while Redis is out of reach, never
      // returns, and no forced close or disconnect releases it once begun.
      const closeTimeoutMs = options.closeTimeoutMs ?? 30_000
      return {
        close: async () => {
          for (const worker of workers) working.delete(worker.name)
          await Promise.all(
            workers.map(async (worker) => {
              let timer: ReturnType<typeof setTimeout> | undefined
              const timedOut = new Promise<'timeout'>((resolve) => {
                timer = setTimeout(() => resolve('timeout'), closeTimeoutMs)
              })
              const closing = worker.close().then((): 'closed' => 'closed')
              const outcome = await Promise.race([closing, timedOut])
              clearTimeout(timer)
              if (outcome === 'closed') return
              // Left to finish, or not, on its own; the process ends it.
              closing.catch(() => {})
              log.warn(
                'runner.close-abandoned',
                `BullMQ's worker for queue "${worker.name}" did not stop within ` +
                  `${closeTimeoutMs} ms; stopping without it. Its jobs are offered again ` +
                  'once BullMQ sees the worker gone.',
                { queue: worker.name },
              )
            }),
          )
        },
      }
    },

    // The key's queue is not recorded anywhere a cancel can read, and the
    // action that would say is not passed, so every queue is asked. A job
    // already running is not taken back; a replacement queued behind it says so.
    cancel: async ({ queues: opened }, key) => {
      const id = jobIdOf(key)
      await Promise.all(
        [...opened.values()].map(async (producer) => {
          await producer.removeJobScheduler(id)
          await producer.remove(id)
        }),
      )
    },

    // Asked of every queue, as a cancel is: the key's queue isn't recorded.
    // A key names one intent, so normally one queue holds it; the first live
    // job found answers.
    state: async ({ queues: opened }, key) => {
      const id = jobIdOf(key)
      for (const producer of opened.values()) {
        // A repeating job is queued for as long as its rule stands.
        if (await producer.getJobScheduler(id)) return 'queued'
        const job = await producer.getJob(id)
        if (!job) continue
        const state = await job.getState()
        if (state === 'active') return 'running'
        if (
          state === 'waiting' ||
          state === 'delayed' ||
          state === 'prioritized' ||
          state === 'waiting-children'
        ) {
          return 'queued'
        }
      }
      return undefined
    },

    stop: async ({ queues: opened }) => {
      started = undefined
      lastUnreachable.clear()
      await Promise.all([...opened.values()].map((producer) => producer.close()))
    },
  })

  /** Start one queue's worker in this process, or let a paused one carry on. */
  const startOrResume = (name: string) => {
    const held = working.get(name)
    if (!held) return
    if (held.begun) {
      held.worker.resume()
      return
    }
    held.begun = true
    // Settles when the worker first pauses or closes; after a pause, BullMQ's
    // `resume` restarts its loop itself. So this sees a failure to begin.
    held.worker.run().catch((error: unknown) => {
      if (started && error instanceof Error) report(started.log, name, 'worker', error)
    })
  }

  return Object.assign(runner, {
    pause: async (name?: string): Promise<void> => {
      if (name === undefined) {
        all = true
        only.clear()
        except.clear()
      } else {
        checkQueue('pause', name)
        if (all) except.delete(name)
        else only.add(name)
      }
      const names = name === undefined ? [...working.keys()] : [name]
      await Promise.all(
        names.map(async (each) => {
          const held = working.get(each)
          // Not yet taking jobs: there is nothing to stop.
          if (held?.begun) await held.worker.pause()
        }),
      )
    },
    resume: async (name?: string): Promise<void> => {
      if (name === undefined) {
        all = false
        only.clear()
        except.clear()
      } else {
        checkQueue('resume', name)
        // Every queue paused at once, one resumed: the rest stay paused.
        if (all) except.add(name)
        else only.delete(name)
      }
      for (const each of name === undefined ? [...working.keys()] : [name]) {
        if (!isPaused(each)) startOrResume(each)
      }
    },
    queue: (name: string): Queue<unknown, unknown> => {
      if (!started) throw new Error(`bullmq().queue("${name}") was read before the runner started.`)
      const opened = started.queues.get(name)
      if (!opened) {
        throw new Error(
          `bullmq().queue("${name}"): no such queue. This app has ${[...started.queues.keys()].join(', ')}.`,
        )
      }
      return opened
    },
  })
}
