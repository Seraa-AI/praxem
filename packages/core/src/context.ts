import type { EventFacility } from './events'
import type { Logger } from './logger'
import type { Schedule, Unschedule } from './jobs'
import type {
  Action,
  ActionInputOf,
  ActionOutputOf,
  ActionRef,
  NoInput,
  RefInputOf,
  RefOutputOf,
} from './action'
import type { PartRecord } from './part'
import type { StoreRegistry } from './store'
import type { ThreadWriter, TranscriptMessage } from './thread'
import type { ToolDescriptor, ToolsOptions } from './tools'
import type { TransactionHandle } from './transaction'

/**
 * Who the work is being done for.
 *
 * Minimal here and widened by the application, the way `JobOptions` is:
 *
 * ```ts
 * declare module '@praxem/core' {
 *   interface Principal {
 *     kind: 'member' | 'party' | 'support'
 *     capabilities: readonly string[]
 *   }
 * }
 * ```
 *
 * Declaration merging rather than a type parameter, because the principal
 * crosses every layer — resolvers, guards, middleware, stores, jobs — and a
 * plugin is written without knowing which app installs it. Widened once, every
 * guard reads the app's own fields, checked, and the resolver must produce them.
 */
export interface Principal {
  orgId: string
  userId?: string
}

/**
 * How a request becomes an identity. One resolver for every way in — HTTP,
 * socket, job — so an authorization rule cannot be reading a principal that
 * only one entry point produces.
 */
export type PrincipalResolver = (request: Request) => Principal | Promise<Principal>

/** Tracing metadata for nested invocations and AI work (brief §24). */
export interface TraceMeta {
  /** Stable across immediate calls and deferred delivery in another process. */
  traceId: string
  invocationId: string
  parentInvocationId?: string
  /**
   * What led here through `ctx.invoke`, outermost first: action ids, and
   * `resource:<type>` where a resource's read made the call. Absent when nothing
   * invoked this action; work run by `ctx.schedule` starts a new chain. Its
   * length is bounded by `RuntimeOptions.maxInvokeDepth`.
   */
  callers?: readonly string[]
  threadId?: string
  messageId?: string
  callId?: string
}

/**
 * The retry identity of the work currently executing.
 *
 * `idempotencyKey` names the intent and is stable across retries. It is the
 * value an application may pass to an external system's idempotency API.
 * `attemptId` names one Praxem-owned claim and changes when another process takes
 * over; it is useful for diagnostics, never as an external idempotency key.
 * `attempt` says which attempt at a job this is, from 1.
 */
export interface ExecutionMeta {
  idempotencyKey?: string
  attemptId?: string
  /**
   * Which attempt at a job this is, from 1, for a runner that counts them
   * (BullMQ does; the inline runner has no retries, so always 1). A deferral,
   * or a redelivery after a stall, keeps the number. Absent for work that is
   * not a job: a call, a click, a nested `ctx.invoke`.
   *
   * For code that does something different on a retry; compare it with the
   * attempts you configured to treat the last one differently. To act once a
   * job has failed for good, prefer a runner's own failure hook, such as
   * BullMQ's `dead`, which also covers a refusal no retry would fix.
   */
  attempt?: number
}

export interface InvokeFromActionOptions {
  /**
   * Narrate this call into a different thread, as a turn of its own.
   *
   * By default a nested invocation inherits the caller's thread, which is right
   * for a step of the same turn — `todos.start` belongs in the message that
   * started it. It is wrong when the callee owns a thread of its own: a plan
   * runner invoking each of its steps would put every step's detail in the
   * parent's transcript and leave each step's own thread empty, so opening a
   * step shows nothing despite it having run.
   */
  threadId?: string
  /**
   * The intent this call names, for a call that commits on its own: from an
   * action with `transaction: false`. Once a call under a key has committed, a
   * second returns its outcome rather than running, so a retried parent does
   * not repeat a step it already committed; one arriving while the first still
   * runs is refused as in flight, retryable. Reusing a key with different input
   * is refused. As with `runtime.invoke`, it needs the runtime's idempotency
   * store (`createPraxem` has one by default; without one the key is ignored),
   * and a read is never deduplicated. With a `threadId`, a retried call that
   * returns its stored outcome still opens an empty turn in that thread.
   *
   * Derive it from the work, not from where the call sits:
   * `${runId}:profile:${document.id}`, never a counter. A retried model call
   * can take a different path, and a key by position would then name another
   * step's work. Scoped to the action and the principal, like `requestKey` on
   * `runtime.invoke`.
   *
   * Refused inside a transaction: a call that joins its caller's transaction
   * commits with it, so there is no outcome of its own to keep.
   */
  requestKey?: string
}

/**
 * Invoke another declared Action inside the current causal work context.
 *
 * Action objects are the domain-facing API: input and output flow from the
 * declaration, so nested work needs neither string identifiers nor casts.
 * String ids remain as a compatibility and protocol boundary while plugins
 * migrate; transports necessarily resolve untrusted names at runtime.
 */
export interface Invoke {
  <A extends Action<any, any, any, any>>(
    action: A,
    input: ActionInputOf<A>,
    options?: InvokeFromActionOptions,
  ): Promise<ActionOutputOf<A>>

  /** By contract, typed by its schemas: for actions in plugins this one can't import. */
  <R extends ActionRef<any, any>>(
    ref: R,
    // Optional only when the contract takes no input.
    ...args: RefInputOf<R> extends NoInput
      ? [input?: RefInputOf<R>, options?: InvokeFromActionOptions]
      : [input: RefInputOf<R>, options?: InvokeFromActionOptions]
  ): Promise<RefOutputOf<R>>

  (actionId: string, input?: unknown, options?: InvokeFromActionOptions): Promise<unknown>
}

/**
 * Everything the runtime itself can offer a context provider.
 *
 * Note what is NOT here: inference. Praxem owns the application around the model
 * call, not the model call. An app injects whatever inference facility it likes
 * — Vercel AI SDK, TanStack AI, Mastra, an internal service, a fake — through
 * `createContextProvider`, and the runtime never learns which.
 */
export interface RuntimeEnv {
  principal: Principal
  signal: AbortSignal
  trace: TraceMeta
  execution: ExecutionMeta
  invoke: Invoke
  /** Run an action later. Beside `invoke`, because that is what it is. */
  schedule: Schedule
  /** Take back what `schedule` queued, before it runs. */
  unschedule: Unschedule
  /** See `BaseContext.event`. */
  event: EventFacility
  /**
   * This app's actions, described for a model and bound to this invocation.
   *
   * Here rather than on the runtime object because an agent capability is
   * composed into an action's context, and reaching back for the runtime it is
   * already running inside is a cycle — one the reference app closed by
   * importing its own composition root from inside its agent.
   */
  tools: (options?: Omit<ToolsOptions, 'principal' | 'thread'>) => Promise<ToolDescriptor[]>
  /**
   * What was said in this thread before now, from the durable log. Empty
   * outside a thread, which is the honest answer rather than an error.
   */
  transcript: (options?: { limit?: number }) => Promise<TranscriptMessage[]>
  stores: StoreRegistry
  thread: ThreadWriter<PartRecord>
  log: Logger
  /** See `BaseContext.tx`. */
  tx: TransactionHandle
}

/** Always present, whatever the action composed. */
export interface BaseContext {
  principal: Principal
  signal: AbortSignal
  trace: TraceMeta
  execution: ExecutionMeta
  invoke: Invoke
  schedule: Schedule
  unschedule: Unschedule
  /** Say something happened, for whatever subscribed. See `EventFacility`. */
  event: EventFacility
  tools: RuntimeEnv['tools']
  transcript: RuntimeEnv['transcript']
  /**
   * Say something about this invocation.
   *
   * Already bound to it — the invocation id, the action, the plugin, the
   * principal and the process role travel on every record without any call site
   * repeating them. So a line written four frames deep inside an action can be
   * tied to the request that caused it and to whichever process ran it, which
   * is the difference between a log and a pile of sentences.
   *
   *     ctx.log.info('todo.executed', 'finished the run', { todoId: todo.id })
   *
   * Which levels survive is the deployment's choice, made once where the sink
   * is configured — `debug` locally, `info` in production — rather than by an
   * `if` at every call site.
   */
  log: Logger
  /**
   * The transaction this invocation runs in: the handle the app's
   * `TransactionRunner` produced, the same one its store factories receive.
   * Opaque to Praxem, so narrow it the way those factories do. A nested
   * `ctx.invoke` shares it. `undefined` with no runner, and in an action with
   * `transaction: false`, whose calls and writes each open their own.
   *
   * For work a resource store doesn't fit: a batched insert, a join across
   * tables, a ledger row. Writes made through it aren't tracked, so nothing is
   * published for them; a resource clients watch still changes through its
   * store.
   */
  tx: TransactionHandle
}

export interface ContextProvider<T extends object> {
  (env: RuntimeEnv): T | Promise<T>
  /**
   * Type-only anchor. Inferring `T` out of the `T | Promise<T>` return position
   * is ambiguous for intersections, which silently collapsed composed contexts
   * to `{}`; a plain property position infers reliably. Never set at runtime.
   */
  readonly facilities?: T
}

export type ProvidedBy<P> = P extends ContextProvider<infer T> ? T : never

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (
  arg: infer I,
) => void
  ? I
  : never

/** The context an action receives: base facilities plus whatever it composed. */
export type ActionContext<Facilities> = BaseContext & Facilities

/** Everything the composed providers contribute, as one object type. */
export type ComposedFacilities<Providers extends readonly ContextProvider<object>[]> =
  UnionToIntersection<ProvidedBy<Providers[number]>> extends infer Composed
    ? Composed extends object
      ? Composed
      : Record<never, never>
    : never

/**
 * Compose facilities into one provider (brief §4). There is no second dependency
 * language — the composed TYPE is the declaration, so using a facility the action
 * was not given is a compile error.
 *
 * Inference runs over the whole tuple rather than through per-arity overloads,
 * so there is no ceiling on how many providers compose.
 *
 * What makes this work where the earlier attempt did not is not the shape of
 * this signature — it is that facilities are bound by a factory rather than
 * inferred from a `context` property sitting next to a context-sensitive
 * `execute`. That ordering, not the arity, was the original bug.
 *
 * `context.test-d.ts` is the guard, and it is mutation-checked: degrading the
 * intersection to a union, or collapsing the return to `ContextProvider<object>`,
 * both turn it red. (Dropping `const` currently does not — rest parameters
 * already infer tuples here. It is kept for spread call sites.)
 */
export function composeActionContext<const Providers extends readonly ContextProvider<object>[]>(
  ...providers: Providers
): ContextProvider<ComposedFacilities<Providers>> {
  return async (env) => {
    const parts = await Promise.all(providers.map((provider) => provider(env)))
    const facilities: object = Object.assign({}, ...parts)
    return facilities as ComposedFacilities<Providers>
  }
}

/**
 * The extension point for everything the runtime does not own — inference above
 * all:
 *
 * ```ts
 * const ai = createContextProvider(() => ({
 *   generate: (prompt: string) => generateText({ model, prompt }),
 * }))
 *
 * defineAction({ context: composeActionContext(store, ai), execute: (input, ctx) => ctx.generate(...) })
 * ```
 *
 * The factory receives the runtime env, so a provider can build on principal,
 * signal or trace without the runtime knowing what it produced.
 */
export function createContextProvider<T extends object>(
  factory: (env: RuntimeEnv) => T | Promise<T>,
): ContextProvider<T> {
  return factory
}

/**
 * Gives a typed writer for this plugin's parts. Outside a thread the writer is a
 * no-op sink, so the same action stays usable from a job or a direct call (brief §3).
 */
export function threadContext<Parts extends PartRecord>(
  parts: Parts,
): ContextProvider<{ thread: ThreadWriter<Parts> }> {
  return (env) => {
    void parts
    return { thread: env.thread as unknown as ThreadWriter<Parts> }
  }
}

export function baseContext(env: RuntimeEnv): BaseContext {
  return {
    principal: env.principal,
    signal: env.signal,
    trace: env.trace,
    execution: env.execution,
    invoke: env.invoke,
    schedule: env.schedule,
    unschedule: env.unschedule,
    event: env.event,
    tools: env.tools,
    transcript: env.transcript,
    log: env.log,
    tx: env.tx,
  }
}
