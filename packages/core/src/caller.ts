import type { ActionInputOf, ActionOutputOf } from './action'
import type { Principal, TraceMeta } from './context'
import type { Surface } from './guard'
import { spreadIf } from './optional'
import type { Runtime } from './runtime'

/** The app's actions by id, read from its phantom types as the client does. */
type ActionsOf<A> = A extends { readonly _types: { readonly actions: infer Actions } }
  ? Actions
  : never
type ActionIdOf<A> = keyof ActionsOf<A> & string

export interface CallerOptions {
  /**
   * Who is pressing the button. `'agent'` for a model acting through a tool:
   * guards that keep an action from agents then refuse it here too.
   * Defaults to `'ui'`.
   */
  surface?: Surface
  /** Joins these calls to a trace the host already started. */
  trace?: Partial<TraceMeta>
}

export interface CallOptions {
  /** Names the intent, so a retried call runs once. See `InvokeOptions`. */
  requestKey?: string
  signal?: AbortSignal
}

/**
 * Typed calls into the runtime, as one principal, from server code.
 *
 * The same actions a client calls, with the same types, the same guards and
 * the same transaction per call. What it replaces is a service injected into
 * another service: code that reached past a domain's rules because it lived
 * in the same process.
 */
export interface Caller<A> {
  readonly principal: Principal
  invoke<Id extends ActionIdOf<A>>(
    actionId: Id,
    input: ActionInputOf<ActionsOf<A>[Id]>,
    options?: CallOptions,
  ): Promise<ActionOutputOf<ActionsOf<A>[Id]>>
  /** Would `invoke` be allowed? Guards only: nothing runs. */
  can(actionId: ActionIdOf<A>): Promise<boolean>
}

/**
 * ```ts
 * import type { App } from './app'
 *
 * const notes = createCaller<App>(noda.runtime, principal)
 * const note = await notes.invoke('notes.create', { title: 'Brief' })
 * ```
 *
 * Inside an action, use `ctx.invoke` instead: it joins the caller's
 * transaction and inherits its principal and surface. This is for code that
 * is not an action, such as a socket gateway, a queue processor or an agent's
 * tools, and starts a new invocation each time.
 */
export function createCaller<A>(
  runtime: Runtime,
  principal: Principal,
  options: CallerOptions = {},
): Caller<A> {
  const surface = options.surface ?? 'ui'
  return {
    principal,
    async invoke<Id extends ActionIdOf<A>>(
      actionId: Id,
      input: ActionInputOf<ActionsOf<A>[Id]>,
      call: CallOptions = {},
    ): Promise<ActionOutputOf<ActionsOf<A>[Id]>> {
      const { output } = await runtime.invoke<ActionOutputOf<ActionsOf<A>[Id]>>(actionId, input, {
        principal,
        surface,
        ...spreadIf('requestKey', call.requestKey),
        ...spreadIf('signal', call.signal),
        ...spreadIf('trace', options.trace),
      })
      return output
    },
    can: (actionId) => runtime.can(principal, actionId, { surface }),
  }
}
