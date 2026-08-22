import type { InferencePort } from './ai'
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
 * Everything the runtime can hand to a context provider. Providers pick from it;
 * actions only ever see what their own providers composed.
 */
export interface RuntimeEnv {
  principal: Principal
  signal: AbortSignal
  trace: TraceMeta
  invoke: Invoke
  stores: StoreRegistry
  ai: InferencePort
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

/** Gives the plugin its own stores, typed. */
export function storeContext<Stores>(): ContextProvider<{ store: Stores }> {
  return (env) => ({ store: env.stores.forCurrentPlugin() as Stores })
}

/** Gives the narrow inference port. Never a provider SDK (brief §5). */
export function aiContext(): ContextProvider<{ ai: InferencePort }> {
  return (env) => ({ ai: env.ai })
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
    return { thread: env.thread as ThreadWriter<Parts> }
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
