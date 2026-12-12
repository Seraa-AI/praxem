import type { Job as BullJob } from 'bullmq'
import { definePluginExtension, serverBinding } from '@praxem/core'
import type { Logger, Runtime, StandardSchemaV1 } from '@praxem/core'

/**
 * Which finished jobs a queue keeps, as BullMQ reads it: `true` removes them
 * all, `false` keeps them all, a number keeps that many, or an object keeps by
 * count, or by age in seconds (removing at most `limit` per cleanup).
 */
export type KeepJobs =
  boolean | number | { count: number } | { age: number; count?: number; limit?: number }

/**
 * How one queue runs its jobs. JSON, so a plugin can declare it as an
 * extension and an app can override it field by field.
 */
export interface QueueSettings {
  /** Jobs this queue runs at once, per process. BullMQ's default is 1. */
  concurrency?: number
  /** At most `max` jobs started per `duration` milliseconds, across processes. */
  limiter?: { max: number; duration: number }
  /** Runs before a job is failed for good. A terminal refusal skips the rest. */
  attempts?: number
  backoff?: { type: 'fixed' | 'exponential'; delay: number }
  removeOnComplete?: KeepJobs
  removeOnFail?: KeepJobs
  /**
   * How many times a job refused for a known while (another attempt holds its
   * request key, a newer plugin version recorded it) waits instead of spending
   * an attempt. Past it, the refusal fails like any other. Defaults to 5.
   */
  maxDeferrals?: number
}

/**
 * The names a list of fields may hold, written as a record checked against the
 * type it reads: a field the type gains and the list lacks, or the other way
 * round, fails to compile rather than being refused at boot as a misspelling.
 */
function fieldsOf<T extends Record<string, true>>(fields: T): ReadonlySet<string> {
  return new Set(Object.keys(fields))
}

const SETTING_NAMES = fieldsOf({
  concurrency: true,
  limiter: true,
  attempts: true,
  backoff: true,
  removeOnComplete: true,
  removeOnFail: true,
  maxDeferrals: true,
} satisfies Record<keyof QueueSettings, true>)

/** What a queue's hooks and handlers are given. */
export interface QueueContext {
  /** To invoke an action from a hook: alert someone, record the failure. */
  runtime: Runtime
  queue: string
  log: Logger
}

/** What happened to one job, for a queue's `on` hooks. */
export interface JobEvent extends QueueContext {
  /** Its data is `unknown`: anything can be put on a queue, so read it with a check. */
  job: BullJob<unknown, unknown>
}

export interface JobFailure extends JobEvent {
  error: Error
}

/**
 * What a queue does as its jobs finish, as Nest's `@OnWorkerEvent` does. Each
 * runs in the worker that saw it; one that throws is logged and the worker
 * carries on.
 */
export interface QueueEvents {
  completed?: (event: JobEvent) => void | Promise<void>
  /** Failed, and will be tried again. */
  failed?: (event: JobFailure) => void | Promise<void>
  /**
   * Failed for good: out of attempts, or refused in a way no attempt fixes.
   * Where a dead letter is handled.
   */
  dead?: (event: JobFailure) => void | Promise<void>
  /** Lost its worker mid-run, and offered again. */
  stalled?: (event: QueueContext & { jobId: string }) => void | Promise<void>
}

const EVENTS = fieldsOf({
  completed: true,
  failed: true,
  dead: true,
  stalled: true,
} satisfies Record<keyof QueueEvents, true>)

/**
 * Runs a job by its name instead of as a Praxem action, as a Nest
 * `@Processor` does: for work another system puts on the queue, or anything
 * that is not an action. What it returns is the job's result; what it throws
 * fails the attempt, and BullMQ's `UnrecoverableError` fails the job for good.
 */
export type JobHandler = (job: BullJob<unknown, unknown>, context: QueueContext) => unknown

/** A queue's behaviour: functions, so never part of a JSON declaration. */
export interface QueueHooks {
  on?: QueueEvents
  /** By job name. A name that is also an action's id is refused at start. */
  handlers?: Record<string, JobHandler>
}

/**
 * What a plugin declares: the queues it owns, and the one its actions go to
 * unless an action names another. At least one of the two.
 */
export type PluginQueues =
  | { queues: Record<string, QueueSettings>; default?: string }
  | { queues?: Record<string, QueueSettings>; default: string }

type Issue = StandardSchemaV1.Issue
type Path = readonly (string | number)[]

/** A name BullMQ can key Redis by, and a reader can find in a dashboard. */
const QUEUE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Refuse what is not one of `allowed`. A misspelt field would otherwise be
 * silently ignored, by this reader or by BullMQ, and a queue tuned to keep a
 * hundred jobs would keep them all.
 */
function onlyKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: Path,
  issues: Issue[],
  what: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) issues.push({ message: `is not ${what}`, path: [...path, key] })
  }
}

function count(value: unknown, path: Path, issues: Issue[], minimum: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isInteger(value) && value >= minimum) return value
  issues.push({ message: `must be a whole number, at least ${minimum}`, path })
  return undefined
}

const KEEP_FIELDS = fieldsOf({ age: true, count: true, limit: true } satisfies Record<
  keyof Extract<KeepJobs, { age: number }>,
  true
>)

function keepJobs(value: unknown, path: Path, issues: Issue[]): KeepJobs | undefined {
  if (value === undefined || typeof value === 'boolean') return value
  if (typeof value === 'number') return count(value, path, issues, 0)
  if (isRecord(value)) {
    onlyKeys(value, KEEP_FIELDS, path, issues, 'a field of kept jobs')
    const age = count(value.age, [...path, 'age'], issues, 0)
    const kept = count(value.count, [...path, 'count'], issues, 0)
    const limit = count(value.limit, [...path, 'limit'], issues, 1)
    if (age !== undefined) {
      return {
        age,
        ...(kept === undefined ? {} : { count: kept }),
        ...(limit === undefined ? {} : { limit }),
      }
    }
    if (limit !== undefined)
      issues.push({ message: 'is only read with an age', path: [...path, 'limit'] })
    if (kept !== undefined) return { count: kept }
    issues.push({ message: 'needs an age, a count, or both', path })
    return undefined
  }
  issues.push({ message: 'must be a boolean, a count, or { age, count }', path })
  return undefined
}

const LIMITER_FIELDS = fieldsOf({ max: true, duration: true } satisfies Record<
  keyof NonNullable<QueueSettings['limiter']>,
  true
>)
const BACKOFF_FIELDS = fieldsOf({ type: true, delay: true } satisfies Record<
  keyof NonNullable<QueueSettings['backoff']>,
  true
>)

/**
 * Settings read field by field into a clean object: only the fields given,
 * never one present as `undefined`, so merging what is read cannot erase a
 * default. `extra` names fields the caller reads itself.
 */
export function readSettings(
  value: unknown,
  path: Path,
  issues: Issue[],
  extra: ReadonlySet<string> = new Set(),
): QueueSettings {
  if (!isRecord(value)) {
    issues.push({ message: 'must be an object of queue settings', path })
    return {}
  }
  for (const key of Object.keys(value)) {
    if (!SETTING_NAMES.has(key) && !extra.has(key)) {
      issues.push({ message: 'is not a queue setting', path: [...path, key] })
    }
  }

  const settings: QueueSettings = {}
  const concurrency = count(value.concurrency, [...path, 'concurrency'], issues, 1)
  if (concurrency !== undefined) settings.concurrency = concurrency
  const attempts = count(value.attempts, [...path, 'attempts'], issues, 1)
  if (attempts !== undefined) settings.attempts = attempts
  const maxDeferrals = count(value.maxDeferrals, [...path, 'maxDeferrals'], issues, 0)
  if (maxDeferrals !== undefined) settings.maxDeferrals = maxDeferrals

  if (value.limiter !== undefined) {
    const limiter = value.limiter
    if (!isRecord(limiter)) {
      issues.push({ message: 'must be { max, duration }', path: [...path, 'limiter'] })
    } else {
      onlyKeys(limiter, LIMITER_FIELDS, [...path, 'limiter'], issues, 'a field of a limiter')
      const max = count(limiter.max, [...path, 'limiter', 'max'], issues, 1)
      const duration = count(limiter.duration, [...path, 'limiter', 'duration'], issues, 1)
      if (max === undefined || duration === undefined) {
        issues.push({ message: 'needs both max and duration', path: [...path, 'limiter'] })
      } else {
        settings.limiter = { max, duration }
      }
    }
  }

  if (value.backoff !== undefined) {
    const backoff = readBackoff(value.backoff, [...path, 'backoff'], issues)
    if (backoff) settings.backoff = backoff
  }

  const removeOnComplete = keepJobs(value.removeOnComplete, [...path, 'removeOnComplete'], issues)
  if (removeOnComplete !== undefined) settings.removeOnComplete = removeOnComplete
  const removeOnFail = keepJobs(value.removeOnFail, [...path, 'removeOnFail'], issues)
  if (removeOnFail !== undefined) settings.removeOnFail = removeOnFail
  return settings
}

/** A backoff BullMQ computes itself; a custom strategy is a function, so not JSON. */
export function readBackoff(value: unknown, path: Path, issues: Issue[]): QueueSettings['backoff'] {
  if (isRecord(value)) {
    onlyKeys(value, BACKOFF_FIELDS, path, issues, 'a field of a backoff')
    const delay = count(value.delay, [...path, 'delay'], issues, 0)
    if ((value.type === 'fixed' || value.type === 'exponential') && delay !== undefined) {
      return { type: value.type, delay }
    }
  }
  issues.push({ message: "must be { type: 'fixed' | 'exponential', delay }", path })
  return undefined
}

/** A queue name, refused when BullMQ or Redis would mangle it. */
export function readQueueName(value: unknown, path: Path, issues: Issue[]): string {
  if (typeof value === 'string' && QUEUE_NAME.test(value)) return value
  issues.push({
    message:
      'must be a queue name: letters, digits, `_`, `.` or `-`, starting with one of the first two',
    path,
  })
  return ''
}

/** Event hooks and handlers, checked to be what they claim: from JavaScript they may not be. */
export function readHooks(value: QueueHooks, path: Path, issues: Issue[]): void {
  for (const [event, hook] of Object.entries(value.on ?? {})) {
    if (!EVENTS.has(event) || typeof hook !== 'function') {
      issues.push({ message: 'is not a queue event hook', path: [...path, 'on', event] })
    }
  }
  for (const [jobName, handler] of Object.entries(value.handlers ?? {})) {
    if (typeof handler !== 'function') {
      issues.push({ message: 'must be a function', path: [...path, 'handlers', jobName] })
    }
  }
}

/** Issues as one message, each on its own line under the place it was found. */
export function formatIssues(subject: string, issues: readonly Issue[]): string {
  const lines = issues.map(({ message, path }) => {
    const at = (path ?? []).map((segment) =>
      typeof segment === 'object' ? String(segment.key) : String(segment),
    )
    return `  ${at.join('.') || '(options)'}: ${message}`
  })
  return `Invalid ${subject}:\n${lines.join('\n')}`
}

/** Issues as one error, or nothing when there are none. */
export function throwIssues(subject: string, issues: readonly Issue[]): void {
  if (issues.length > 0) throw new Error(formatIssues(subject, issues))
}

/**
 * What a schedule may ask of BullMQ, per job. An app offers them to its
 * plugins by declaring them under the name it registers the runner with:
 *
 * ```ts
 * declare module '@praxem/core' {
 *   interface RunnerOptions {
 *     background: BullmqJobOptions
 *   }
 * }
 * ```
 */
export interface BullmqJobOptions {
  /**
   * BullMQ's scale, 0 to 2,097,151: lower runs sooner among jobs that have a
   * priority, and every job without one (or with 0) runs before any job with
   * one. So a priority makes a job wait behind unprioritised work; to make one
   * urgent, give the others a higher number.
   */
  priority?: number
  attempts?: number
  backoff?: { type: 'fixed' | 'exponential'; delay: number }
  lifo?: boolean
  /**
   * Run on a rule instead of once: a cron `pattern`, in `tz` or the server's
   * zone, or `every` so many milliseconds. Needs a `key`, which names the
   * schedule: scheduling the key again replaces its rule, and `unschedule`
   * stops it. Each firing runs as its own intent.
   */
  repeat?: { pattern: string; tz?: string } | { every: number }
}

/** A schedule's BullMQ options, read: what BullMQ is handed, and the rule, if any. */
export interface JobOptionsRead {
  options: Omit<BullmqJobOptions, 'repeat'>
  repeat: BullmqJobOptions['repeat']
}

const MAX_PRIORITY = 2_097_151
const PATTERN_FIELDS = fieldsOf({ pattern: true, tz: true } satisfies Record<
  keyof Extract<NonNullable<BullmqJobOptions['repeat']>, { pattern: string }>,
  true
>)
const EVERY_FIELDS = fieldsOf({ every: true } satisfies Record<
  keyof Extract<NonNullable<BullmqJobOptions['repeat']>, { every: number }>,
  true
>)

function readRepeat(value: unknown, issues: Issue[]): BullmqJobOptions['repeat'] {
  const path = ['repeat']
  if (!isRecord(value)) {
    issues.push({ message: 'must be { pattern, tz? } or { every }', path })
    return undefined
  }
  if (value.every !== undefined) {
    onlyKeys(value, EVERY_FIELDS, path, issues, 'a field of an `every` rule')
    const every = count(value.every, [...path, 'every'], issues, 1)
    return every === undefined ? undefined : { every }
  }
  // A misspelt `timezone` would otherwise fire the rule in the server's zone.
  onlyKeys(value, PATTERN_FIELDS, path, issues, 'a field of a `pattern` rule')
  if (typeof value.pattern !== 'string' || value.pattern === '') {
    issues.push({ message: 'must be a cron pattern', path: [...path, 'pattern'] })
    return undefined
  }
  if (value.tz === undefined) return { pattern: value.pattern }
  if (typeof value.tz === 'string') return { pattern: value.pattern, tz: value.tz }
  issues.push({ message: 'must be a time zone name', path: [...path, 'tz'] })
  return undefined
}

/**
 * A schedule's own BullMQ options, read field by field. They arrive typed
 * only as far as the app declared them, and BullMQ would take a wrong one
 * without a word.
 */
export function readJobOptions(value: BullmqJobOptions, issues: Issue[]): JobOptionsRead {
  const options: Omit<BullmqJobOptions, 'repeat'> = {}
  const priority = count(value.priority, ['priority'], issues, 0)
  if (priority !== undefined) {
    if (priority > MAX_PRIORITY) {
      issues.push({ message: `must be at most ${MAX_PRIORITY}`, path: ['priority'] })
    } else {
      options.priority = priority
    }
  }
  const attempts = count(value.attempts, ['attempts'], issues, 1)
  if (attempts !== undefined) options.attempts = attempts
  if (value.backoff !== undefined) {
    const backoff = readBackoff(value.backoff, ['backoff'], issues)
    if (backoff) options.backoff = backoff
  }
  if (value.lifo !== undefined) {
    if (typeof value.lifo === 'boolean') options.lifo = value.lifo
    else issues.push({ message: 'must be a boolean', path: ['lifo'] })
  }
  const repeat = value.repeat === undefined ? undefined : readRepeat(value.repeat, issues)
  return { options, repeat }
}

/** A Standard Schema over a reader, so core validates a payload as it does any other. */
function schemaOver<Out>(read: (value: unknown, issues: Issue[]) => Out): StandardSchemaV1<Out> {
  return {
    '~standard': {
      version: 1,
      vendor: 'praxem-bullmq',
      validate: (value) => {
        const issues: Issue[] = []
        const output = read(value, issues)
        return issues.length > 0 ? { issues } : { value: output }
      },
    },
  }
}

const DECLARATION_FIELDS = fieldsOf({ queues: true, default: true } satisfies Record<
  keyof PluginQueues,
  true
>)

const pluginQueuesSchema = schemaOver<PluginQueues>((value, issues) => {
  if (!isRecord(value)) {
    issues.push({ message: 'must be { queues, default }', path: [] })
    return { default: '' }
  }
  onlyKeys(value, DECLARATION_FIELDS, [], issues, 'part of a queue declaration')
  const fallback =
    value.default === undefined ? undefined : readQueueName(value.default, ['default'], issues)
  if (value.queues === undefined) {
    if (fallback !== undefined) return { default: fallback }
    issues.push({ message: 'declares no queue and routes nothing', path: [] })
    return { default: '' }
  }
  if (!isRecord(value.queues)) {
    issues.push({ message: 'must map queue names to their settings', path: ['queues'] })
    return { default: '' }
  }
  const declared: Record<string, QueueSettings> = {}
  for (const [name, settings] of Object.entries(value.queues)) {
    readQueueName(name, ['queues', name], issues)
    declared[name] = readSettings(settings, ['queues', name], issues)
  }
  return fallback === undefined ? { queues: declared } : { queues: declared, default: fallback }
})

/** A plugin's hooks and handlers, by queue name: the server half of `queues`. */
export const queueHooks = serverBinding<Record<string, QueueHooks>>()

/**
 * The queues a plugin owns, and where its actions go:
 *
 * ```ts
 * definePlugin({
 *   id: 'mail',
 *   extensions: [
 *     queues(
 *       { queues: { email: { concurrency: 2 } }, default: 'email' },
 *       // Optional: hooks and handlers, built from the app's services.
 *       {
 *         server: ({ alerts }: { alerts: Service<Alerts> }) => ({
 *           email: { on: { dead: ({ job, error }) => alerts().page(job.name, error) } },
 *         }),
 *       },
 *     ),
 *   ],
 * })
 * ```
 *
 * Declared with the work rather than in the app, so installing the plugin
 * brings its queue. The app can still tune or reroute it: what `bullmq()` is
 * given for a queue wins over what a plugin declared, and its hooks run
 * beside the plugin's.
 */
export const queues = definePluginExtension({
  id: 'praxem.bullmq.queues',
  schema: pluginQueuesSchema,
  server: queueHooks,
})

/**
 * The queue one action's jobs go to, over its plugin's default:
 *
 * ```ts
 * digest: action({ extensions: [queue('digests')], execute: … })
 * ```
 */
export const queue = definePluginExtension({
  id: 'praxem.bullmq.queue',
  schema: schemaOver<string>((value, issues) => readQueueName(value, [], issues)),
  targets: ['action'],
})
