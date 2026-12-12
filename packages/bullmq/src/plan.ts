import type { ConnectionOptions } from 'bullmq'
import { spreadIf } from '@praxem/core'
import type { Action, ActionRef, App, StandardSchemaV1 } from '@praxem/core'
import {
  queue,
  queueHooks,
  queues,
  readHooks,
  readQueueName,
  readSettings,
  throwIssues,
  type JobHandler,
  type QueueEvents,
  type QueueHooks,
  type QueueSettings,
} from './queues'

type ActionLike = Action | ActionRef<StandardSchemaV1 | undefined, StandardSchemaV1 | undefined>

/** A queue the app declares or tunes, the actions it takes, and its hooks. */
export type AppQueue = QueueSettings & QueueHooks & { actions?: readonly ActionLike[] }

export interface BullmqOptions {
  /** A `redis://` or `rediss://` URL, or BullMQ's own connection options. */
  connection: string | ConnectionOptions
  /** BullMQ's key prefix in Redis. Defaults to BullMQ's, `bull`. */
  prefix?: string
  /** Where an action goes when nothing routes it. Defaults to `praxem`. */
  defaultQueue?: string
  /** Settings every queue starts from, under what a plugin or the app gives it. */
  defaults?: QueueSettings
  /**
   * The deployment's word on queues. A queue named here takes these settings
   * over a plugin's, and the actions it lists go to it whatever their plugin
   * says: where work runs is a fact of the deployment as much as the plugin.
   */
  queues?: Record<string, AppQueue>
  /**
   * How long stopping waits for a worker to finish the jobs it holds, in
   * milliseconds, before going on without it. 30 seconds by default. A job
   * left this way is offered again once BullMQ sees its worker gone, and runs
   * under the same request key. Without a bound, a worker that cannot reach
   * Redis would never finish stopping.
   */
  closeTimeoutMs?: number
  /**
   * The queues this process works. Every queue by default; a worker process
   * dedicated to one queue names it, and the others leave it alone. An empty
   * list works none: a process that only queues.
   */
  consume?: readonly string[]
}

/** The settings every queue has, from the package if nothing else gives them. */
type Defaulted = 'attempts' | 'backoff' | 'removeOnComplete' | 'removeOnFail' | 'maxDeferrals'

/** A queue's settings with the package's defaults under them. */
export type ResolvedSettings = QueueSettings & Required<Pick<QueueSettings, Defaulted>>

/** Where every queue starts. A job that fails is kept a week, so someone can look. */
const PACKAGE_DEFAULTS: Required<Pick<QueueSettings, Defaulted>> = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 1_000 },
  removeOnComplete: { age: 3_600, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 3_600 },
  maxDeferrals: 5,
}

/** How many times a refusal with a known while is waited out, unless a queue says. */
export const DEFAULT_MAX_DEFERRALS = PACKAGE_DEFAULTS.maxDeferrals

const DEFAULT_QUEUE = 'praxem'

/** A queue as the app gave it, checked: settings clean, actions and hooks apart. */
interface CheckedAppQueue {
  settings: QueueSettings
  actions: readonly ActionLike[]
  hooks: QueueHooks
}

/** `BullmqOptions`, checked once, with nothing present as `undefined`. */
export interface CheckedOptions {
  defaults: QueueSettings
  queues: ReadonlyMap<string, CheckedAppQueue>
  defaultQueue: string
  consume: readonly string[] | undefined
}

/** What an app's queue entry has beyond settings, kept in step with `AppQueue`. */
const APP_QUEUE_FIELDS: ReadonlySet<string> = new Set(
  Object.keys({ actions: true, on: true, handlers: true } satisfies Record<
    Exclude<keyof AppQueue, keyof QueueSettings>,
    true
  >),
)

/**
 * Check the options once, refusing whatever is wrong in one error. Settings
 * are the reader's output, never the raw object, so `{ attempts: undefined }`
 * leaves the default standing rather than spreading over it.
 */
export function checkOptions(options: BullmqOptions): CheckedOptions {
  const issues: StandardSchemaV1.Issue[] = []
  const defaultQueue =
    options.defaultQueue === undefined
      ? DEFAULT_QUEUE
      : readQueueName(options.defaultQueue, ['defaultQueue'], issues)
  const defaults =
    options.defaults === undefined ? {} : readSettings(options.defaults, ['defaults'], issues)

  const checked = new Map<string, CheckedAppQueue>()
  for (const [name, entry] of Object.entries(options.queues ?? {})) {
    readQueueName(name, ['queues', name], issues)
    // From JavaScript an entry can be anything; refused here, not as a TypeError below.
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      issues.push({ message: 'must be an object of queue settings', path: ['queues', name] })
      continue
    }
    const settings = readSettings(entry, ['queues', name], issues, APP_QUEUE_FIELDS)
    readHooks(entry, ['queues', name], issues)
    checked.set(name, {
      settings,
      actions: entry.actions ?? [],
      hooks: { ...spreadIf('on', entry.on), ...spreadIf('handlers', entry.handlers) },
    })
  }

  let consume: string[] | undefined
  if (options.consume !== undefined) {
    if (!Array.isArray(options.consume)) {
      issues.push({ message: 'must be a list of queue names', path: ['consume'] })
    } else {
      consume = options.consume.map((name, index) =>
        readQueueName(name, ['consume', index], issues),
      )
      // Two workers on one queue would double its concurrency, unasked.
      const named = consume.filter((name) => name !== '')
      if (new Set(named).size !== named.length) {
        issues.push({ message: 'names a queue twice', path: ['consume'] })
      }
    }
  }
  if (
    options.closeTimeoutMs !== undefined &&
    !(Number.isInteger(options.closeTimeoutMs) && options.closeTimeoutMs >= 0)
  ) {
    issues.push({ message: 'must be a whole number of milliseconds', path: ['closeTimeoutMs'] })
  }
  throwIssues('bullmq() options', issues)
  return { defaults, queues: checked, defaultQueue, consume }
}

/** One queue: what it is set to, and what runs beside its jobs. */
export interface PlannedQueue {
  settings: ResolvedSettings
  handlers: ReadonlyMap<string, JobHandler>
  /** The plugins' hooks first, in plugin order, then the app's. */
  on: readonly QueueEvents[]
}

/** Every queue, and where each action goes. */
export interface QueuePlan {
  queues: ReadonlyMap<string, PlannedQueue>
  /** Action id to queue name, for every action the app registers. */
  routes: ReadonlyMap<string, string>
  defaultQueue: string
  /** The queues this process works. */
  consumed: readonly string[]
}

type PlannedApp = Pick<App, 'plugins' | 'actions' | 'pluginOf' | 'services'>

/** `planFrom`, for options not yet checked. */
export function planQueues(app: PlannedApp, options: BullmqOptions): QueuePlan {
  return planFrom(app, checkOptions(options))
}

/**
 * Resolve the app's queues once, at start. Everything that could send a job
 * nowhere, or to two places, is refused here rather than by the first job.
 *
 * Routing, first match wins: the app's `queues[name].actions`, the action's
 * `queue` extension, its plugin's `queues` default, `defaultQueue`.
 */
export function planFrom(app: PlannedApp, options: CheckedOptions): QueuePlan {
  // Own properties only: a queue or handler named `constructor` must not find
  // an object's prototype.
  const actionOf = (id: string) => (Object.hasOwn(app.actions, id) ? app.actions[id] : undefined)

  // Two plugins declaring one queue would each believe their settings stand.
  // The app may settle it by declaring the queue itself, and then only the
  // app's settings stand.
  const declared = new Map<string, { settings: QueueSettings; owner: string }>()
  const contested = new Set<string>()
  for (const plugin of app.plugins) {
    for (const [name, settings] of Object.entries(queues.get(plugin)?.queues ?? {})) {
      const other = declared.get(name)
      if (other) {
        if (!options.queues.has(name)) {
          throw new Error(
            `Queue "${name}" is declared by plugins "${other.owner}" and "${plugin.id}". ` +
              'Declare it in bullmq({ queues }) to say which settings stand.',
          )
        }
        contested.add(name)
      }
      declared.set(name, { settings, owner: plugin.id })
    }
  }

  const planned = new Map<
    string,
    { settings: ResolvedSettings; handlers: Map<string, JobHandler>; on: QueueEvents[] }
  >()
  for (const name of new Set([
    options.defaultQueue,
    ...declared.keys(),
    ...options.queues.keys(),
  ])) {
    planned.set(name, {
      settings: {
        ...PACKAGE_DEFAULTS,
        ...options.defaults,
        ...(contested.has(name) ? {} : declared.get(name)?.settings),
        ...options.queues.get(name)?.settings,
      },
      handlers: new Map(),
      on: [],
    })
  }

  const routes = new Map<string, string>()
  for (const [name, { actions }] of options.queues) {
    for (const action of actions) {
      const registered = actionOf(action.id)
      const same = action.kind === 'action' ? registered === action : registered?.ref === action
      if (!same) {
        throw new Error(
          `bullmq({ queues: { ${name} } }) routes "${action.id || 'an action'}", ` +
            'which is not registered in this app. Import the action, or the contract it implements.',
        )
      }
      const before = routes.get(action.id)
      if (before !== undefined && before !== name) {
        throw new Error(`"${action.id}" is routed to queues "${before}" and "${name}".`)
      }
      routes.set(action.id, name)
    }
  }
  for (const [id, action] of Object.entries(app.actions)) {
    if (routes.has(id)) continue
    const plugin = app.pluginOf[id]
    const target =
      queue.get(action) ??
      (plugin ? queues.get(plugin)?.default : undefined) ??
      options.defaultQueue
    if (!planned.has(target)) {
      throw new Error(
        `"${id}" goes to queue "${target}", which no plugin declares and bullmq({ queues }) ` +
          'does not name.',
      )
    }
    routes.set(id, target)
  }

  const addHooks = (owner: string, name: string, { on, handlers = {} }: QueueHooks) => {
    const held = planned.get(name)
    if (!held) throw new Error(`${owner} hooks queue "${name}", which nothing declares.`)
    if (on) held.on.push(on)
    for (const [jobName, handler] of Object.entries(handlers)) {
      // A job by this name could be either, and nothing would say which ran.
      if (actionOf(jobName)) {
        throw new Error(`${owner} handles "${jobName}" on "${name}", which is an action's id.`)
      }
      if (held.handlers.has(jobName)) {
        throw new Error(`"${jobName}" on queue "${name}" has two handlers.`)
      }
      held.handlers.set(jobName, handler)
    }
  }
  for (const plugin of app.plugins) {
    for (const [name, hooks] of Object.entries(queueHooks.of(plugin, { app }) ?? {})) {
      addHooks(`Plugin "${plugin.id}"`, name, hooks)
    }
  }
  for (const [name, { hooks }] of options.queues) addHooks('bullmq({ queues })', name, hooks)

  const consumed = options.consume ?? [...planned.keys()]
  for (const name of consumed) {
    if (!planned.has(name)) {
      throw new Error(`bullmq({ consume }) names queue "${name}", which nothing declares.`)
    }
  }
  return { queues: planned, routes, defaultQueue: options.defaultQueue, consumed }
}
