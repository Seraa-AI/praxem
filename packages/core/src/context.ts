import type { PartRecord } from './part'
import type { StoreRegistry } from './store'
import type { ThreadWriter } from './thread'

/** Who the work is being done for. Deliberately minimal for the spike (brief §22). */
export interface Principal {
  orgId: string
  userId?: string
}

/** Tracing metadata for nested invocations and AI work (brief §24). */
export interface TraceMeta {
  invocationId: string
  parentInvocationId?: string
  threadId?: string
  messageId?: string
  callId?: string
}

/** Invoke another action from inside an action — result in, result out (brief §3). */
export type Invoke = (actionId: string, input?: unknown) => Promise<unknown>

/**
 * Everything the runtime itself can offer a context provider.
 *
 * Note what is NOT here: inference. Noda owns the application around the model
 * call, not the model call. An app injects whatever inference facility it likes
 * — Vercel AI SDK, TanStack AI, Mastra, an internal service, a fake — through
 * `createContextProvider`, and the runtime never learns which.
 */
export interface RuntimeEnv {
  principal: Principal
  signal: AbortSignal
  trace: TraceMeta
  invoke: Invoke
  stores: StoreRegistry
  thread: ThreadWriter<PartRecord>
}

/** Always present, whatever the action composed. */
export interface BaseContext {
  principal: Principal
  signal: AbortSignal
  trace: TraceMeta
  invoke: Invoke
}

export type ContextProvider<T> = (env: RuntimeEnv) => T | Promise<T>

export type ProvidedBy<P> = P extends ContextProvider<infer T> ? T : never

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (
  arg: infer I,
) => void
  ? I
  : never

/** The context an action receives: base facilities plus whatever it composed. */
export type ActionContext<Facilities> = BaseContext & Facilities

/**
 * Compose facilities into one provider (brief §4). There is no second dependency
 * language — the composed TYPE is the declaration, so using a facility the action
 * was not given is a compile error.
 */
export function composeActionContext<Providers extends ContextProvider<object>[]>(
  ...providers: Providers
): ContextProvider<UnionToIntersection<ProvidedBy<Providers[number]>>> {
  return async (env) => {
    const parts = await Promise.all(providers.map((provider) => provider(env)))
    return Object.assign({}, ...parts) as UnionToIntersection<ProvidedBy<Providers[number]>>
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

/** Gives the plugin its own stores, typed. */
export function storeContext<Stores>(): ContextProvider<{ store: Stores }> {
  return (env) => ({ store: env.stores.forCurrentPlugin() as Stores })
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
    invoke: env.invoke,
  }
}
