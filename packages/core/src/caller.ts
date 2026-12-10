import type { ActionInputOf, ActionOutputOf } from './action'
import type { Principal, TraceMeta } from './context'
import type { Surface } from './guard'
import { spreadIf } from './optional'
import type { App } from './plugin'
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

/** One typed call, reached either way. */
export type ServerActionCaller<Action> = (
  input: ActionInputOf<Action>,
  options?: CallOptions,
) => Promise<ActionOutputOf<Action>>

type PluginIdOf<Id> = Id extends `${infer Plugin}.${string}` ? Plugin : never
type ActionKeyOf<Id, Plugin extends string> = Id extends `${Plugin}.${infer Key}` ? Key : never

/**
 * `caller.actions.notes.create(input)`, and `caller.actions['notes.create']`
 * for an id held in a variable: the same tree a client has.
 */
export type ServerActionCallers<A> = {
  [Id in ActionIdOf<A>]: ServerActionCaller<ActionsOf<A>[Id]>
} & {
  [Plugin in PluginIdOf<ActionIdOf<A>>]: {
    [Key in ActionKeyOf<ActionIdOf<A>, Plugin>]: ServerActionCaller<
      ActionsOf<A>[`${Plugin}.${Key}` & ActionIdOf<A>]
    >
  }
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
  /** Every action, as `actions.notes.create(input)`. */
  readonly actions: ServerActionCallers<A>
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
 * const caller = createCaller(praxem.runtime, principal)
 * const note = await caller.actions.notes.create({ title: 'Brief' })
 * ```
 *
 * The app's type comes from the runtime. One typed only as `Runtime` takes it
 * explicitly: `createCaller<App>(runtime, principal)`.
 *
 * Inside an action, use `ctx.invoke` instead: it joins the caller's
 * transaction and inherits its principal and surface. This is for code that
 * is not an action, such as a socket gateway, a queue processor or an agent's
 * tools, and starts a new invocation each time.
 */
export function createCaller<A>(
  // Typed by the app, so a runtime built from it gives a caller without naming
  // the app again; a runtime typed only as `Runtime` still takes an explicit A.
  runtime: Runtime<A extends App<any> ? A : App<any>>,
  principal: Principal,
  options: CallerOptions = {},
): Caller<A> {
  return buildCaller<A>(runtime, principal, options)
}

/**
 * `createCaller` for code generic over the app, such as `praxem.route`. There
 * `A` is still a type parameter, so the conditional in `createCaller`'s runtime
 * type can't resolve; this takes the app straight from `Runtime<A>`. Not
 * exported from the package: everywhere else the runtime's type is concrete.
 */
export function callerFor<A extends App<any>>(
  runtime: Runtime<A>,
  principal: Principal,
  options: CallerOptions = {},
): Caller<A> {
  return buildCaller<A>(runtime, principal, options)
}

/** Both of the above. Its `runtime` says nothing about `A`, so it stays private. */
function buildCaller<A>(runtime: Runtime, principal: Principal, options: CallerOptions): Caller<A> {
  const surface = options.surface ?? 'ui'
  const call = async (actionId: string, input: unknown, callOptions: CallOptions = {}) => {
    const { output } = await runtime.invoke(actionId, input, {
      principal,
      surface,
      ...spreadIf('requestKey', callOptions.requestKey),
      ...spreadIf('signal', callOptions.signal),
      ...spreadIf('trace', options.trace),
    })
    return output
  }
  return {
    principal,
    actions: actionTree<A>(call),
    async invoke<Id extends ActionIdOf<A>>(
      actionId: Id,
      input: ActionInputOf<ActionsOf<A>[Id]>,
      callOptions: CallOptions = {},
    ): Promise<ActionOutputOf<ActionsOf<A>[Id]>> {
      const { output } = await runtime.invoke<ActionOutputOf<ActionsOf<A>[Id]>>(actionId, input, {
        principal,
        surface,
        ...spreadIf('requestKey', callOptions.requestKey),
        ...spreadIf('signal', callOptions.signal),
        ...spreadIf('trace', options.trace),
      })
      return output
    },
    can: (actionId) => runtime.can(principal, actionId, { surface }),
  }
}

type Call = (actionId: string, input: unknown, options?: CallOptions) => Promise<unknown>

/**
 * The tree behind `caller.actions`. A plugin id reached first gives the
 * plugin's actions, and a namespaced id gives the call itself.
 *
 * The public signature says what the app's types promise. The
 * implementation can only promise a record of callers, since the tree is
 * built from property names as they are read. An overload says that
 * honestly: TypeScript checks the two signatures agree, and nothing is
 * asserted. Ids the app does not declare are refused by the runtime, as
 * `not_found`, like any unknown action.
 */
function actionTree<A>(call: Call): ServerActionCallers<A>
function actionTree(call: Call, plugin?: string): Record<string, unknown>
function actionTree(call: Call, plugin?: string): Record<string, unknown> {
  return new Proxy<Record<string, unknown>>(
    {},
    {
      get: (_target, property) => {
        // Not an action: `then` would make the tree look like a promise to
        // `await`, and symbols are the runtime asking about the object.
        if (typeof property !== 'string' || property === 'then') return undefined
        const id = plugin ? `${plugin}.${property}` : property
        if (!id.includes('.')) return actionTree(call, id)
        return (input: unknown, options?: CallOptions) => call(id, input, options)
      },
    },
  )
}
