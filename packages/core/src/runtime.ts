import { SerializationError, assertValue, canonicalize, retryableForCode } from '@praxem/protocol'
import type {
  CollectionEntryWire,
  ErrorCode,
  ServerFrame,
  ThreadEvent,
  Topic,
  WireError,
} from '@praxem/protocol'
import { spreadIf } from './optional'
import type { Action, ActionEffect, ActionRef } from './action'
import type { Resource, ResourceListInput, ResourceListResult, SessionMatch } from './resource'
import { chainMiddleware } from './middleware'
import type { InvocationMeta, Middleware, MiddlewareContext } from './middleware'
import type { Backplane, BackplaneMessage, Subscription } from './backplane'
import type { App, AnyPlugin, StoreFactory } from './plugin'
import type { Guard, GuardContext, Surface } from './guard'
import { projectExtensions } from './extension'
import type { ExtensionProjection } from './extension'
import { consoleSink, createLogger } from './logger'
import type { Logger, LogSink } from './logger'
import type { PartRecord } from './part'
import { baseContext } from './context'
import { serviceView } from './service'
import type {
  ActionContext,
  Invoke,
  InvokeFromActionOptions,
  Principal,
  RuntimeEnv,
  TraceMeta,
} from './context'
import type { Thread, ThreadStore, ThreadWrite, ThreadWriter, TurnLease } from './thread'
import type { CollectionRef, TopicScheme } from './topics'
import {
  ChangeSet,
  trackStores,
  writesAlone,
  type Change,
  type CollectionEntry,
  type ResourceVersion,
  type StoreRecord,
  type VersionLookup,
} from './store'
import { createMemoryOutbox, createProjectionWorker, isCancelRecord, isJobRecord } from './outbox'
import { queueSlot, type CancelRecord, type JobRecord, type ProjectionRecord } from './outbox'
import type { Outbox, ProjectionWorker } from './outbox'
import type { IdempotencyStore } from './idempotency'
import type {
  Delivery,
  EnqueueOptions,
  Job,
  Runner,
  Schedule,
  ScheduledState,
  UnscheduleOptions,
} from './jobs'
import type { EmitOptions, EventBuilder, EventInputOf, SubscribeOptions } from './events'
import { noTransactions } from './transaction'
import type { TransactionHandle, TransactionRunner } from './transaction'
import { defaultTopicScheme } from './topics'
import { nullThreadWriter } from './thread'
import { toolNameOf, type ToolDescriptor, type ToolsOptions } from './tools'
import type { TranscriptMessage } from './thread'
import { validate, ValidationError } from './schema'
import type { StandardSchemaV1 } from './schema'
import { unrefIfPossible } from './timers'
import { announcements, type ExternalChange } from './announce'

export class RuntimeError extends Error {
  /**
   * What the caller should stop trusting, set when a mutation failed.
   *
   * The same refs are published to their topics so every open client repairs
   * itself; this copy is for a caller that has no socket, and for one that made
   * the request before it had joined anything.
   */
  invalidate?: { resources: Array<{ type: string; id: string }>; collections: string[] }

  /**
   * Whether making the same request again could succeed.
   *
   * Defaulted from the code, because most codes answer this on their own, and
   * overridden where the code cannot — `conflict` is raised both by a request
   * key reused for different arguments, which will be refused forever, and by
   * one held by a live attempt, which is free the moment that attempt ends.
   *
   * `undefined` is a real answer and not a missing one: the runtime does not
   * know, so whatever policy the caller already has is the best available.
   */
  readonly retryable: boolean | undefined

  /**
   * How long to wait before repeating it, when the refusal has a known expiry.
   *
   * An upper bound, and only meaningful with `retryable: true`. Its value to a
   * caller is that it can *defer* rather than attempt: a refusal with no expiry
   * can only be retried blindly, and each blind retry costs one of the few the
   * caller has.
   */
  readonly retryAfterMs: number | undefined

  constructor(
    readonly code: ErrorCode,
    message: string,
    options: { retryable?: boolean; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    // `cause` stays on the server: the transports send `code` and `message`
    // only, so whatever was thrown underneath — a driver error with a
    // connection string in it — is available to logs and never to a client.
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RuntimeError'
    this.retryable = options.retryable ?? retryableForCode(code)
    this.retryAfterMs = options.retryAfterMs
  }
}

/**
 * Whether a failure says, on its own authority, that repeating it is pointless.
 *
 * For the edge of the system that has a retry budget to spend — a queue driver,
 * a scheduler, an HTTP client with a backoff loop. Only `false` means stop:
 * `undefined` is the runtime declining to guess, and treating that as terminal
 * would dead-letter every transient failure the driver used to survive.
 */
export function isTerminal(error: unknown): boolean {
  return error instanceof RuntimeError && error.retryable === false
}

/**
 * How long to wait before repeating a failure, when the runtime said.
 *
 * `undefined` for every failure that has no known expiry, which is most of
 * them — the caller's own backoff is the answer there. A number means the
 * refusal is temporary *and* bounded, so a driver can defer the work instead of
 * spending an attempt to find out whether the moment has passed.
 */
export function retryAfterOf(error: unknown): number | undefined {
  return error instanceof RuntimeError ? error.retryAfterMs : undefined
}

/** A stale attempt is control flow, not an Action failure to repair or publish. */
class AttemptSupersededError extends RuntimeError {
  constructor(requestKey: string) {
    super(
      'conflict',
      `Request "${requestKey}" was superseded after its execution lease was lost. ` +
        'Its outcome was rejected and must not be returned or published.',
    )
    this.name = 'AttemptSupersededError'
  }
}

/**
 * Errors a plugin raises to say what went wrong, rather than how.
 *
 * Without these a plugin throws a plain `Error`, which the runtime can only
 * classify as `action_failed` — so "there is no such Todo" reaches the client
 * as a 500. The transports already map a code to a status; this is how domain
 * code reaches that vocabulary without importing anything about HTTP.
 */
export const errors = {
  /** The thing asked for does not exist, or must not be admitted to exist. */
  notFound: (message: string) => new RuntimeError('not_found', message),
  /** No identity, or an identity that has not proven itself. */
  unauthorized: (message: string) => new RuntimeError('unauthorized', message),
  /** The caller may act, but not on this. */
  forbidden: (message: string) => new RuntimeError('forbidden', message),
  /** The request is malformed in a way a schema did not catch. */
  badRequest: (message: string) => new RuntimeError('bad_request', message),
  /** The current state refuses this — a version clash, a duplicate in flight. */
  conflict: (message: string) => new RuntimeError('conflict', message),
} as const

/**
 * How long an attempt may hold a request key without renewing it.
 *
 * Was a minute, chosen when nothing renewed the claim and the lease had to
 * cover the whole of the slowest imaginable Action — the reference app's own
 * `todos.execute` measured 24.5 seconds, so a minute was not generous.
 *
 * `maintainClaimLease` renews on a timer now, so a healthy slow Action extends
 * its own claim and the lease no longer bounds how long work may take. What it
 * still bounds is the only thing left: how long a claim taken by a process that
 * then died keeps refusing the redeliveries of work nobody is executing. That
 * is latency to recovery, and a minute of it is a minute of nothing happening.
 *
 * Ten seconds, which is a latency choice and deliberately not a correctness one.
 * Renewal runs at a third of the lease, so two renewals may be missed before a
 * claim is presumed dead — this tolerates ~6.6s of a blocked event loop, which is
 * already pathological, while cutting recovery from a minute of nothing happening
 * to ten seconds of it.
 *
 * What it is *not* is the fix for a crash in the claim window. `crash-claim.ts`
 * measured that: the harness's retry budget is exhausted at about five seconds, so
 * no lease short enough to lapse first is long enough for an Action to start under.
 * Tuning this against a queue's budget was the defect, not the remedy. Work refused
 * by a dead claim recovers because the refusal says it is retryable and says when,
 * so a driver defers instead of spending an attempt. This number only decides how
 * long that wait is.
 */
export const DEFAULT_INVOCATION_LEASE_MS = 10_000

/**
 * How many `ctx.invoke` calls may be nested inside one another.
 *
 * Plugins that call each other through contracts form cycles by design, so a
 * mistake (A calls B calls A) would otherwise recurse until the process ran out
 * of memory. Real chains are a handful deep; 32 leaves room for recursion over
 * a tree.
 */
export const DEFAULT_MAX_INVOKE_DEPTH = 32

export interface RuntimeOptions<A extends App<any> = App<any>> {
  /** How long a thread's turn lease survives without a heartbeat. Defaults to 15 s. */
  turnLeaseMs?: number
  /** How long a turn waits for a lease another holder owns before giving up. Defaults to 30 s. */
  turnWaitMs?: number
  app: A
  backplane: Backplane
  threads: ThreadStore
  /**
   * Whether the storage this runtime writes through is open. Until it is,
   * calls that need it (`invoke`, `schedule`, `announce`, `openThread`) are
   * refused with `unavailable` rather than failing inside a driver.
   * `createPraxem` ties it to storage startup; left out, storage is always open.
   */
  storageOpen?: () => boolean
  /** Override to own the topic vocabulary end to end. */
  topics?: TopicScheme
  /** Ids for invocations, messages and parts. Injected so tests stay deterministic. */
  newId?: (prefix: string) => string
  /** A W3C-compatible 128-bit trace id. Injected when deterministic traces matter. */
  newTraceId?: () => string
  /**
   * Where log records go. Defaults to a formatted console at `info`.
   *
   * One synchronous function, so adapting a logger's emit operation is small
   * and the deployment decides what survives, the way it decides storage. A
   * buffered exporter still needs a lifecycle-managed service to flush its SDK
   * during shutdown. `silentSink` for a test; `consoleSink({ json: true })` for
   * a collector.
   */
  log?: LogSink
  /**
   * When resource changes are recorded for delivery.
   *
   * `on-success` (default) holds every change until the action returns, so a
   * canonical projection never escapes an invocation that then fails. This is
   * the rule the lifecycle note asks for, and it means a watcher sees a Todo go
   * pending -> completed rather than observing an intermediate `running` that
   * the invocation had not yet committed to.
   *
   * `on-commit` records each mutation as its store call returns. Useful when a
   * long action's intermediate states are genuinely canonical, at the cost of
   * publishing state an invocation may not reach the end of.
   *
   * Either way delivery goes through the outbox — the difference is when the
   * intent is recorded, not whether it is durable.
   */
  projection?: 'on-commit' | 'on-success'
  /**
   * Durable projection intent. Defaults to an in-memory outbox, which is enough
   * to make delivery retryable within a process but not across a restart.
   */
  outbox?: Outbox
  /**
   * Runs each invocation atomically — the store's writes and the projection
   * intent commit together or not at all.
   *
   * Without one, writes land as they happen and a failing action leaves them
   * behind with nothing published, so a read and every subscriber disagree.
   * The runtime says so once at construction rather than letting it be
   * discovered.
   */
  transactions?: TransactionRunner
  /** Deduplicates repeated requests. Without one, `requestKey` is ignored. */
  idempotency?: IdempotencyStore
  /**
   * How long an attempt may hold a request key before another may take it over.
   *
   * Renewed while the attempt is alive, so this is not a budget for how long an
   * Action may run — it is how long a dead one's claim is believed. Defaults to
   * `DEFAULT_INVOCATION_LEASE_MS`, which explains the number.
   */
  invocationLeaseMs?: number
  /**
   * How many `ctx.invoke` calls may be nested inside one another: `1` lets an
   * action invoke one that invokes nothing, `0` refuses every nested call.
   * Defaults to `DEFAULT_MAX_INVOKE_DEPTH`.
   */
  maxInvokeDepth?: number
  /**
   * Where scheduled work goes. Without one, `ctx.schedule` throws rather than
   * dropping the job — a queue that silently discards is worse than no queue.
   */
  /** Runners by execution class. Usually supplied from the app by `createPraxem`. */
  runners?: Record<string, Runner>
  /** Which one a schedule with no class named uses. */
  defaultRunner?: string
  /**
   * Host middleware, running outside the app's own. For concerns that belong to
   * the deployment rather than the application — request logging, tracing, a
   * kill switch — while rules the application always wants belong on
   * `defineApp`.
   */
  middleware?: readonly Middleware<any>[]
  /**
   * Host guards, checked before the app's. `createPraxem` fills this from its
   * extension hosts.
   */
  guards?: readonly Guard[]
}

export interface InvokeOptions {
  principal: Principal
  /**
   * Names the intent, not the attempt. Two calls with the same key execute
   * once; the second returns the first one's result. Required before a mutating
   * action is reachable by a cron, a queue or an API key, since all three retry
   * and none can see whether the previous attempt wrote anything.
   */
  requestKey?: string
  signal?: AbortSignal
  /** Set when the invocation belongs to a thread's assistant message. */
  thread?: { threadId: string; messageId: string; answering?: string; lease?: TurnLease }
  trace?: Partial<TraceMeta>
  /** Who is pressing the button. Defaults to `'ui'`; `tools()` passes `'agent'`. */
  surface?: Surface
  /**
   * The call came from a client over the network, not from server code. Set
   * by the HTTP and socket transports; a remote call cannot reach an action
   * with `exposure: 'server'`. Not inherited: what an action calls through
   * `ctx.invoke` is server code, whoever called the action.
   */
  remote?: boolean
  /**
   * Refuse anything but a read. For a caller that repeats the call on its own,
   * such as a live read on reconnect, so a mutation passed to it by mistake
   * is refused once rather than run again and again.
   */
  readOnly?: boolean
  /**
   * Which attempt at a job this is, from 1, as its runner counts. Set by
   * `runJob`; becomes `ctx.execution.attempt`.
   */
  attempt?: number
}

/** Which runner `scheduled` asks: one the app declared, once it declares any. */
export type ScheduledOptions = UnscheduleOptions

/** How many waiting outbox records `scheduled` reads for a job not yet dispatched. */
export const SCHEDULED_OUTBOX_WINDOW = 1_000

/** How long a job from a newer plugin version waits before it is offered again. */
export const JOB_VERSION_RETRY_MS = 30_000

/** A runner that can take work back, as `unschedule` needs. */
type CancellingRunner = Runner & { cancel: NonNullable<Runner['cancel']> }

function canCancel(runner: Runner): runner is CancellingRunner {
  return typeof runner.cancel === 'function'
}

/**
 * One scheduling or taking-back an invocation asked for. `id` names its outbox
 * record: a plain job's is its key, so scheduling one intent twice is one
 * record; a replacement's (`<request>:replace:<n>`) and an unschedule's
 * (`<request>:unschedule:<n>`) are the call's own, so each stays its own record
 * in order, and the marked segment keeps them apart from any key. An event's
 * reaction is `<request>:event:<n>:<actionId>`: one count per emit.
 */
type HeldEntry =
  | {
      kind: 'job'
      id: string
      runner: Runner
      runnerName: string
      job: Job
      options: EnqueueOptions & { key: string }
    }
  | { kind: 'cancel'; id: string; runner: CancellingRunner; runnerName: string; key: string }

/** Scheduling an invocation asked for, held until it commits. */
interface HeldSchedules {
  /**
   * In the order the action called, each place taken at the call: a schedule
   * still validating its input keeps its place ahead of a later cancel. A
   * replacement fills its place with the cancel and the job. A place whose
   * schedule fails to prepare resolves empty; its caller already has the error.
   */
  pending: Array<Promise<HeldEntry[]>>
  count: number
  /**
   * What names the calls: the outermost invocation's intent where it has one,
   * so a retried request, nested calls included, records the same ids. Not for
   * an action with `transaction: false` (see `atCall`): there it is the attempt.
   */
  scope: string
  /**
   * Set for an action with `transaction: false`, which has no commit to hold
   * for: each place is released as it prepares, in call order, and the call
   * returns once it is persisted. `tail` is the last release, which the action
   * awaits before it returns, so nothing it scheduled lands after its outcome.
   *
   * Through here rather than `runtime.schedule`, which also acts at once,
   * because this keeps what holding gives: ids under the request's scope,
   * order behind earlier calls, and the outbox.
   *
   * `failure` is the first release that could not be persisted. It fails the
   * action rather than the call: a call nobody awaited would otherwise reject
   * with nothing listening, which Node treats as fatal, and the job would be
   * lost behind a success.
   */
  atCall?: {
    release: (entries: HeldEntry[]) => Promise<void>
    tail: Promise<void>
    failure?: unknown
  }
}

/**
 * Take a place among what `held` delivers on commit, now, at the call, filled
 * once `entries` prepares. So work a caller did not await still commits with
 * it. With `held.atCall` there is no commit: the place is released as soon as
 * it prepares and every earlier one has been. A place whose entries fail to
 * prepare delivers nothing; its caller has the error.
 */
function takePlace(held: HeldSchedules, entries: Promise<HeldEntry[]>): Promise<HeldEntry[]> {
  const atCall = held.atCall
  if (atCall) {
    // Behind every earlier place, so a cancel still reaches the queue before
    // the job that follows it, whether or not the caller awaited either.
    // `Promise.all` observes `entries` now, so one that fails while an earlier
    // release is still writing is not reported as unhandled.
    const released = Promise.all([atCall.tail, entries]).then(async ([, prepared]) => {
      try {
        await atCall.release(prepared)
      } catch (error) {
        atCall.failure ??= error
      }
      return prepared
    })
    atCall.tail = released.then(
      () => undefined,
      () => undefined,
    )
    return released
  }
  held.pending.push(entries.catch((): HeldEntry[] => []))
  return entries
}

/** What held scheduling becomes on a transactional outbox: one record each. */
function outboxRecordsOf(held: HeldEntry[], invocationId: string): Array<JobRecord | CancelRecord> {
  const createdAt = new Date().toISOString()
  return held.map((entry): JobRecord | CancelRecord =>
    entry.kind === 'cancel'
      ? {
          kind: 'cancel',
          id: `cancel:${entry.id}`,
          runner: entry.runnerName,
          key: entry.key,
          invocationId,
          createdAt,
        }
      : {
          kind: 'job',
          id: `job:${entry.id}`,
          runner: entry.runnerName,
          job: entry.job,
          options: entry.options,
          invocationId,
          createdAt,
        },
  )
}

/** One action an event runs, resolved against the app and the runtime at boot. */
interface Reaction {
  actionId: string
  options: SubscribeOptions
}

/** What a runner is handed: `replace` is the runtime's to act on, not the queue's. */
function queuedOptions({ replace: _replace, ...options }: EnqueueOptions): EnqueueOptions {
  return options
}

/** The key `replace` takes back, refused when there is none to take back. */
function replacedKey(actionId: string, options: EnqueueOptions): string | undefined {
  if (!options.replace) return undefined
  if (options.key === undefined) {
    throw new RuntimeError(
      'bad_request',
      `Cannot replace a schedule of "${actionId}" without a key: the key names what it replaces.`,
    )
  }
  return options.key
}

/**
 * The transaction a nested call joins instead of opening its own.
 *
 * By default one invocation is one transaction however many actions it calls
 * (an action with `transaction: false` holds none, and its calls open their
 * own). A nested call that opened its own committed on its own: on Prisma, a
 * second interactive transaction on another connection, which outlived its
 * caller's rollback and could deadlock on a row the caller held.
 */
interface JoinedTransaction {
  tx: TransactionHandle
  scheduled: HeldSchedules
  /** Shared, so the outermost call records and repairs every change once. */
  changes: ChangeSet
  /**
   * A nested call that failed. Its partial writes cannot be undone alone
   * inside one transaction, so nothing may commit past it, even when the
   * caller caught the error.
   */
  failure?: RuntimeError
}

export interface CanOptions {
  /** Defaults to `'ui'`, the surface `invoke` assumes when none is named. */
  surface?: Surface
  /** Asked for a client over the network. See `InvokeOptions.remote`. */
  remote?: boolean
}

export interface InvokeResult<T = unknown> {
  output: T
  /** What the invocation touched — already projected by the time this returns. */
  changes: ReturnType<ChangeSet['changes']>
  /** Resources found in the output, for a client to normalize by identity. */
  resources: ResourceEnvelope[]
  /**
   * What a read declared it is computed from, as topics a client joins to hear
   * that it changed. Present only for a read with `dependsOn`.
   */
  depends?: ReadDependency[]
}

/**
 * One thing a read is computed from: a resource type, meaning any record of it
 * in the caller's organization, or a collection. `topic` is where its changes
 * are announced; the rest says which frames on it are about it.
 */
export type ReadDependency = { topic: Topic; type: string } | { topic: Topic; collection: string }

/** One resource lifted out of an action's output, with its identity attached. */
export interface ResourceEnvelope {
  type: string
  id: string
  version?: ResourceVersion
  data: unknown
}

/** One action, described for a caller (brief §5, §18). */
export interface ActionManifestEntry {
  id: string
  describe: string | undefined
  effect: ActionEffect
}

/**
 * Typed by the app it was built from, so `runtime.app` keeps that app's type
 * and `createCaller(runtime, principal)` infers its actions.
 */
export class Runtime<A extends App<any> = App<any>> {
  readonly app: A
  readonly topics: TopicScheme
  private readonly options: RuntimeOptions
  private readonly newId: (prefix: string) => string
  private readonly newTraceId: () => string
  private readonly projections: ProjectionWorker
  private readonly transactions: TransactionRunner
  /**
   * The runtime's own logger. Per-invocation children are bound in `envFor`,
   * so anything written from inside an action already says which invocation,
   * action, plugin and principal produced it.
   */
  readonly log: Logger
  private readonly storeFactories = new Map<string, StoreFactory<StoreRecord>>()
  private readonly serviceViews = new Map<string, object>()
  /** What each event runs, by its name. See `bindReactions`. */
  private readonly reactions: ReadonlyMap<string, readonly Reaction[]>

  constructor(options: RuntimeOptions<A>) {
    if (
      options.invocationLeaseMs !== undefined &&
      (!Number.isFinite(options.invocationLeaseMs) || options.invocationLeaseMs <= 0)
    ) {
      throw new Error('invocationLeaseMs must be a positive finite number.')
    }
    // Written so NaN fails too: a limit that compares false to everything is no limit.
    if (options.maxInvokeDepth !== undefined && !(options.maxInvokeDepth >= 0)) {
      throw new Error('maxInvokeDepth must be zero or more.')
    }
    this.options = options
    this.app = options.app
    this.reactions = this.bindReactions()
    this.topics = options.topics ?? defaultTopicScheme
    this.newId = options.newId ?? defaultNewId
    this.newTraceId = options.newTraceId ?? defaultTraceId
    this.options.outbox ??= createMemoryOutbox()
    // Declared explicitly, else whatever the app's stores brought with them.
    this.log = createLogger(options.log ?? consoleSink())
    this.transactions = options.transactions ?? options.app.transactions ?? noTransactions
    this.projections = createProjectionWorker({
      outbox: this.options.outbox,
      backplane: options.backplane,
      // Delivery failures are non-fatal by design — the record stays pending
      // and the next pass retries — so they go where other non-fatal
      // conditions go rather than straight to the console.
      enqueue: (record) => this.enqueueRecorded(record),
      cancel: (record) => this.cancelRecorded(record),
      onError: (error, record) =>
        this.log.warn(
          'projection.deferred',
          'An outbox record could not be delivered and stays pending for the next pass.',
          {
            error,
            ...spreadIf('projectionId', record?.id),
            ...spreadIf('topic', record && 'topic' in record ? record.topic : undefined),
            ...spreadIf('invocationId', record?.invocationId),
          },
        ),
    })
    this.assertDependencies()
    this.warnAboutUncheckedOutput()
    this.warnAboutMissingTransactions()
  }

  /**
   * A `dependsOn` that names nothing could never be heard, so the read it is
   * on would look live and never update. Refused here for a list, and when the
   * read runs for a function of the input.
   */
  private assertDependencies(): void {
    for (const action of Object.values(this.app.actions)) {
      if (!action.dependsOn) continue
      if (effectOf(action) !== 'read') {
        throw new Error(
          `"${action.id}" declares \`dependsOn\`, but it is not a read. Only a read is re-run ` +
            "when what it depends on changes; set `effect: 'read'` or remove it.",
        )
      }
      if (typeof action.dependsOn === 'function') continue
      for (const name of action.dependsOn) this.dependencyKind(name, action.id)
    }
  }

  /**
   * What a name in `dependsOn` means: a declared resource type, or else a
   * collection some type owns. Throws for a name that is neither.
   */
  private dependencyKind(
    name: string,
    actionId: string,
  ): { type: string } | { collection: string } {
    if (this.app.resources[name]) return { type: name }
    if (this.collectionOwners(name).length > 0) return { collection: name }
    throw new Error(
      `"${actionId}" depends on "${name}", which is neither a resource type nor a collection ` +
        'any type owns, so nothing would ever announce that it changed.',
    )
  }

  /** The topic a dependency's changes are announced on, for a caller in `orgId`. */
  private dependencyOf(name: string, orgId: string, actionId: string): ReadDependency {
    const kind = this.dependencyKind(name, actionId)
    return 'type' in kind
      ? { topic: this.topics.type(orgId, kind.type), type: kind.type }
      : { topic: this.topics.collection(kind.collection), collection: kind.collection }
  }

  /** The topics a read's `dependsOn` names, for this input and caller. */
  private dependenciesOf(
    action: Action,
    input: unknown,
    principal: Principal,
  ): ReadDependency[] | undefined {
    const declared = action.dependsOn
    if (!declared) return undefined
    const names = typeof declared === 'function' ? declared(input) : declared
    return [...new Set(names)].map((name) => this.dependencyOf(name, principal.orgId, action.id))
  }

  /** The resource types that claim a collection: its `${type}.list`, or `owns`. */
  private collectionOwners(name: string) {
    return Object.entries(this.app.resources).filter(
      ([type, resource]) => name === `${type}.list` || (resource.collections?.owns(name) ?? false),
    )
  }

  private warnAboutMissingTransactions(): void {
    if (this.transactions !== noTransactions) return
    this.log.warn(
      'runtime.no-transactions',
      'No transaction runner: an action that writes and then fails will leave those writes ' +
        'behind with nothing published, so a read and every subscriber disagree until an ' +
        'unrelated mutation reconciles them. Pass `transactions` to createRuntime.',
    )
  }

  /**
   * An action with no output schema returns unchecked data to a typed client,
   * which is exactly the gap the input schema exists to close. Warned once at
   * construction rather than per call, so it is noise a developer can act on
   * instead of noise they learn to scroll past.
   */
  private warnAboutUncheckedOutput(): void {
    const unchecked = Object.values(this.app.actions)
      .filter((action) => !action.output)
      .map((action) => action.id)

    if (unchecked.length === 0) return

    this.log.warn(
      'runtime.unchecked-output',
      `No output schema on ${unchecked.length} action(s). Their results cross the wire ` +
        'unvalidated.',
      { actionIds: unchecked },
    )
  }

  /**
   * The actions this caller may invoke, described.
   *
   * Filtered by the same guards `invoke` checks, so a manifest never lists an
   * action its reader would be refused — and never tells them one exists.
   */
  async manifest(principal: Principal, options: CanOptions = {}): Promise<ActionManifestEntry[]> {
    const visible = await this.admittedActions(principal, options)
    return visible.map((action) => ({
      id: action.id,
      describe: action.describe,
      effect: effectOf(action),
    }))
  }

  /**
   * Would `invoke` let this caller through to this action?
   *
   * Answers from the guards alone — no input, no middleware — so an interface
   * can hide a button rather than show one that fails. Middleware may still
   * refuse a call this admits, because middleware sees the input and a guard
   * does not. An unknown action is `false` rather than an error: the answer to
   * "may I call something that does not exist" is no.
   */
  async can(principal: Principal, actionId: string, options: CanOptions = {}): Promise<boolean> {
    const action = this.app.actions[actionId]
    const plugin = this.app.pluginOf[actionId]
    if (!action || !plugin || !reachable(action, options.remote)) return false
    return this.answers(
      {
        principal,
        invocation: invocationOf(action, plugin, options.surface ?? 'ui'),
        action,
        plugin,
      },
      this.guardsOf(plugin, action),
    )
  }

  /**
   * The app's extension projection, as this caller may see it.
   *
   * An action's entry appears when `can` admits it. A resource's appears when
   * the caller may list it. A plugin's appears when anything in it does — there
   * is nothing to say about a plugin a caller cannot touch, and saying it would
   * describe a capability they do not have.
   */
  async projectExtensions(
    principal: Principal,
    options: CanOptions = {},
  ): Promise<ExtensionProjection> {
    const surface = options.surface ?? 'ui'
    const actions = new Set((await this.admittedActions(principal, options)).map((a) => a.id))
    const resources = new Set<string>()
    for (const [type, plugin] of Object.entries(this.app.pluginOfResource)) {
      const resource = this.app.resources[type]
      const context: GuardContext = {
        principal,
        invocation: discoveryOf(type, 'list', plugin, resource?.describe, surface),
        action: undefined,
        plugin,
        ...spreadIf('resource', resource),
      }
      if (await this.answers(context, this.guardsOf(plugin))) resources.add(type)
    }
    const plugins = new Set<string>()
    for (const id of actions) plugins.add(this.app.pluginOf[id]?.id ?? '')
    for (const type of resources) plugins.add(this.app.pluginOfResource[type]?.id ?? '')

    return projectExtensions(this.app, {
      include: ({ target, id }) =>
        target === 'action'
          ? actions.has(id)
          : target === 'resource'
            ? resources.has(id)
            : plugins.has(id),
    })
  }

  /**
   * The app's actions, described for whatever agent stack the app picked.
   *
   * The thesis made operational: an agent calling `todos.create` goes through
   * `invoke` exactly as a button does, so it meets the same validation,
   * middleware, commit boundary, idempotency and projection. There is no
   * agent-shaped side door, which is why "the architecture does not change when
   * AI becomes an actor" is a property rather than a slogan.
   */
  async tools(options: ToolsOptions): Promise<ToolDescriptor[]> {
    // Asked as the agent, because that is who will call them: a tool the guards
    // would refuse is a tool the model should never be offered. And as a remote
    // caller: a model acts on what users type, so server-only actions are not
    // its to call.
    const visible = await this.admittedActions(options.principal, {
      surface: 'agent',
      remote: true,
    })
    return visible
      .map((action) => ({
        id: action.id,
        name: toolNameOf(action.id),
        describe: action.describe,
        effect: effectOf(action),
        input: action.input,
        output: action.output,
      }))
      .filter((descriptor) => options.filter?.(descriptor) ?? true)
      .map((descriptor) => ({
        ...descriptor,
        call: async (input: unknown) => {
          const { output } = await this.invoke(descriptor.id, input, {
            principal: options.principal,
            surface: 'agent',
            remote: true,
            ...spreadIf('thread', options.thread),
          })
          return output
        },
      }))
  }

  /**
   * May this principal observe this topic?
   *
   * The transport asks; it does not decide. A topic name is a routing key, not
   * a capability, and knowing a thread id must never imply permission to watch
   * it — but the rule that answers is per topic kind and lives with the thing
   * being observed, so inventing one at the socket would put a security
   * decision in the layer least able to make it.
   */
  async canObserve(principal: Principal, topic: Topic): Promise<boolean> {
    const resource = this.topics.resourceOf(topic)
    if (resource) return this.canWatchResource(principal, resource)

    const collection = this.topics.collectionOf(topic)
    if (collection) return this.canWatchCollection(principal, collection)

    // Says only that some record changed, never which, so it is the list's to
    // allow: whoever may list the type, in its own organization. A topic of
    // this shape naming an undeclared type is not a type topic, so it falls
    // through to the app's own topic definitions below.
    const typeTopic = this.topics.typeOf(topic)
    if (typeTopic && this.app.resources[typeTopic.type]) {
      if (typeTopic.orgId !== principal.orgId) return false
      return this.canWatchCollection(principal, { name: `${typeTopic.type}.list` })
    }

    const threadId = this.topics.threadIdOf(topic)

    // An app-declared topic, or nothing anyone declared.
    if (threadId === undefined) return this.canWatchTopic(principal, topic)

    let thread = await this.threadStore.get(threadId)

    // Nothing exists under that id, so there is nothing to disclose. Refusing
    // would break the ordinary flow, since a client joins the topic before the
    // first send creates the thread.
    //
    // A log with no record is not nothing, though. Every way of taking a turn
    // writes the record before the first event, so events with no record mean
    // either a first send that landed between these two reads, which a second
    // look finds, or a log nobody owns, which nobody may read.
    if (!thread) {
      if (!(await this.threadStore.describeResume(threadId)).hasEvents) return true
      thread = await this.threadStore.get(threadId)
      if (!thread) return false
    }

    const definition = thread.definitionId ? this.app.threads[thread.definitionId] : undefined
    // No policy declared: the thread is its organization's, as every other
    // record is, rather than everyone's.
    if (!definition) return thread.orgId === principal.orgId

    return definition.access.read({ thread, principal })
  }

  /**
   * An app-declared topic is joinable only through a definition that claims
   * it (`parse`) and admits this caller (`access`). A name nobody claims is
   * refused: it is not a resource, a list or a thread, and an unrecognised
   * string is not a reason to start forwarding whatever is published to it.
   */
  private async canWatchTopic(principal: Principal, topic: Topic): Promise<boolean> {
    for (const builder of Object.values(this.app.topics)) {
      const parsed: unknown = builder.parse?.(topic)
      // Params for a topic that has them; `true` for one that does not.
      if (parsed === undefined || parsed === false) continue
      if (!builder.access) return false
      let params: unknown = builder.params ? parsed : undefined
      if (builder.params) {
        try {
          params = await validate(builder.params, parsed)
        } catch (error) {
          if (error instanceof ValidationError) return false
          throw error
        }
      }
      try {
        return await builder.access({ principal, params })
      } catch (error) {
        if (isRefusal(error)) return false
        throw error
      }
    }
    return false
  }

  /**
   * A record's topic carries the record, so watching it is reading it: allowed
   * exactly when `resolve` would hand this caller that record — the same
   * guards, middleware, store scoping and `canRead` an HTTP read meets.
   *
   * A resource with no `resolve` cannot be asked, and so cannot be watched.
   * Admitting it would make the topic name the only check, which is the hole
   * this closes.
   */
  private async canWatchResource(
    principal: Principal,
    ref: { type: string; id: string },
  ): Promise<boolean> {
    const resource = this.app.resources[ref.type]
    if (!resource?.resolve) return false
    try {
      const { resources } = await this.resolve(ref.type, [ref.id], { principal })
      return resources.some((envelope) => envelope.id === ref.id)
    } catch (error) {
      if (isRefusal(error)) return false
      throw error
    }
  }

  /**
   * A list is watched by whoever its owning type admits. Every type claiming
   * the name must agree, so two declarations cannot widen each other; a name
   * nobody claims is refused rather than guessed at.
   */
  private async canWatchCollection(
    principal: Principal,
    collection: { name: string; key?: string },
  ): Promise<boolean> {
    const owners = this.collectionOwners(collection.name)
    if (owners.length === 0) return false

    for (const [type, resource] of owners) {
      try {
        const { ctx } = await this.discoveryContext(type, { principal })
        // Asked only about a name this type declared: the implicit `${type}.list`
        // stays a matter for the guards unless `owns` claims it too.
        const canWatch = resource.collections?.owns(collection.name)
          ? resource.collections.canWatch
          : undefined
        const admitted = await this.guarded(
          type,
          'list',
          ctx,
          collection,
          async () => (canWatch ? canWatch(collection, ctx) : true),
          { principal },
          // As the input middleware sees, and as the target guards see.
          collection,
        )
        if (admitted !== true) return false
      } catch (error) {
        if (isRefusal(error)) return false
        throw error
      }
    }
    return true
  }

  /**
   * What was actually said in a thread, folded out of the durable log.
   *
   * Read from the log rather than taken from the client, because the socket is
   * not the database: a client that sends its own history can rewrite what a
   * model believes was said, which is prompt injection with extra steps. Every
   * orchestrator needs this and none of them should implement it.
   *
   * Deltas are concatenated into the message they belong to, so a reply that
   * streamed in eighty pieces reads back as one turn.
   */
  async transcript(
    threadId: string,
    options: { exclude?: string; before?: string; limit?: number } = {},
  ): Promise<TranscriptMessage[]> {
    const entries = await this.threadStore.readFrom(threadId)
    const messages = new Map<string, TranscriptMessage>()

    // History is what this turn could legitimately have read.
    //
    // `before` names the question being answered, and every question from it
    // onwards is one nobody has answered yet — feeding those in would have the
    // model reply to all of them at once. Answers are kept regardless of where
    // they sit in the log, because recording a message when it was said means
    // the reply to an earlier question lands *after* a later question: cutting
    // by position alone would hide the very exchange this turn follows.
    let unanswered = false

    for (const { event } of entries) {
      if (event.type === 'message.started') {
        const question = event.role === 'user'
        if (question && event.messageId === options.before) unanswered = true
        if (event.messageId === options.exclude || (question && unanswered)) continue
        messages.set(event.messageId, {
          messageId: event.messageId,
          role: event.role === 'user' ? 'user' : 'assistant',
          text: '',
        })
      }
      if (event.type === 'message.part') {
        const message = messages.get(event.messageId)
        const data = event.part.data as { text?: unknown } | undefined
        if (message && event.part.name === 'text' && typeof data?.text === 'string') {
          message.text += data.text
        }
      }
      if (event.type === 'message.part.delta') {
        const message = messages.get(event.messageId)
        if (message) message.text += event.delta
      }
    }

    const said = [...messages.values()].filter((message) => message.text.trim().length > 0)
    return options.limit === undefined ? said : said.slice(-options.limit)
  }

  /**
   * Retry pending projections on an interval, for records a failed delivery or
   * a crash left behind.
   *
   * Not started by the constructor: a runtime built for one test should not
   * spawn a timer. The composition root starts it, because that is the thing
   * that also knows to stop it.
   */
  startProjectionRetries(intervalMs?: number): void {
    this.projections.start(intervalMs)
  }

  /** Release what this runtime started. */
  async close(): Promise<void> {
    // Awaited, so storage is closed only once no delivery is mid-flight over it.
    await this.projections.stop()
  }

  /**
   * Schedule an action to run later, as the principal scheduling it.
   *
   * The input is validated here rather than in the worker: a payload that
   * cannot satisfy the action's schema is a bug worth hearing about at the call
   * site, not at 3am in a process nobody is watching.
   */
  async schedule(
    actionId: string,
    input: unknown,
    options: EnqueueOptions,
    call: {
      principal: Principal
      trace?: Pick<TraceMeta, 'traceId' | 'invocationId'>
      thread?: { threadId: string; messageId: string }
      surface?: Surface
    },
  ): Promise<string> {
    this.assertStorageOpen(`schedule "${actionId}"`)
    const replaced = replacedKey(actionId, options)
    const prepared = await this.prepareSchedule(actionId, input, options, call)
    if (replaced === undefined) return prepared.runner.enqueue(prepared.job, options)
    // Taken back first: a cancel that fails leaves the old job, and queues nothing.
    const subject = `schedule "${actionId}"`
    await this.cancellingRunner(replaced, options.runner, subject).runner.cancel(replaced)
    return prepared.runner.enqueue(
      { ...prepared.job, arming: this.newId('arm') },
      queuedOptions(options),
    )
  }

  /**
   * Take back a job scheduled under `key`, before it runs. See `Unschedule`.
   * Refused when the runner cannot take work back, rather than reporting a
   * cancel that did nothing.
   */
  async unschedule(key: string, options: UnscheduleOptions = {}): Promise<void> {
    this.assertStorageOpen(`unschedule "${key}"`)
    await this.cancellingRunner(key, options.runner, `unschedule "${key}"`).runner.cancel(key)
  }

  /**
   * Whether a job scheduled under `key` is waiting (`'queued'`) or running
   * (`'running'`), or `undefined` once it has finished, failed for good, been
   * taken back, or was never scheduled.
   *
   * Asks the runner, after the outbox: a job an action scheduled waits in a
   * transactional outbox between its commit and its dispatch, and is queued
   * as far as anyone asking is concerned; a cancel waiting there means it is
   * no longer queued, though a job already running carries on, so the runner
   * is still asked about that. The last such record for the key decides. Only
   * the oldest 1,000 waiting records are read, so in a backlog deeper than that
   * the answer can come from part of what is waiting.
   *
   * A reading, not a lock: the answer can change as soon as it is given. To
   * keep one job per intent, schedule under its key, which a runner holds
   * once; this is for showing state, or for deciding whether to offer a cancel.
   */
  async scheduled(
    key: string,
    options: ScheduledOptions = {},
  ): Promise<ScheduledState | undefined> {
    const subject = `read the schedule "${key}"`
    this.assertStorageOpen(subject)
    const { runner, name } = this.runnerFor(subject, options.runner)
    if (!runner.state) {
      throw new RuntimeError(
        'internal',
        `Cannot ${subject}: runner "${name}" cannot say what it holds. Give it a state.`,
      )
    }

    const outbox = this.options.outbox
    if (outbox?.transactional) {
      const waiting = await outbox.pending(SCHEDULED_OUTBOX_WINDOW)
      const last = waiting
        .filter(
          (record): record is JobRecord | CancelRecord =>
            ((isJobRecord(record) && record.options.key === key) ||
              (isCancelRecord(record) && record.key === key)) &&
            record.runner === name,
        )
        .at(-1)
      if (last?.kind === 'job') return 'queued'
      // Not queued any more, but a cancel never takes back a running job.
      if (last?.kind === 'cancel') {
        return (await runner.state(key)) === 'running' ? 'running' : undefined
      }
    }
    return runner.state(key)
  }

  /**
   * Say something happened, from outside an action: a webhook, a host route,
   * a script. Each subscribed action is scheduled with the payload, as
   * `options.principal`.
   *
   * There is no transaction here to wait for, so the reactions are queued at
   * once, and only once every one of them has accepted the payload: a
   * subscriber refusing it fails the emit before anything is queued, rather
   * than after its siblings were. An event that goes with a write belongs in
   * the action making the write, through `ctx.event.emit`, so the two commit
   * together.
   *
   * Give a `key` wherever the caller retries, as a webhook's sender does: each
   * reaction is queued under `${key}:event:${eventName}:${actionId}`, so a
   * runner that keys on it queues a redelivery once, and a reaction that failed
   * to queue is queued again without doubling the others.
   */
  async emit<E extends EventBuilder>(
    event: E,
    payload: EventInputOf<E>,
    options: EmitOptions,
  ): Promise<void> {
    this.assertStorageOpen(`emit "${event.name}"`)
    await this.emitNow(event, payload, { principal: options.principal }, options.key)
  }

  /** An emit with no invocation to hold it: every reaction prepared, then all queued. */
  private async emitNow(
    event: EventBuilder,
    payload: unknown,
    call: { principal: Principal; trace?: TraceMeta; surface?: Surface },
    key: string | undefined,
  ): Promise<void> {
    const reactions = this.reactionsTo(event)
    const value = await this.parsePayload(event, payload)
    const prepared = await Promise.all(
      reactions.map(async ({ actionId, options }) => {
        const queued =
          key === undefined
            ? options
            : { ...options, key: `${key}:event:${event.name}:${actionId}` }
        return { ...(await this.prepareSchedule(actionId, value, queued, call)), queued }
      }),
    )
    await Promise.all(prepared.map(({ runner, job, queued }) => runner.enqueue(job, queued)))
  }

  /**
   * Every subscription, resolved once: its runner through `runnerFor`, the
   * rule every schedule meets, so a runtime that boots is one whose every emit
   * finds its runners. `defineApp` has already resolved its event and action.
   */
  private bindReactions(): Map<string, Reaction[]> {
    const reactions = new Map<string, Reaction[]>()
    for (const [name, subscriptions] of Object.entries(this.app.subscriptions)) {
      reactions.set(
        name,
        subscriptions.map(({ action, options }) => {
          this.runnerFor(`run "${action.id}" for "${name}"`, options.runner)
          return { actionId: action.id, options }
        }),
      )
    }
    return reactions
  }

  /** What `event` runs, refused when it is not this app's. */
  private reactionsTo(event: EventBuilder): readonly Reaction[] {
    // Refused rather than resolved by name, as an Action is: another app's
    // event may share the name and mean something else.
    if (this.app.events[event.name] !== event) {
      throw new RuntimeError(
        'internal',
        `Cannot emit ${event.name ? `"${event.name}"` : 'an event'}: it is not an event of this app.`,
      )
    }
    return this.reactions.get(event.name) ?? []
  }

  /** The payload as its subscribers receive it: through the event's schema. */
  private async parsePayload(event: EventBuilder, payload: unknown): Promise<unknown> {
    return event.payload ? validateOrThrow(event.payload, payload) : undefined
  }

  /** The runner a cancel goes to, refused at the call site when it cannot cancel. */
  private cancellingRunner(
    key: string,
    requested: string | undefined,
    /** What the caller asked for, for the errors: `unschedule "k"`, `schedule "a.b"`. */
    subject: string,
  ): { runner: CancellingRunner; runnerName: string } {
    const { runner, name } = this.runnerFor(subject, requested)
    // Narrowed, never copied: a runner written as a class keeps its `this`.
    if (!canCancel(runner)) {
      throw new RuntimeError(
        'internal',
        `Cannot ${subject}: runner "${name}" cannot take work back under "${key}". Give it a cancel.`,
      )
    }
    return { runner, runnerName: name }
  }

  /**
   * Everything about scheduling that can fail at the call site: the runner,
   * the action, the input. Kept apart from the enqueue, which an invocation
   * holds back until it commits.
   */
  private async prepareSchedule(
    actionId: string,
    input: unknown,
    options: EnqueueOptions,
    call: {
      principal: Principal
      trace?: Pick<TraceMeta, 'traceId' | 'invocationId'>
      surface?: Surface
    },
  ): Promise<{ runner: Runner; runnerName: string; job: Job }> {
    const { runner, name: runnerName } = this.runnerFor(`schedule "${actionId}"`, options.runner)

    const action = this.app.actions[actionId]
    if (!action) throw new RuntimeError('not_found', `Unknown action: ${actionId}`)
    await acceptInput(actionId, action, input)

    return {
      runner,
      runnerName,
      job: {
        actionId,
        input,
        principal: call.principal,
        ...spreadIf('surface', call.surface),
        ...(call.trace
          ? { trace: { traceId: call.trace.traceId, parentInvocationId: call.trace.invocationId } }
          : {}),
        ...(options.threadId ? { thread: { threadId: options.threadId } } : {}),
        pluginVersion: this.app.pluginOf[actionId]?.version ?? 1,
      },
    }
  }

  /**
   * Queue what an invocation scheduled, now that it has committed.
   *
   * A failure here cannot undo the commit, so it does not fail the call: the
   * caller was right that its writes landed. It is logged loudly instead. This
   * is the window the runtime cannot close on its own — data committed, job
   * not queued — and the reason work that must not be lost is recorded in the
   * application's own tables, in the same transaction, and dispatched from
   * there. See the guarantees page.
   */
  private async enqueueHeld(held: HeldSchedules['pending'], actionId: string): Promise<void> {
    // Nothing here is retried, so only a job behind a cancel that failed is
    // dropped: queued, it would sit beside the job it was meant to replace.
    const uncancelled = new Set<string>()
    for (const entry of (await Promise.all(held)).flat()) {
      const key = entry.kind === 'cancel' ? entry.key : entry.options.key
      const slot = queueSlot(entry.runnerName, key)
      const fields = {
        key,
        ...(entry.kind === 'job' ? { scheduledActionId: entry.job.actionId } : {}),
      }
      if (entry.kind === 'job' && uncancelled.has(slot)) {
        this.log.error(
          'schedule.dropped',
          `"${actionId}" committed, but the job it scheduled was not queued: taking back the one before it failed.`,
          fields,
        )
        continue
      }
      try {
        if (entry.kind === 'cancel') await entry.runner.cancel(entry.key)
        else await entry.runner.enqueue(entry.job, entry.options)
      } catch (error) {
        if (entry.kind === 'cancel') {
          uncancelled.add(slot)
          this.log.error(
            'schedule.cancel-failed',
            `"${actionId}" committed, but the job it took back may still run.`,
            { error, ...fields },
          )
        } else {
          this.log.error(
            'schedule.enqueue-failed',
            `"${actionId}" committed, but the job it scheduled could not be queued.`,
            { error, ...fields },
          )
        }
      }
    }
  }

  /**
   * The runner for an execution class, or the app's default.
   *
   * Every failure here names what was asked for and what exists, because the
   * alternative is a scheduling call that fails with "cannot read enqueue of
   * undefined" in a process nobody is watching.
   */
  private runnerFor(
    /** What is being asked, for the errors: `schedule "todos.run"`, `unschedule "nightly"`. */
    subject: string,
    requested: string | undefined,
  ): { runner: Runner; name: string } {
    const runners = this.options.runners ?? {}
    const name = requested ?? this.options.defaultRunner
    const available = Object.keys(runners)

    if (name === undefined) {
      throw new RuntimeError(
        'internal',
        available.length > 1
          ? `Cannot ${subject}: this app has runners (${available.join(', ')}) but no ` +
              `default. Pass { runner }, or defaultRunner to defineApp.`
          : `Cannot ${subject}: this runtime has no runner. Pass runners to defineApp.`,
      )
    }

    const runner = runners[name]
    if (!runner) {
      throw new RuntimeError(
        'internal',
        `Cannot ${subject} on runner "${name}": this app declares ` +
          `${available.length > 0 ? available.join(', ') : 'no runners'}.`,
      )
    }

    return { runner, name }
  }

  /**
   * Run a job the queue handed back.
   *
   * This is the whole worker contract, and it is `invoke` — so a job meets the
   * same validation, middleware, commit boundary and projection as a click. The
   * job id becomes the request key, which is what makes an at-least-once queue
   * safe to point at a mutating action: a redelivery replays the first
   * outcome instead of running it twice.
   */
  async runJob(job: Job, options: { jobId: string } & Delivery): Promise<InvokeResult> {
    const plugin = this.app.pluginOf[job.actionId]
    const recorded = job.pluginVersion ?? 1
    if (plugin && recorded > plugin.version) {
      throw new RuntimeError(
        'conflict',
        `"${job.actionId}" was scheduled by version ${recorded} of plugin "${plugin.id}", and this ` +
          `process runs version ${plugin.version}. It is left for a process that runs ${recorded} ` +
          'or later rather than read by code older than the work.',
        // A rollback or a rolling deploy: a newer process will take it, so
        // wait rather than spend an attempt.
        { retryable: true, retryAfterMs: JOB_VERSION_RETRY_MS },
      )
    }
    const call = {
      principal: job.principal,
      // A redelivery of a replacement replays its first outcome; another
      // replacement under the same key runs.
      requestKey: job.arming ? `${options.jobId}:${job.arming}` : options.jobId,
      ...spreadIf('attempt', options.attempt),
      ...spreadIf('surface', job.surface),
      ...(job.trace ? { trace: job.trace } : {}),
    }

    if (!job.thread) return this.invoke(job.actionId, job.input, call)

    return this.asTurnOf(job.thread.threadId, job.principal, (thread, signal) =>
      this.invoke(job.actionId, job.input, { ...call, thread, signal }),
    )
  }

  /**
   * Resolve the thread, authorize the sender, and create it if this send is
   * what brings it into existence.
   *
   * Shared by every way of taking a turn: a message, a job, a nested call
   * that names a thread. A guarantee that held for one and not the others
   * would not be a guarantee.
   *
   * Ahead of the queue because a refused sender should be refused now, not
   * after waiting behind a turn they were never allowed to follow.
   */
  async openThread(
    input: { threadId: string; principal: Principal; definition?: string },
    options: { background?: boolean } = {},
  ): Promise<Thread> {
    this.assertStorageOpen(`open thread "${input.threadId}"`)
    const { threadId, principal } = input

    const existing = await this.threadStore.get(threadId)
    const definitionId =
      existing?.definitionId ??
      this.resolveDefinition(input.definition, options.background === true)?.definitionId
    const definition = definitionId ? this.app.threads[definitionId] : undefined

    const prospective: Thread = existing ?? {
      id: threadId,
      orgId: principal.orgId,
      ...(definitionId ? { definitionId } : {}),
      createdAt: new Date().toISOString(),
    }

    if (definition) {
      const allowed = existing
        ? await definition.access.participate({ thread: existing, principal })
        : await (definition.access.create ?? definition.access.participate)({
            thread: prospective,
            principal,
          })

      if (!allowed) {
        throw new RuntimeError(
          'forbidden',
          existing
            ? `Not allowed to send to thread "${threadId}"`
            : `Not allowed to start thread "${threadId}"`,
        )
      }
    }

    return (
      existing ??
      (await this.threadStore.create({
        id: threadId,
        orgId: principal.orgId,
        ...(definitionId ? { definitionId } : {}),
      }))
    )
  }

  /**
   * Which kind of work a new thread is, from what the sender named.
   *
   * An app declaring exactly one kind need not say which — there is nothing to
   * be ambiguous about, and making every client name it would be ceremony. An
   * app declaring several must, because guessing which one a message belongs to
   * would pick a security policy on the sender's behalf.
   */
  private resolveDefinition(
    named: string | undefined,
    background: boolean,
  ): { definitionId: string } | undefined {
    const declared = Object.keys(this.app.threads)

    if (named) {
      if (!this.app.threads[named]) {
        throw new RuntimeError('bad_request', `No thread definition "${named}" in this app`)
      }
      return { definitionId: named }
    }

    if (declared.length === 1) return { definitionId: declared[0]! }
    if (declared.length === 0) return undefined
    // A job or nested call names no kind of thread. Guessing among several
    // would pick a security policy on its behalf, so it creates a thread with
    // none, which only its own organization may read or join.
    if (background) return undefined

    throw new RuntimeError(
      'bad_request',
      `This app declares ${declared.length} thread definitions (${declared.join(', ')}), ` +
        'so a send must name which kind of thread it is starting.',
    )
  }

  /**
   * Hold the right to run a turn in this thread until it finishes.
   *
   * Waits rather than refuses, because a second message on a busy thread is
   * normal use and the in-process queue already treats it that way — the lease
   * only extends that to threads whose turn is running somewhere else.
   *
   * The heartbeat is what makes the lease safe to expire. A holder that stops
   * renewing is presumed dead and its lease is taken over; a holder that finds
   * its own renewal refused has *been* taken over, and must abort — otherwise
   * two processes run one thread, each believing it is the one, which is the
   * failure the lease exists to prevent.
   */
  async takeTurnLease(
    threadId: string,
    controller: AbortController,
    options: { leaseMs?: number; waitMs?: number } = {},
  ): Promise<{ value: TurnLease; release(): Promise<void> }> {
    const signal = controller.signal
    const leaseMs = options.leaseMs ?? this.options.turnLeaseMs ?? 15_000
    const waitMs = options.waitMs ?? this.options.turnWaitMs ?? 30_000
    const holder = this.id('turn')
    const store = this.threadStore

    const deadline = Date.now() + waitMs
    let lease: TurnLease | undefined
    while (!(lease = await store.acquireTurn(threadId, { holder, leaseMs }))) {
      if (Date.now() >= deadline) {
        throw new RuntimeError(
          'conflict',
          `Thread "${threadId}" is running a turn elsewhere and did not finish in time.`,
        )
      }
      if (signal.aborted) throw signal.reason ?? new Error('Stopped before this turn started')
      // Polled rather than notified: a lease released by a process that then
      // crashed would leave a waiter listening for an event nobody will send.
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, leaseMs / 4)))
    }

    // Renewed at a third of the lease, so two heartbeats can be lost to a slow
    // network before anything is presumed dead.
    const timer = setInterval(
      () => {
        void store
          .renewTurn(threadId, lease, leaseMs)
          .then((held) => {
            if (held) return
            // Somebody else is running this thread now. Stopping is the only
            // honest response: continuing would write into a transcript another
            // process believes it owns, and both would be half right.
            clearInterval(timer)
            controller.abort(
              new Error(`Lost the turn lease on thread "${threadId}" — another process took it`),
            )
          })
          .catch(() => {
            // A transient failure is not a lost lease. The next beat decides, and
            // the lease outlives three of them.
          })
      },
      Math.max(1, Math.floor(leaseMs / 3)),
    )
    unrefIfPossible(timer)

    return {
      value: lease,
      async release() {
        clearInterval(timer)
        await store.releaseTurn(threadId, lease)
      },
    }
  }

  /**
   * Run something as its own turn in a thread.
   *
   * Opens an assistant message, hands the binding to the work, and closes the
   * message either way. Shared by jobs and by a nested invocation that names a
   * thread, because both have the same problem: an action with nowhere to
   * narrate writes into the null sink, and the work then leaves no account of
   * itself anywhere a reader would look.
   */
  private async asTurnOf<T>(
    threadId: string,
    principal: Principal,
    run: (
      thread: { threadId: string; messageId: string; lease: TurnLease },
      signal: AbortSignal,
    ) => Promise<T>,
    outer: { signal?: AbortSignal; turn?: { threadId: string; lease?: TurnLease } } = {},
  ): Promise<T> {
    const controller = new AbortController()
    const stop = () => controller.abort(outer.signal?.reason)
    if (outer.signal?.aborted) stop()
    outer.signal?.addEventListener('abort', stop, { once: true })

    // Into the thread whose turn the caller already holds: the caller was
    // admitted and owns the lease, so this turn carries it. Taking it again
    // would wait on itself until it gave up.
    const carried =
      outer.turn?.threadId === threadId && outer.turn.lease ? outer.turn.lease : undefined

    // Otherwise the same two steps as a message: admission before the first
    // event is written, then the lease, held until the last one.
    let taken: { value: TurnLease; release(): Promise<void> } | undefined
    try {
      if (!carried) {
        await this.openThread({ threadId, principal }, { background: true })
        taken = await this.takeTurnLease(threadId, controller)
      }
      const lease = carried ?? taken?.value
      if (!lease) throw new Error(`No turn lease for thread "${threadId}"`)

      const messageId = this.newId('msg')
      await this.emitThreadEvent(
        threadId,
        { type: 'message.started', messageId, role: 'assistant' },
        { lease },
      )
      try {
        const result = await run({ threadId, messageId, lease }, controller.signal)
        await this.emitThreadEvent(threadId, { type: 'message.completed', messageId }, { lease })
        return result
      } catch (error) {
        await this.emitThreadEvent(
          threadId,
          { type: 'message.failed', messageId, error: toWireError(error) },
          { lease },
        ).catch(() => {
          // The lease was lost: the thread is someone else's now, and saying
          // so in it is not this turn's to do.
        })
        throw error
      }
    } finally {
      outer.signal?.removeEventListener('abort', stop)
      await taken?.release().catch(() => {})
    }
  }

  /**
   * Run one action. Input is validated, facilities are composed, mutations are
   * recorded, and resource snapshots publish only after success (brief §9).
   */
  /**
   * Refuse a call that needs storage before storage is open.
   *
   * Calling an action while the server module loads runs before startup has
   * connected anything, and used to fail inside the driver with a message
   * about its offline queue. Boot work belongs in an `onStart` hook, which
   * runs once storage is open.
   */
  private assertStorageOpen(what: string): void {
    if (this.options.storageOpen?.() !== false) return
    throw new RuntimeError(
      'unavailable',
      `Cannot ${what}: Praxem has not started, so its storage is not connected yet. ` +
        'Run work at boot in an onStart hook (defineApp({ onStart: ({ runtime }) => … })), ' +
        'which runs once storage is open.',
      { retryAfterMs: 1_000 },
    )
  }

  async invoke<T = unknown>(
    actionId: string,
    input?: unknown,
    options: InvokeOptions = { principal: { orgId: 'default' } },
  ): Promise<InvokeResult<T>> {
    this.assertStorageOpen(`invoke "${actionId}"`)
    // Before anything else: a caller who may not act learns nothing about what
    // the input should have been, and leaves no request key claimed.
    await this.authorize(actionId, options)
    const declared = this.app.actions[actionId]
    if (options.readOnly && declared && effectOf(declared) !== 'read') {
      throw new RuntimeError(
        'bad_request',
        `"${actionId}" is not a read. A live read (useRead, client.read) runs only read ` +
          'actions, since it calls again on every change; call this one through client.actions.',
      )
    }

    const request = options.requestKey
      ? await requestIdentityOf(options.principal, actionId, options.requestKey)
      : undefined
    const store = this.options.idempotency
    if (!request || !store)
      return this.run(actionId, input, options, undefined, request?.idempotencyKey)

    // A read has no outcome worth claiming. Replaying a stored one would hand
    // back a snapshot from whenever the key was first used, which is the
    // opposite of what a read is for — and claiming every list would fill the
    // idempotency store with results nobody will ask for twice.
    if (declared && effectOf(declared) === 'read')
      return this.run(actionId, input, options, undefined, request.idempotencyKey)

    // The action is part of the key. Without it two different actions sharing a
    // request key — which a client generating one key per user gesture will do —
    // each return the other's stored result.
    const key = request.claimKey
    const claim = await store.begin(key, {
      fingerprint: fingerprintOf(actionId, input),
      leaseMs: this.options.invocationLeaseMs ?? DEFAULT_INVOCATION_LEASE_MS,
    })

    if (claim.status === 'mismatch') {
      throw new RuntimeError(
        'conflict',
        `Request key "${options.requestKey}" was already used for a different ${actionId} call. ` +
          'A key names one intent, so reusing it with different arguments would either return ' +
          'the wrong result or run something the caller thinks was deduplicated.',
        // The arguments are what the key disagrees with, and a redelivery carries
        // the same ones. Retrying is the one thing that cannot resolve this.
        { retryable: false },
      )
    }
    if (claim.status === 'done') return claim.result as InvokeResult<T>
    if (claim.status === 'in_flight') {
      throw new RuntimeError('conflict', `Request "${options.requestKey}" is already in flight`, {
        // Nothing is wrong with the request; another attempt simply holds it.
        retryable: true,
        // The lease is the bound, and the configured one rather than what is
        // left of the holder's: `begin` reports that a claim is live without
        // reporting when it expires, so this over-waits by up to one lease
        // rather than reading a remaining time nothing returns. Over-waiting
        // costs latency; under-waiting costs an attempt, and attempts are the
        // scarce thing.
        retryAfterMs: this.options.invocationLeaseMs ?? DEFAULT_INVOCATION_LEASE_MS,
      })
    }

    const leaseMs = this.options.invocationLeaseMs ?? DEFAULT_INVOCATION_LEASE_MS
    const lease = maintainClaimLease({
      store,
      key,
      token: claim.token,
      leaseMs,
      requestKey: request.requestKey,
      log: this.log.child({ actionId, requestKey: options.requestKey, attemptId: claim.token }),
    })

    try {
      // `run` passes the transaction handle to completion. A store backed by
      // the same database can join it; Redis cannot, so the execution-journal
      // note deliberately keeps that dual-write crash window open rather than
      // claiming this lease protocol closes it.
      return await this.run<T>(
        actionId,
        input,
        options,
        {
          store,
          key,
          token: claim.token,
          requestKey: request.requestKey,
          lease,
        },
        request.idempotencyKey,
      )
    } catch (error) {
      // A failed attempt must not poison the key: the caller is expected to
      // retry, and a claim nobody can release would block it forever. Reaching
      // here means the transaction did not commit — nothing after it throws —
      // so an outcome `complete` already recorded describes rolled-back work
      // and goes too. (Under `transaction: false` the steps committed and stay;
      // the outcome still goes, so a retry runs the body and its keys dedupe.)
      await store.release(key, claim.token)
      throw error
    } finally {
      await lease.stop()
    }
  }

  /** `ctx.invoke`: authorized like any call, run in the caller's transaction. */
  private async invokeNested<T = unknown>(
    actionId: string,
    input: unknown,
    options: InvokeOptions,
    joined: JoinedTransaction,
  ): Promise<InvokeResult<T>> {
    await this.authorize(actionId, options)
    return this.run<T>(actionId, input, options, undefined, undefined, joined)
  }

  private async run<T = unknown>(
    actionId: string,
    input?: unknown,
    options: InvokeOptions = { principal: { orgId: 'default' } },
    /** Present when this invocation is deduplicating against a request key. */
    claim?: {
      store: IdempotencyStore
      key: string
      token: string
      requestKey: string
      lease: ClaimLease
    },
    idempotencyKey?: string,
    /** The caller's transaction, when this is a nested call. */
    joined?: JoinedTransaction,
  ): Promise<InvokeResult<T>> {
    const action = this.app.actions[actionId]
    const plugin = this.app.pluginOf[actionId]
    if (!action || !plugin) throw new RuntimeError('not_found', `Unknown action: ${actionId}`)

    const parsed = await acceptInput(actionId, action, input)
    const changeSet = joined?.changes ?? new ChangeSet()
    const projection = this.options.projection ?? 'on-success'
    const controller = new AbortController()
    options.signal?.addEventListener('abort', () => controller.abort(options.signal?.reason))
    if (claim?.lease.signal.aborted) controller.abort(claim.lease.signal.reason)
    else
      claim?.lease.signal.addEventListener(
        'abort',
        () => controller.abort(claim.lease.signal.reason),
        { once: true },
      )

    const trace: TraceMeta = {
      traceId: options.trace?.traceId ?? this.newTraceId(),
      invocationId: this.newId('inv'),
      ...options.trace,
      ...(options.thread
        ? { threadId: options.thread.threadId, messageId: options.thread.messageId }
        : {}),
    }

    // By default the action's writes and the version bumps they produce run
    // inside one transaction, and so do nested calls: they join it rather than
    // open their own. Projection intent and scheduled jobs join it too when the outbox is
    // `transactional`; otherwise they are recorded after the fact, and the
    // idempotency stores never join it. What holds in each case is stated on
    // `TransactionRunner`. → `docs/ideas/praxem-execution-journal.md`
    //
    // `transaction: false`: no transaction around the body. Its children commit
    // on their own, each write commits alone, and what it schedules is
    // persisted at the call. `ctx.invoke` refuses it inside a transaction,
    // before `invokeNested` or a thread turn, so it is never `joined` here.
    const alone = action.transaction === false
    const scheduled: HeldSchedules = joined?.scheduled ?? {
      pending: [],
      count: 0,
      // Per attempt rather than per intent when nothing is held: a retry is
      // not a replay of what this attempt already persisted, and could take
      // another path. A schedule a retry must not repeat names its own key.
      scope: alone ? trace.invocationId : (idempotencyKey ?? trace.invocationId),
      ...spreadIf(
        'atCall',
        alone
          ? {
              release: (entries: HeldEntry[]) => this.releaseNow(entries, trace.invocationId),
              tail: Promise.resolve(),
            }
          : undefined,
      ),
    }
    try {
      const work = async (tx: TransactionHandle): Promise<InvokeResult<T>> => {
        const transaction: JoinedTransaction | undefined = alone
          ? undefined
          : (joined ?? { tx, scheduled, changes: changeSet })
        // `on-commit` records each mutation as its store call returns. The
        // appends are collected rather than fired and forgotten, so the
        // transaction cannot commit before the intent it depends on is written —
        // and an append that fails fails the invocation instead of vanishing
        // into an unhandled rejection.
        const recorded: Array<Promise<void>> = []
        // A claimed attempt must cross its fence before any projection intent
        // becomes durable. `on-commit` remains available to unclaimed local
        // work, but cannot publish a stale attempt after another took over.
        // A nested call's writes reach the caller's hook: the change set is shared.
        if (projection === 'on-commit' && !claim && !joined && !alone) {
          // A type's readers are told once per invocation only when nothing is
          // delivered before the commit. Otherwise a drain mid-action can send
          // the first type change, a read re-runs on a half-done state, and a
          // later write of that type must announce again or it is never heard.
          const announced = this.options.outbox?.transactional ? new Set<string>() : undefined
          changeSet.onCommit((change) => {
            recorded.push(
              this.record([change], trace.invocationId, options.principal, tx, announced),
            )
          })
        }

        const env = this.envFor(plugin, changeSet, {
          principal: options.principal,
          surface: options.surface ?? 'ui',
          signal: controller.signal,
          trace,
          thread: options.thread,
          actionId,
          caller: actionId,
          execution: {
            ...spreadIf('idempotencyKey', idempotencyKey),
            ...spreadIf('attemptId', claim?.token),
            ...spreadIf('attempt', options.attempt),
          },
          ...spreadIf('requestKey', options.requestKey),
          ...spreadIf('attemptId', claim?.token),
          tx,
          scheduled,
          ...spreadIf('transaction', transaction),
          ...(alone ? { alone: true } : {}),
        })

        const facilities = action.context ? await action.context(env) : {}
        const ctx = {
          // One definition of what every action gets. Rebuilding it here is how
          // `schedule` came to exist on the type and not at runtime.
          ...baseContext(env),
          // A plugin's own stores are base context, not a composed facility: the
          // plugin declared them once, and no action varies in whether it has them.
          // Its services likewise.
          ...(plugin.store ? { store: env.stores.forCurrentPlugin() } : {}),
          ...this.servicesFor(plugin),
          ...facilities,
        }

        const invocation = invocationOf(action, plugin, options.surface ?? 'ui')

        let output: unknown
        try {
          // app -> plugin -> action -> execute. Denial is a throw, so nothing
          // after a rejected check runs, including the store mutations.
          const run = chainMiddleware(
            // host -> app -> plugin -> action: each layer can constrain the next
            // and none can escape the one outside it.
            [
              ...(this.options.middleware ?? []),
              ...this.app.middleware,
              ...plugin.middleware,
              ...(action.use ?? []),
            ],
            { ...(ctx as object), invocation, input: parsed } as MiddlewareContext<any>,
            () => Promise.resolve(action.execute(parsed as never, ctx as never)),
          )
          output = await run()
        } catch (error) {
          // Rethrowing rolls the transaction back, so the writes go with it
          // (under `transaction: false` there is none: they committed and stay).
          throw asRuntimeError(error, actionId)
        }
        // A nested call failed and the action carried on. Its writes are in
        // this transaction and cannot be taken out of it alone.
        if (transaction?.failure) throw transaction.failure
        // What it scheduled without awaiting is persisted before its outcome
        // is: otherwise a crash after `complete` loses a job behind a success.
        if (scheduled.atCall) {
          await scheduled.atCall.tail
          if (scheduled.atCall.failure !== undefined) throw scheduled.atCall.failure
        }

        if (action.output) {
          output = await this.validateOutput(action, output)
        }
        // Before the commit, so a value no caller could be sent rolls the writes
        // back with it. Under `transaction: false` they have committed already,
        // as any failure after a write leaves them.
        supportedOrThrow(`Output from "${actionId}"`, () => assertValue(output))

        const result = {
          output: output as T,
          // Without a transaction each step and write recorded itself as it
          // committed, and was folded into `changeSet` after: the caller still
          // hears about all of them, once each.
          changes: this.shareable(changeSet.changes()),
          resources: this.envelopesFrom(action, output),
          ...spreadIf('depends', this.dependenciesOf(action, parsed, options.principal)),
        }

        // A store that can join `tx` may commit the work and accepted outcome
        // together. Redis cannot join a database transaction; for that shape
        // an application outbox or authoritative journal is still required to
        // close the crash window. What always holds here is the fence: only the
        // current token may advance the runtime outcome or its projections.
        if (claim) {
          // Stop and join renewal first, so it cannot race completion and
          // extend a key after it has become a retained outcome.
          await claim.lease.stop()
          if (!claim.lease.owned) throw new AttemptSupersededError(claim.requestKey)
          const accepted = await claim.store.complete(claim.key, {
            token: claim.token,
            result,
            tx,
          })
          if (!accepted) throw new AttemptSupersededError(claim.requestKey)
        }

        // The outermost call records for every call it made, once. Without a
        // transaction each step and write already recorded its own.
        if (joined || alone) return result
        if (projection === 'on-success' || claim)
          await this.record(changeSet.changes(), trace.invocationId, options.principal, tx)
        else await Promise.all(recorded)

        // A job the action scheduled is written with its writes, when the
        // outbox can join the transaction: it then exists if and only if they
        // committed, and the dispatcher hands it to its runner afterwards.
        // Without an outbox that can join, they are queued after the commit,
        // best effort.
        if (this.options.outbox?.transactional && scheduled.pending.length > 0) {
          const held = (await Promise.all(scheduled.pending.splice(0))).flat()
          await this.options.outbox.append(outboxRecordsOf(held, trace.invocationId), tx)
        }

        return result
      }
      const committed = joined
        ? await work(joined.tx)
        : alone
          ? await work(undefined)
          : await this.transactions.run(work)
      // Committed by the caller, later: delivery is the caller's too.
      if (joined) return committed

      // Only now, with the data durable, is there anything worth telling anyone.
      this.deliver()
      await this.enqueueHeld(scheduled.pending, actionId)
      return committed
    } catch (error) {
      // What it scheduled without awaiting lands before the failure is
      // reported, and before a request key is released for a retry.
      if (scheduled.atCall) await scheduled.atCall.tail
      const failure = asRuntimeError(error, actionId)

      // The client is told only that it failed, so this line is the only place
      // the reason survives. Logged once, here, where the invocation is known.
      if (isConcealed(failure)) {
        this.log.error('invocation.failed', `"${actionId}" failed with an unclassified error.`, {
          error: failure.cause,
          invocationId: trace.invocationId,
          traceId: trace.traceId,
          actionId,
        })
      }

      // The caller's transaction is now unable to commit, and the caller repairs
      // everything it touched, this call's changes included, when it rolls back.
      if (joined) {
        joined.failure ??= failure
        throw failure
      }

      // Ownership loss is not an Action failure. Its outcome and projections
      // are discarded; repairing from a stale attempt would itself publish
      // after the fence and let the loser disturb the accepted attempt.
      if (error instanceof AttemptSupersededError || (claim && !claim.lease.owned)) {
        throw new AttemptSupersededError(claim?.requestKey ?? options.requestKey ?? 'unknown')
      }

      // A read changed nothing, so there is nothing to put right.
      if (effectOf(action) === 'read') throw failure

      // Without a transaction what it touched committed, step by step, and was
      // published as it did: there is nothing to put right, but the caller
      // is still told what to read again.
      const touched = changeSet.changes()
      if (!alone) await this.repair(touched, trace.invocationId, options.principal)

      // The caller may have no socket, so the refs travel with the error too.
      failure.invalidate = {
        resources: touched.flatMap((change) => (change.kind === 'collection' ? [] : [change.ref])),
        collections: touched.flatMap((change) =>
          change.kind === 'collection' ? [change.collection] : [],
        ),
      }
      throw failure
    }
  }

  /**
   * Tell everyone to re-read what a failed mutation touched.
   *
   * A rollback makes the *server* consistent again; it does nothing for a client
   * that already believes something. Three ways that happens: `on-commit`
   * published as the mutations landed and they were then rolled back; a write
   * committed and something after it failed, so the caller was told "failed"
   * while the row stands; or there is no transaction runner and the writes
   * simply stayed.
   *
   * In none of those can the client work out what is true, and guessing would
   * be worse than asking — so it is told to re-read, and the server does not
   * pretend to know either. This runs after the rollback, so its records are
   * not the ones that just went away with it.
   *
   * Only for mutations. A failed read changed nothing, so there is nothing to
   * repair and the error alone is the honest answer.
   */
  private async repair(
    changes: Change[],
    invocationId: string,
    principal: Principal,
  ): Promise<void> {
    if (changes.length === 0) return

    // A read computed from these types may have counted the writes that stayed.
    const records = [
      ...changes.map((change) => this.invalidationFor(change)),
      ...this.typeChanges(changes, principal),
    ].map((projection) => ({
      id: this.newId('proj'),
      invocationId,
      createdAt: new Date().toISOString(),
      ...projection,
    }))

    await this.options.outbox!.append(records)
    this.deliver()
  }

  /** What to publish so a client stops trusting what a failed change touched. */
  private invalidationFor(change: Change): { topic: Topic; frame: ServerFrame } {
    if (change.kind === 'collection') {
      return {
        topic: this.topics.collection(change.collection),
        frame: { t: 'collection.invalidated', collection: change.collection },
      }
    }

    // Both an update and a delete become the same admission: this may not be
    // what you think. Publishing a delete would assert something the rollback
    // makes untrue.
    return {
      topic: this.topics.resource(change.ref.type, change.ref.id),
      frame: { t: 'resource.invalidated', resource: change.ref },
    }
  }

  /**
   * A schema nothing checks is decoration, so output is parsed too — but the
   * response to a bad payload depends on what already happened.
   *
   * A read has changed nothing, so it throws. A mutation has already committed
   * by this point, and discarding a successful write to punish a schema
   * mismatch loses more than it protects: the caller is left believing nothing
   * happened while the database says otherwise. So it reports loudly and
   * returns what the action produced.
   */
  private async validateOutput(
    action: Action<any, any, any, any>,
    output: unknown,
  ): Promise<unknown> {
    if (!action.output) return output

    try {
      return await validate(action.output, output)
    } catch (error) {
      const detail = error instanceof ValidationError ? error.message : String(error)

      if (effectOf(action) === 'read') {
        throw new RuntimeError('validation_failed', `Invalid output from "${action.id}": ${detail}`)
      }

      this.log.warn(
        'output.invalid-after-commit',
        `Invalid output from "${action.id}" after it already committed: ${detail}`,
        { actionId: action.id },
      )
      return output
    }
  }

  /**
   * Search one resource type. The uniform half of discovery: every resource
   * answers the same input shape, so a caller searching six types writes one
   * mapping rather than six.
   */
  async list(
    type: string,
    input: ResourceListInput = {},
    options: InvokeOptions = { principal: { orgId: 'default' } },
  ): Promise<{ items: unknown[]; nextCursor?: string; resources: ResourceEnvelope[] }> {
    const { resource, ctx } = await this.discoveryContext(type, options)

    const list = resource.list
    if (!list) {
      throw new RuntimeError('not_found', `Resource "${type}" is not searchable`)
    }

    const result = (await this.guarded(
      type,
      'list',
      ctx,
      input,
      () => Promise.resolve(list(input, ctx)),
      options,
    )) as ResourceListResult<unknown>
    const items = await readable(resource.canRead, result.items, ctx)
    return {
      items,
      ...spreadIf('nextCursor', result.nextCursor),
      resources: this.envelopesOf(type, items),
    }
  }

  /** Batch fetch by identity. Missing ids are omitted, never returned as null. */
  async resolve(
    type: string,
    ids: string[],
    options: InvokeOptions = { principal: { orgId: 'default' } },
  ): Promise<{ items: unknown[]; resources: ResourceEnvelope[] }> {
    const { resource, ctx } = await this.discoveryContext(type, options)

    const resolveIds = resource.resolve
    if (!resolveIds) {
      throw new RuntimeError('not_found', `Resource "${type}" cannot be resolved`)
    }

    const resolved = (await this.guarded(
      type,
      'resolve',
      ctx,
      { ids },
      () => Promise.resolve(resolveIds(ids, ctx)),
      options,
    )) as unknown[]
    const items = await readable(resource.canRead, resolved, ctx)
    return { items, resources: this.envelopesOf(type, items) }
  }

  /** Host, app, plugin, action: the order middleware nests in, for the same reason. */
  private guardsOf(plugin: AnyPlugin, action?: Action): readonly Guard[] {
    return [
      ...(this.options.guards ?? []),
      ...this.app.guards,
      ...plugin.guards,
      ...(action?.guards ?? []),
    ]
  }

  /**
   * Refuse an invocation its guards do not admit, before anything about it runs.
   * An unknown action is `not_found` here rather than in `run`, so a refusal
   * and a miss are told apart in the same place.
   */
  private async authorize(actionId: string, options: InvokeOptions): Promise<void> {
    const action = this.app.actions[actionId]
    const plugin = this.app.pluginOf[actionId]
    // A server-only action answers a remote caller exactly as a missing one
    // does, so the network learns nothing about it.
    if (!action || !plugin || !reachable(action, options.remote))
      throw new RuntimeError('not_found', `Unknown action: ${actionId}`)
    const invocation = invocationOf(action, plugin, options.surface ?? 'ui')
    await this.refuseUnless(
      { principal: options.principal, invocation, action, plugin },
      this.guardsOf(plugin, action),
      actionId,
    )
  }

  /**
   * Run guards in order and stop at the first refusal. A guard's own
   * `RuntimeError` reaches the caller as thrown, with its message; anything
   * else it throws is concealed the way an action's failure is.
   */
  private async refuseUnless(
    context: GuardContext,
    guards: readonly Guard[],
    id: string,
  ): Promise<void> {
    for (const guard of guards) {
      let admitted: boolean
      try {
        admitted = await guard(context)
      } catch (error) {
        throw asRuntimeError(error, id)
      }
      if (!admitted) {
        throw new RuntimeError('forbidden', `Not allowed to call "${id}".`)
      }
    }
  }

  /** `refuseUnless` as a yes or no, for a caller asking ahead of time. */
  private async answers(context: GuardContext, guards: readonly Guard[]): Promise<boolean> {
    try {
      await this.refuseUnless(context, guards, context.invocation.id)
      return true
    } catch (error) {
      if (isRefusal(error)) return false
      throw error
    }
  }

  /** Every action this caller may invoke on this surface, in declaration order. */
  private async admittedActions(principal: Principal, options: CanOptions): Promise<Action[]> {
    const actions = Object.values(this.app.actions)
    const admitted = await Promise.all(
      actions.map((action) => this.can(principal, action.id, options)),
    )
    return actions.filter((_, index) => admitted[index])
  }

  /**
   * Discovery is an access path too, so it runs the same middleware an action
   * would. A check that only guards actions leaves `list` and `resolve` open,
   * and reading another tenant's records is a breach even when nothing is
   * written.
   */
  private async guarded(
    type: string,
    operation: 'list' | 'resolve',
    ctx: ActionContext<object>,
    input: unknown,
    run: () => Promise<unknown>,
    options: InvokeOptions,
    /** The list, when this read is a watch of one, for the guards to see. */
    collection?: CollectionRef,
  ): Promise<unknown> {
    const plugin = this.app.pluginOfResource[type]
    if (!plugin) throw new RuntimeError('not_found', `Unknown resource: ${type}`)
    const invocation = discoveryOf(
      type,
      operation,
      plugin,
      this.app.resources[type]?.describe,
      options.surface ?? 'ui',
    )

    // The app's and the plugin's guards cover discovery as they cover actions;
    // there is no action here for an action's guards to belong to.
    const context: GuardContext = {
      principal: options.principal,
      invocation,
      action: undefined,
      plugin,
      // What the read is about, so a rule can be per resource or per list.
      ...spreadIf('resource', this.app.resources[type]),
      ...spreadIf('collection', collection),
    }
    await this.refuseUnless(context, this.guardsOf(plugin), invocation.id)

    return chainMiddleware(
      [...(this.options.middleware ?? []), ...this.app.middleware, ...plugin.middleware],
      { ...(ctx as object), invocation, input } as MiddlewareContext<any>,
      run,
    )()
  }

  /**
   * Discovery runs with the same facilities an action would get — the plugin's
   * stores and services and the caller's principal — but records no changes,
   * because it reads.
   */
  private async discoveryContext(
    type: string,
    options: InvokeOptions,
  ): Promise<{ resource: Resource<any, any, any, any>; ctx: ActionContext<object> }> {
    const resource = this.app.resources[type]
    const plugin = this.app.pluginOfResource[type]
    if (!resource || !plugin) throw new RuntimeError('not_found', `Unknown resource: ${type}`)

    const controller = new AbortController()
    options.signal?.addEventListener('abort', () => controller.abort(options.signal?.reason))

    const env = this.envFor(plugin, new ChangeSet(), {
      principal: options.principal,
      surface: options.surface ?? 'ui',
      signal: controller.signal,
      trace: { traceId: this.newTraceId(), invocationId: this.newId('read') },
      caller: `resource:${type}`,
    })

    return {
      resource,
      ctx: {
        ...baseContext(env),
        ...(plugin.store ? { store: env.stores.forCurrentPlugin() } : {}),
        ...this.servicesFor(plugin),
      },
    }
  }

  /**
   * Lift the resources an action declared out of its output.
   *
   * Only what `returns` names is extracted. Nothing is inferred from the shape
   * of the payload — a heuristic that writes anything resource-shaped into the
   * cache is a heuristic that eventually writes the wrong object under a real
   * identity.
   */
  private envelopesFrom(action: Action<any, any, any, any>, output: unknown): ResourceEnvelope[] {
    const declaration = action.returns
    if (!declaration || output === undefined || output === null) return []

    // An action's output for a per-viewer resource is whatever the action
    // built, not what `resolve` would hand this caller, so it is not lifted
    // into the cache. The change announces it, and the caller reads it again.
    // A `list` or `resolve` result is that read, and is lifted as usual.
    const lifted = (type: string, value: unknown) =>
      this.app.resources[type]?.perViewer ? [] : this.envelopesOf(type, value)
    if (typeof declaration === 'string') return lifted(declaration, output)

    if (typeof output !== 'object') return []
    const record = output as Record<string, unknown>

    return Object.entries(declaration).flatMap(([property, type]) => lifted(type, record[property]))
  }

  /** One value or an array of them, each resolved against its resource. */
  private envelopesOf(type: string, value: unknown): ResourceEnvelope[] {
    if (value === undefined || value === null) return []

    const resource = this.app.resources[type]
    if (!resource) return []

    const entities = Array.isArray(value) ? value : [value]

    return entities.flatMap((entity): ResourceEnvelope[] => {
      if (!entity || typeof entity !== 'object') return []
      const id = (entity as Record<string, unknown>)[resource.key]
      if (typeof id !== 'string' && typeof id !== 'number') return []

      const version = resource.versionOf(entity)
      return [
        {
          type,
          id: String(id),
          ...(version !== undefined ? { version } : {}),
          data: entity,
        },
      ]
    })
  }

  /**
   * Record projection intent durably, then let delivery happen separately.
   *
   * The invocation completes once the intent is durable — not once every client
   * has the frame. A disconnected browser cannot make an action fail, and a
   * failed publish cannot lose a change that already committed.
   */
  /**
   * Write down what to publish. Called inside the invocation's transaction, so
   * the intent commits with the data that justifies it — a crash between the
   * two would otherwise lose the update permanently.
   *
   * Delivery is deliberately not part of this: it happens after the commit,
   * because publishing something a transaction then rolls back is the failure
   * this whole boundary exists to prevent.
   */
  /**
   * Changes as they may leave this process: a per-viewer record's data is
   * replaced by an invalidation, and a list change that would carry such a
   * record becomes a plain invalidation of the list. What a store returned
   * was computed for nobody in particular.
   */
  private shareable(changes: Change[]): Change[] {
    const perViewer = (type: string) => this.app.resources[type]?.perViewer === true
    return changes.map((change): Change => {
      if (change.kind === 'updated' && perViewer(change.ref.type)) {
        return { kind: 'invalidated', ref: change.ref }
      }
      if (
        change.kind === 'collection' &&
        change.added?.some((entry) => perViewer(entry.ref.type))
      ) {
        return { kind: 'collection', collection: change.collection, ...spreadIf('key', change.key) }
      }
      return change
    })
  }

  private async record(
    changes: Change[],
    invocationId: string,
    principal: Principal,
    tx?: TransactionHandle,
    /** Types already announced by this invocation, under `on-commit`. */
    announced?: Set<string>,
  ): Promise<void> {
    if (changes.length === 0) return
    this.assertStorageOpen('announce changes')

    const records: ProjectionRecord[] = [
      ...[
        ...this.shareable(changes).map((change) => this.frameFor(change)),
        ...this.typeChanges(changes, principal, announced),
      ].map((projection) => ({
        id: this.newId('proj'),
        // The invocation that produced it, not a fresh id — otherwise a
        // projection cannot be traced back to the work that caused it, which is
        // exactly what you want during a recovery.
        invocationId,
        createdAt: new Date().toISOString(),
        ...projection,
      })),
      // With the change, so a revoked grant and the re-check of the sockets
      // that relied on it commit together, or neither does. From the changes
      // as written, not as shared: narrowing reads the grant's own fields.
      ...this.revalidationsFor(changes).map((match) => ({
        id: this.newId('proj'),
        invocationId,
        createdAt: new Date().toISOString(),
        topic: this.topics.sessionControl(),
        frame: {
          t: 'sessions.revalidate' as const,
          ...spreadIf('orgId', match.orgId),
          ...spreadIf('userId', match.userId),
        },
      })),
    ]

    await this.options.outbox!.append(records, tx)
  }

  /**
   * Whose live sockets to re-check, after changes to records that decide
   * access. One entry per distinct match, and an empty match (every socket)
   * replaces the rest: a deletion carries no record to narrow by.
   */
  private revalidationsFor(changes: Change[]): SessionMatch[] {
    const matches = new Map<string, SessionMatch>()
    for (const change of changes) {
      if (change.kind === 'collection') continue
      const policy = this.app.resources[change.ref.type]?.grantsAccess
      if (!policy) continue
      if (policy === true || change.kind !== 'updated') return [{}]
      const named = policy(change.data)
      for (const match of isMatchList(named) ? named : [named]) {
        if (match.orgId === undefined && match.userId === undefined) return [{}]
        matches.set(`${match.orgId ?? ''}\u0000${match.userId ?? ''}`, match)
      }
    }
    return [...matches.values()]
  }

  /**
   * Hand a recorded job to its runner, under the key it was scheduled with.
   *
   * A runner that refuses the job as terminal (options it can never take, say)
   * has said no pass will go better, so the record is dropped, loudly. Left
   * pending, it would be offered every pass for ever and hold back every job
   * and cancel recorded after it under the same key.
   */
  private async enqueueRecorded(record: JobRecord): Promise<void> {
    const runner = this.options.runners?.[record.runner]
    if (!runner) {
      throw new Error(
        `Job ${record.id} names runner "${record.runner}", which this app does not declare`,
      )
    }
    try {
      await runner.enqueue(record.job, record.options)
    } catch (error) {
      if (!isTerminal(error)) throw error
      this.log.error(
        'schedule.refused',
        `Runner "${record.runner}" refused the job "${record.job.actionId}" scheduled, and no ` +
          'retry would change that: it is dropped.',
        { error, jobId: record.id, invocationId: record.invocationId },
      )
    }
  }

  /** Hand a recorded cancel to its runner. */
  private async cancelRecorded(record: CancelRecord): Promise<void> {
    const runner = this.options.runners?.[record.runner]
    if (!runner) {
      throw new Error(
        `Cancel ${record.id} names runner "${record.runner}", which this app does not declare`,
      )
    }
    if (!canCancel(runner)) {
      throw new Error(`Cancel ${record.id} names runner "${record.runner}", which cannot cancel`)
    }
    await runner.cancel(record.key)
  }

  /**
   * Hand the outbox to the delivery worker. Called after the commit returns,
   * and not awaited: delivery is retried until it succeeds and the caller is
   * not waiting on anyone's socket.
   */
  private deliver(): void {
    void this.projections.drain()
  }

  /**
   * One `type.changed` per resource type the changes touched, for reads
   * computed from that type. To the writer's organization: what it wrote is
   * that organization's records.
   */
  private typeChanges(
    changes: Change[],
    principal: Principal,
    /** Skipped, and added to: types this invocation already announced. */
    announced = new Set<string>(),
  ): Array<{ topic: Topic; frame: ServerFrame }> {
    const types = new Set(
      changes.flatMap((change) =>
        change.kind === 'collection' || announced.has(change.ref.type) ? [] : [change.ref.type],
      ),
    )
    for (const type of types) announced.add(type)
    return [...types].map((type) => ({
      topic: this.topics.type(principal.orgId, type),
      frame: { t: 'type.changed', type },
    }))
  }

  /** Which topic a change projects onto, and the frame it becomes. */
  private frameFor(change: Change): { topic: Topic; frame: ServerFrame } {
    if (change.kind === 'invalidated') {
      return {
        topic: this.topics.resource(change.ref.type, change.ref.id),
        frame: { t: 'resource.invalidated', resource: change.ref },
      }
    }
    if (change.kind === 'updated') {
      return {
        topic: this.topics.resource(change.ref.type, change.ref.id),
        frame: {
          t: 'resource.updated',
          resource: change.ref,
          data: change.data,
          ...spreadIf('version', change.version),
        },
      }
    }
    if (change.kind === 'deleted') {
      return {
        topic: this.topics.resource(change.ref.type, change.ref.id),
        frame: {
          t: 'resource.deleted',
          resource: change.ref,
          ...spreadIf('version', change.version),
        },
      }
    }
    const topic = this.topics.collection(change.collection, change.key)
    if (change.added || change.removed) {
      return {
        topic,
        frame: {
          t: 'collection.changed',
          collection: change.collection,
          ...spreadIf('key', change.key),
          ...spreadIf('added', change.added?.map(toEntryWire)),
          ...spreadIf('removed', change.removed),
        },
      }
    }
    return {
      topic,
      frame: {
        t: 'collection.invalidated',
        collection: change.collection,
        ...spreadIf('key', change.key),
      },
    }
  }

  /**
   * Tell watchers that something changed which no action wrote: a legacy
   * code path, a script, an import. Each change goes out as an invalidation
   * and every client holding it reads it again, as itself.
   *
   * Pass `tx` to record the announcement in the transaction that made the
   * write, on a `transactional` outbox: it then goes out only if that write
   * commits, on the next drain after it does. A process without the runtime
   * appends `announcements(...)` to its own outbox instead.
   */
  async announce(
    changes: readonly ExternalChange[],
    options: { tx?: TransactionHandle; source?: string } = {},
  ): Promise<void> {
    if (changes.length === 0) return
    await this.options.outbox!.append(
      announcements(changes, { topics: this.topics, source: options.source ?? 'announce' }),
      options.tx,
    )
    // Without a transaction the records are already durable. With one they
    // become visible at its commit, and the poll or the next drain sends them.
    this.deliver()
  }

  /**
   * Tell every process to re-check its live sockets matching `match` — call it
   * after changing what someone may see: a role, a membership, a share. Each
   * process re-runs its host's session validation and every subscription's
   * join check, and drops what is now refused. Omit `match` to re-check all.
   */
  revalidateSessions(match: { orgId?: string; userId?: string } = {}): Promise<void> {
    return this.options.backplane.publish(this.topics.sessionControl(), {
      t: 'sessions.revalidate',
      ...spreadIf('orgId', match.orgId),
      ...spreadIf('userId', match.userId),
    })
  }

  /** Deliver whatever is pending. Exposed for tests and standalone workers. */
  drainProjections(): Promise<number> {
    return this.projections.drain()
  }

  publish(topic: Topic, message: BackplaneMessage): Promise<void> {
    return this.options.backplane.publish(topic, message)
  }

  subscribe(topic: Topic, handler: (message: BackplaneMessage) => void): Promise<Subscription> {
    return this.options.backplane.subscribe(topic, handler)
  }

  get threadStore(): ThreadStore {
    return this.options.threads
  }

  /**
   * Append a thread event, then project it.
   *
   * A transient event skips the log entirely: it is published with no cursor,
   * so it reaches whoever is watching now and is absent from any later replay.
   */
  async emitThreadEvent(
    threadId: string,
    event: ThreadEvent,
    options: { transient?: boolean; lease?: TurnLease } = {},
  ): Promise<void> {
    if (options.transient) {
      await this.publish(this.topics.thread(threadId), {
        t: 'thread.event',
        threadId,
        event,
        transient: true,
      })
      return
    }

    const cursor = await this.options.threads.append(threadId, event, options.lease)
    await this.publish(this.topics.thread(threadId), { t: 'thread.event', threadId, cursor, event })
  }

  id(prefix: string): string {
    return this.newId(prefix)
  }

  /**
   * A plugin's store factory, bound once to the services the app opened.
   *
   * Resolved lazily and cached rather than at construction, because a store
   * function may read a service eagerly and the services are not open until
   * `start()`. Cached because binding is per plugin, not per invocation — the
   * factory it returns is what varies with the principal.
   */
  private storeFactoryFor(plugin: AnyPlugin): StoreFactory<StoreRecord> | undefined {
    if (!plugin.store) return undefined

    const cached = this.storeFactories.get(plugin.id)
    if (cached) return cached

    const factory = plugin.store(this.app.services) as StoreFactory<StoreRecord>
    this.storeFactories.set(plugin.id, factory)
    return factory
  }

  /**
   * `{ services }` for a plugin's context, or nothing when it requires none —
   * the way `store` is there only for a plugin that declared one. One view per
   * plugin, reading the app's services when used.
   */
  private servicesFor(plugin: AnyPlugin): { services?: object } {
    if (Object.keys(plugin.requires).length === 0) return {}

    const cached = this.serviceViews.get(plugin.id)
    if (cached) return { services: cached }

    // What was bound for this plugin first, then the app's default.
    const view = serviceView(plugin.requires, {
      ...this.app.services,
      ...this.app.bind[plugin.id],
    })
    this.serviceViews.set(plugin.id, view)
    return { services: view }
  }

  /**
   * Persist what an action with `transaction: false` scheduled, at the call.
   *
   * On a transactional outbox, written there now, outside any transaction:
   * durable before the call returns, and dispatched as any committed job is.
   * Otherwise handed to the runner now, as a commit would have, except that a
   * failure reaches the caller rather than a log line.
   */
  private async releaseNow(entries: HeldEntry[], invocationId: string): Promise<void> {
    if (entries.length === 0) return
    const outbox = this.options.outbox
    if (outbox?.transactional) {
      await outbox.append(outboxRecordsOf(entries, invocationId))
      this.deliver()
      return
    }
    for (const entry of entries) {
      if (entry.kind === 'cancel') await entry.runner.cancel(entry.key)
      else await entry.runner.enqueue(entry.job, entry.options)
    }
  }

  /**
   * One store write of an action with `transaction: false`, in a transaction
   * of its own: the write, then the projection intent it produced, committed
   * together on a transactional outbox, then delivered and folded into what
   * the action reports.
   */
  private async commitWrite(
    open: (tx: TransactionHandle | undefined) => StoreRecord,
    write: (tracked: StoreRecord) => Promise<unknown>,
    versionOf: VersionLookup,
    call: { principal: Principal; trace: TraceMeta },
    reported: ChangeSet,
  ): Promise<unknown> {
    const changes = new ChangeSet()
    const result = await this.transactions.run(async (tx) => {
      const value = await write(trackStores(open(tx), changes, versionOf))
      await this.record(changes.changes(), call.trace.invocationId, call.principal, tx)
      return value
    })
    reported.absorb(changes.changes())
    this.deliver()
    return result
  }

  private envFor(
    plugin: AnyPlugin,
    changeSet: ChangeSet,
    call: {
      principal: Principal
      /** Inherited by nested invocations and scheduled work. */
      surface: Surface
      signal: AbortSignal
      trace: TraceMeta
      execution?: RuntimeEnv['execution']
      thread?:
        | {
            threadId: string
            messageId: string
            answering?: string
            lease?: TurnLease
          }
        | undefined
      /** Names the invocation in warnings — e.g. a write discarded outside a thread. */
      actionId?: string
      /**
       * What this work is called in `ctx.trace.callers` of whatever it invokes:
       * its action id, or `resource:<type>` for a resource's read, which has none.
       */
      caller: string
      /** Stable intent and claimed attempt, when this invocation is deduplicated. */
      requestKey?: string
      attemptId?: string
      /** Scopes this invocation's writes to one transaction. */
      tx?: TransactionHandle
      /** Jobs `ctx.schedule` holds until this invocation commits, or releases at the call (`atCall`). */
      scheduled?: HeldSchedules
      /** What `ctx.invoke` joins, so a nested call shares this transaction. */
      transaction?: JoinedTransaction
      /**
       * Set for `transaction: false`: each store write commits alone, and what
       * it and each `ctx.invoke` committed is folded into `changeSet`, which
       * then records nothing itself.
       */
      alone?: true
    },
  ): RuntimeEnv {
    // Bound once per invocation. Every record written from inside the action —
    // by the runtime or by the developer through `ctx.log` — carries these
    // without any call site repeating them, which is what makes two processes'
    // lines about one invocation correlate.
    const log = this.log.child({
      invocationId: call.trace.invocationId,
      traceId: call.trace.traceId,
      ...spreadIf('parentInvocationId', call.trace.parentInvocationId),
      ...spreadIf('requestKey', call.requestKey),
      ...spreadIf('attemptId', call.attemptId),
      ...spreadIf('actionId', call.actionId),
      pluginId: plugin.id,
      orgId: call.principal.orgId,
      ...spreadIf('userId', call.principal.userId),
      ...spreadIf('threadId', call.thread?.threadId),
    })

    const versionOf = (type: string, entity: unknown) => this.app.resources[type]?.versionOf(entity)
    const open = (tx: TransactionHandle | undefined): StoreRecord =>
      (this.storeFactoryFor(plugin)?.({
        principal: call.principal,
        execution: call.execution ?? {},
        tx,
      }) ?? {}) as StoreRecord
    const stores = call.alone
      ? () =>
          writesAlone(open(undefined), (write) =>
            this.commitWrite(open, write, versionOf, call, changeSet),
          )
      : () => trackStores(open(call.tx), changeSet, versionOf)

    // What a call made without a transaction committed is its caller's to
    // report too: a step's changes when it returns, and when it fails, what
    // its error says to read again, since its committed writes still stand.
    const reportStep = async <T extends { changes: Change[] }>(step: () => Promise<T>) => {
      if (!call.alone) return step()
      try {
        const result = await step()
        changeSet.absorb(result.changes)
        return result
      } catch (error) {
        if (error instanceof RuntimeError && error.invalidate) {
          changeSet.absorb([
            ...error.invalidate.resources.map((ref): Change => ({ kind: 'invalidated', ref })),
            ...error.invalidate.collections.map((collection): Change => ({
              kind: 'collection',
              collection,
            })),
          ])
        }
        throw error
      }
    }

    return {
      principal: call.principal,
      signal: call.signal,
      trace: call.trace,
      execution: call.execution ?? {},
      log,
      tx: call.tx,
      stores: { forCurrentPlugin: stores },
      thread: call.thread
        ? this.threadWriter(call.thread.threadId, call.thread.messageId, call.thread.lease)
        : nullThreadWriter((message) => log.warn('thread.write-discarded', message)),
      invoke: (async (
        actionOrId: string | Action | ActionRef<any, any>,
        input: unknown,
        options: InvokeFromActionOptions | undefined,
      ) => {
        const actionId = this.resolveActionId(actionOrId, 'invoke')

        // Each nested call adds its caller, so the length is how deep this call would be.
        const callers = [...(call.trace.callers ?? []), call.caller]
        const maxDepth = this.options.maxInvokeDepth ?? DEFAULT_MAX_INVOKE_DEPTH
        if (callers.length > maxDepth) {
          // The chain is for the operator: it can name server-only actions, and
          // depth depends on data, so this may first happen in production.
          log.error(
            'invoke.depth-exceeded',
            `Cannot invoke "${actionId}": it would be nested ${callers.length} deep, past the ` +
              `limit of ${maxDepth}, which usually means actions calling each other in a loop. ` +
              `If it is meant to be this deep, raise maxInvokeDepth on createPraxem.`,
            { actionId, callers: [...callers, actionId] },
          )
          throw new RuntimeError(
            'internal',
            `Calls nested past the limit of ${maxDepth}. The server log has the chain ` +
              '(invoke.depth-exceeded).',
            // The same input loops the same way, so a retry only spends the budget.
            { retryable: false },
          )
        }

        // Refused before anything is opened for it, a thread turn included:
        // it cannot leave the transaction it would join.
        if (call.transaction && this.app.actions[actionId]?.transaction === false) {
          throw new RuntimeError(
            'bad_request',
            `"${actionId}" runs without a transaction (transaction: false), so it cannot run ` +
              `inside the one "${call.caller}" holds: it would hold it open for as long as it ` +
              `runs. Schedule it instead, or set transaction: false on "${call.caller}" too.`,
            // The same call meets the same transaction every time.
            { retryable: false },
          )
        }

        // A request key names an outcome of its own, which a call that joins
        // its caller's transaction does not have: it commits with the caller.
        if (options?.requestKey !== undefined && call.transaction) {
          throw new RuntimeError(
            'bad_request',
            `Cannot invoke "${actionId}" with a requestKey from "${call.caller}": it runs in ` +
              `"${call.caller}"'s transaction and commits with it, so there is no outcome of its ` +
              'own to keep. Set transaction: false on the caller, or drop the key.',
            { retryable: false },
          )
        }

        const nested = {
          principal: call.principal,
          surface: call.surface,
          signal: call.signal,
          trace: {
            traceId: call.trace.traceId,
            parentInvocationId: call.trace.invocationId,
            callers,
          },
          ...spreadIf('requestKey', options?.requestKey),
        }

        // A named thread means the callee owns its own transcript, so it gets
        // its own turn rather than appending to the caller's.
        const threadId = options?.threadId
        if (threadId) {
          const result = await reportStep(() =>
            this.asTurnOf(
              threadId,
              call.principal,
              (thread, signal) =>
                call.transaction
                  ? this.invokeNested(
                      actionId,
                      input,
                      { ...nested, signal, thread },
                      call.transaction,
                    )
                  : this.invoke(actionId, input, { ...nested, signal, thread }),
              { signal: call.signal, ...spreadIf('turn', call.thread) },
            ),
          )
          return result.output
        }

        const inherited = { ...nested, ...spreadIf('thread', call.thread) }
        const result = await reportStep(() =>
          call.transaction
            ? this.invokeNested(actionId, input, inherited, call.transaction)
            : this.invoke(actionId, input, inherited),
        )
        return result.output
      }) as Invoke,
      schedule: ((
        actionOrId: string | Action | ActionRef<any, any>,
        input: unknown,
        options: EnqueueOptions = {},
      ) => {
        const actionId = this.resolveActionId(actionOrId, 'schedule')
        const meta = {
          principal: call.principal,
          surface: call.surface,
          trace: call.trace,
          // Deliberately NOT inherited: the thread this action is narrating
          // into will be finished long before the job runs, and appending to a
          // closed conversation reads as work arriving from nowhere. A job that
          // should narrate opens its own thread.
        }
        const held = call.scheduled
        if (!held) return this.schedule(actionId, input, options, meta)

        // Inside an invocation the job is held until the invocation commits,
        // and dropped if it rolls back: a job queued for state that never
        // existed is work nobody asked for. Its id has to exist now, so it is
        // the caller's key or one derived from the request's intent, the same
        // on every retry of it, so a retried request queues the same job. Under
        // `transaction: false` it is released at the call instead, and the
        // derived id is the attempt's: see `HeldSchedules.atCall`.
        const replaced = replacedKey(actionId, options)
        const canceller =
          replaced === undefined
            ? undefined
            : this.cancellingRunner(replaced, options.runner, `schedule "${actionId}"`)
        const count = ++held.count
        const key = options.key ?? `${held.scope}:schedule:${count}`
        const prepared = this.prepareSchedule(actionId, input, options, meta).then(
          ({ runner, runnerName, job }): HeldEntry[] => {
            const queued = { ...queuedOptions(options), key }
            if (!canceller)
              return [{ kind: 'job', id: key, runner, runnerName, job, options: queued }]
            const id = `${held.scope}:replace:${count}`
            return [
              { kind: 'cancel', id, ...canceller, key },
              { kind: 'job', id, runner, runnerName, job: { ...job, arming: id }, options: queued },
            ]
          },
        )
        return takePlace(held, prepared).then(() => key)
      }) as Schedule,

      unschedule: async (key: string, options: UnscheduleOptions = {}) => {
        const held = call.scheduled
        if (!held) return this.unschedule(key, options)
        // Held with the schedules, in order, and refused here rather than at
        // delivery when the runner cannot take work back.
        const { runner, runnerName } = this.cancellingRunner(
          key,
          options.runner,
          `unschedule "${key}"`,
        )
        const id = `${held.scope}:unschedule:${++held.count}`
        await takePlace(held, Promise.resolve([{ kind: 'cancel', id, runner, runnerName, key }]))
      },

      event: {
        emit: async (event: EventBuilder, payload?: unknown) => {
          const meta = { principal: call.principal, surface: call.surface, trace: call.trace }
          const held = call.scheduled
          if (!held) return this.emitNow(event, payload, meta, undefined)

          const reactions = this.reactionsTo(event)
          const parsed = this.parsePayload(event, payload)
          // One count per emit, and the action in each key: a retried request
          // records the same jobs even when a deploy between its attempts added
          // a subscriber, and every place is taken now, at the call. Under
          // `transaction: false` the scope is the attempt, so each one emits anew.
          const emitted = `${held.scope}:event:${++held.count}`
          const places = reactions.map(({ actionId, options }) => {
            const queued = { ...options, key: `${emitted}:${actionId}` }
            const prepared = parsed
              .then((value) => this.prepareSchedule(actionId, value, queued, meta))
              .then(({ runner, runnerName, job }): HeldEntry[] => [
                { kind: 'job', id: queued.key, runner, runnerName, job, options: queued },
              ])
            return takePlace(held, prepared)
          })
          // The payload too, so a bad one is refused with nothing subscribed.
          await Promise.all([parsed, ...places])
        },
      },

      // Bound to this invocation: a tool call the model makes runs as the same
      // principal and lands in the same message, so it is indistinguishable
      // from a button press except in who decided to press it.
      tools: (options = {}) =>
        this.tools({
          principal: call.principal,
          ...spreadIf('thread', call.thread),
          ...options,
        }),

      transcript: async (options = {}) => {
        if (!call.thread) return []
        return this.transcript(call.thread.threadId, {
          // The message being built is the one being answered; feeding it back
          // as history would show the model its own empty turn.
          exclude: call.thread.messageId,
          // And the question itself is the input, not the history — everything
          // from it onwards belongs to a turn that has not run yet.
          ...spreadIf('before', call.thread.answering),
          ...options,
        })
      },
    }
  }

  /**
   * The id behind an Action object, or the string as given.
   *
   * Shared by `invoke` and `schedule` because both face the same two callers:
   * plugin code holding the declared Action, and a transport holding a name
   * that arrived from outside. An Action that is not this app's is refused
   * rather than resolved by id — two apps can hold actions that share an id,
   * and running the wrong one would be silent.
   */
  private resolveActionId(actionOrId: string | Action | ActionRef<any, any>, verb: string): string {
    if (typeof actionOrId === 'string') return actionOrId
    if (actionOrId.kind === 'action-ref') {
      // Not implemented at all is `not_found`, from authorize. Implemented from
      // a different contract with the same id means two declarations of one
      // action, which is exactly the drift a contract exists to rule out.
      const implemented = this.app.actions[actionOrId.id]
      if (implemented && implemented.ref !== actionOrId) {
        throw new RuntimeError(
          'bad_request',
          `"${actionOrId.id}" is implemented from a different contract than the one passed to ` +
            `${verb}. Import the contract the action implements rather than declaring it again.`,
        )
      }
      return actionOrId.id
    }

    if (!actionOrId.id) {
      throw new RuntimeError(
        'bad_request',
        `Cannot ${verb} an Action before it has been registered in a Praxem plugin.`,
      )
    }
    if (this.app.actions[actionOrId.id] !== actionOrId) {
      throw new RuntimeError(
        'bad_request',
        `Action "${actionOrId.id}" is not the Action instance registered in this Praxem app.`,
      )
    }
    return actionOrId.id
  }

  /**
   * Typed writer over the thread event log — the only way an action reaches a
   * client. Two properties matter here:
   *
   *  - every payload is validated against its registered part schema before it
   *    is persisted or published (brief §24),
   *  - text deltas accumulate server-side, so each event carries a full snapshot
   *    of the part and replay after reconnect stays trivial (brief §9).
   */
  threadWriter(threadId: string, messageId: string, lease?: TurnLease): ThreadWriter<PartRecord> {
    const emit = async (
      id: string,
      name: string,
      data: unknown,
      transient?: boolean,
    ): Promise<string> => {
      const part = this.app.parts[name]
      const payload = part ? await validatePart(name, part.schema, data) : data
      await this.emitThreadEvent(
        threadId,
        { type: 'message.part', messageId, part: { id, name, data: payload } },
        { transient: transient ?? part?.transient ?? false, ...(lease ? { lease } : {}) },
      )
      return id
    }

    const writer: ThreadWriter<PartRecord> = {
      active: true,
      write: (part) => {
        const id = part.id ?? this.newId('part')
        if (isTextWrite(part)) return writer.text(part.delta, { id })
        return emit(id, part.type, part.data, part.transient)
      },
      text: async (delta, options) => {
        const id = options?.id ?? this.newId('part')

        // An append, not a snapshot. The log is cursor-ordered and the client
        // reducer refuses anything at or before its cursor, so ordering is
        // already guaranteed — re-sending the whole accumulation per token
        // would pay quadratic bandwidth for a guarantee that already exists.
        await this.emitThreadEvent(
          threadId,
          { type: 'message.part.delta', messageId, partId: id, delta },
          lease ? { lease } : {},
        )
        return id
      },
      async pipe(source) {
        for await (const part of source) await writer.write(part)
      },
      partId: () => this.newId('part'),
    }

    return writer
  }
}

interface ClaimLease {
  readonly signal: AbortSignal
  readonly owned: boolean
  stop(): Promise<void>
}

/**
 * Renew a claimed invocation while it is making progress.
 *
 * The store performs the compare-and-expire atomically. A process death stops
 * renewal and lets the TTL provide liveness; a refused renewal aborts the
 * cooperative Action and, independently, makes completion fail closed.
 */
function maintainClaimLease(options: {
  store: IdempotencyStore
  key: string
  token: string
  leaseMs: number
  requestKey: string
  log: Logger
}): ClaimLease {
  const controller = new AbortController()
  const intervalMs = Math.max(1, Math.floor(options.leaseMs / 3))
  let timer: ReturnType<typeof setTimeout> | undefined
  let renewal: Promise<void> | undefined
  let stopped = false
  let owned = true

  const lose = (reason: unknown): void => {
    if (!owned) return
    owned = false
    controller.abort(reason)
  }

  const schedule = (): void => {
    if (stopped || !owned) return
    timer = setTimeout(() => {
      renewal = (async () => {
        try {
          if (!(await options.store.renew(options.key, options.token, options.leaseMs))) {
            options.log.warn(
              'attempt.superseded',
              'The invocation lease was lost; this attempt may not publish an outcome.',
            )
            lose(new AttemptSupersededError(options.requestKey))
            return
          }
          schedule()
        } catch (error) {
          options.log.error(
            'attempt.renewal-failed',
            'The invocation lease could not be renewed; this attempt will fail closed.',
            { error },
          )
          lose(error)
        }
      })().finally(() => {
        renewal = undefined
      })
    }, intervalMs)
    unrefIfPossible(timer)
  }

  schedule()

  return {
    signal: controller.signal,
    get owned() {
      return owned
    },
    async stop() {
      if (stopped) {
        await renewal
        return
      }
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      await renewal
    },
  }
}

/** Text deltas are the one write the runtime itself owns, so it narrows here. */
function isTextWrite(
  part: ThreadWrite<PartRecord>,
): part is { type: 'text'; delta: string; id?: string } {
  return part.type === 'text' && 'delta' in part
}

async function validatePart(
  name: string,
  schema: StandardSchemaV1,
  data: unknown,
): Promise<unknown> {
  try {
    return await validate(schema, data)
  } catch (error) {
    const detail = error instanceof ValidationError ? error.message : String(error)
    throw new RuntimeError('validation_failed', `Invalid payload for part "${name}": ${detail}`)
  }
}

export function createRuntime<A extends App<any>>(options: RuntimeOptions<A>): Runtime<A> {
  return new Runtime(options)
}

/**
 * What an action's input is held to wherever it enters, whether called or
 * scheduled: the value model, so a value that could not be sent fails in
 * process as it will over the wire, then the action's own schema. Returns what
 * the schema parsed.
 */
async function acceptInput(
  actionId: string,
  action: { readonly input?: StandardSchemaV1 | undefined },
  input: unknown,
): Promise<unknown> {
  supportedOrThrow(`Input to "${actionId}"`, () => assertValue(input))
  return action.input ? validateOrThrow(action.input, input) : undefined
}

async function validateOrThrow<S extends Parameters<typeof validate>[0]>(
  schema: S,
  value: unknown,
): Promise<unknown> {
  try {
    return await validate(schema, value)
  } catch (error) {
    if (error instanceof ValidationError) throw new RuntimeError('validation_failed', error.message)
    throw error
  }
}

/**
 * The public form of whatever an invocation threw.
 *
 * Only a `RuntimeError` carries a message the application chose to show, and an
 * input `ValidationError` describes the caller's own input. Anything else is an
 * exception from somewhere underneath — a driver, a library, a bug — and its
 * text is not the client's business: a Prisma or Redis message can carry a
 * table name, a host or a credential. It becomes `action_failed` with a generic
 * message, and the original travels as `cause` for the server's log.
 *
 * A plugin that wants a client to read its message throws one of `errors.*`.
 */
function asRuntimeError(error: unknown, actionId: string): RuntimeError {
  if (error instanceof RuntimeError) return error
  if (error instanceof ValidationError) return new RuntimeError('validation_failed', error.message)
  if (error instanceof Error && error.name === 'AbortError') {
    return new RuntimeError('aborted', `"${actionId}" was aborted.`, { cause: error })
  }
  return new RuntimeError('action_failed', `"${actionId}" failed.`, { cause: error })
}

/** Whether a failure is one the runtime had to hide, so the server must log it. */
function isConcealed(failure: RuntimeError): boolean {
  return failure.cause !== undefined && !(failure.cause instanceof RuntimeError)
}

/**
 * The one shape any error takes on its way to a client, over any transport.
 *
 * A `RuntimeError` keeps its code, message and retry advice. Anything else was
 * never classified and is reported as `internal` with nothing of its own text.
 */
export function toWireError(error: unknown): WireError {
  if (error instanceof RuntimeError) {
    return {
      code: error.code,
      message: error.message,
      ...spreadIf('retryable', error.retryable),
      ...spreadIf('retryAfterMs', error.retryAfterMs),
    }
  }
  return { code: 'internal', message: 'Internal error' }
}

/** Whether a caller, remote or not, may reach this action at all. See `ActionDefinition.exposure`. */
function reachable(action: Action, remote: boolean | undefined): boolean {
  return !(remote && action.exposure === 'server')
}

function invocationOf(action: Action, plugin: AnyPlugin, surface: Surface): InvocationMeta {
  return {
    kind: 'action',
    id: action.id,
    pluginId: plugin.id,
    effect: effectOf(action),
    describe: action.describe,
    surface,
  }
}

function discoveryOf(
  type: string,
  operation: 'list' | 'resolve',
  plugin: AnyPlugin,
  describe: string | undefined,
  surface: Surface,
): InvocationMeta {
  return {
    kind: 'discovery',
    id: `${type}.${operation}`,
    pluginId: plugin.id,
    effect: 'read',
    describe,
    surface,
  }
}

/**
 * The items this caller may read, in order. A resource without `canRead`
 * passes everything its resolver chose to return.
 */
async function readable(
  canRead:
    ((entity: unknown, ctx: ActionContext<object>) => boolean | Promise<boolean>) | undefined,
  items: readonly unknown[],
  ctx: ActionContext<object>,
): Promise<unknown[]> {
  if (!canRead) return [...items]
  const allowed = await Promise.all(items.map((item) => canRead(item, ctx)))
  return items.filter((_, index) => allowed[index])
}

/** A list entry as it crosses the wire. */
export function toEntryWire(entry: CollectionEntry): CollectionEntryWire {
  return { resource: entry.ref, data: entry.data, ...spreadIf('version', entry.version) }
}

/** A guard saying no, as opposed to a guard failing to answer. */
function isRefusal(error: unknown): boolean {
  return (
    error instanceof RuntimeError && (error.code === 'forbidden' || error.code === 'unauthorized')
  )
}

/** Mutation is the safe default; a read must say so. */
function effectOf(action: Action<any, any, any, any>): ActionEffect {
  return action.effect ?? 'mutate'
}

let counter = 0
function defaultNewId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${(++counter).toString(36)}`
}

/** W3C Trace Context uses 16-byte trace ids rendered as 32 lowercase hex digits. */
function defaultTraceId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export type { Action }

/**
 * A stable fingerprint of an action's input.
 *
 * Keys are sorted so an object written in a different order is recognised as
 * the same request — otherwise a retry serialised by a different client would
 * look like a different intent and execute again. Plain JSON fingerprints as
 * it always has, so claims stored before the value codec still match.
 */
function fingerprintOf(actionId: string, input: unknown): string {
  return supportedOrThrow(`Input to "${actionId}"`, () => canonicalize(input))
}

/**
 * Run a check of the value model, reporting a value outside it as a failed
 * validation of whatever carried it: the caller sent it, or the action
 * returned it, and either way it could not have crossed the wire.
 */
function supportedOrThrow<T>(what: string, check: () => T): T {
  try {
    return check()
  } catch (error) {
    if (error instanceof SerializationError) {
      throw new RuntimeError('validation_failed', `${what}: ${error.message}`)
    }
    throw error
  }
}

interface RequestIdentity {
  requestKey: string
  /** Existing storage identity, retained so deploys can replay prior outcomes. */
  claimKey: string
  /** Provider-safe identity: stable, bounded, and free of principal details. */
  idempotencyKey: string
}

async function requestIdentityOf(
  principal: Principal,
  actionId: string,
  requestKey: string,
): Promise<RequestIdentity> {
  // One encoding for both keys, and an unambiguous one. Joining the parts with
  // a separator let identities run together: org `a:b` with user `c` claimed
  // the same key as org `a` with user `b:c`, and the second principal was
  // handed the first one's retained outcome. A missing user is `null`, not a
  // placeholder some user could also be named.
  const identity = JSON.stringify([principal.orgId, principal.userId ?? null, actionId, requestKey])
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(identity),
  )
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')

  // Versioned, so a later change of encoding can never meet a key retained
  // under this one. Outcomes retained under the old, ambiguous keys are not
  // consulted; they expire with the store's TTL.
  return { requestKey, claimKey: `v2:${hash}`, idempotencyKey: `praxem_${hash}` }
}

function isMatchList(
  value: SessionMatch | readonly SessionMatch[],
): value is readonly SessionMatch[] {
  return Array.isArray(value)
}
