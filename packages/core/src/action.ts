import type { ActionContext, ContextProvider } from './context'
import type { ExtensionAttachment } from './extension'
import type { Guard } from './guard'
import { spreadIf } from './optional'
import type { Middleware } from './middleware'
import type { InferIn, InferOut, StandardSchemaV1 } from './schema'

/**
 * An action returns a result, never a continuation (brief §3). The same action
 * must stay usable from a thread, a direct server call, or a job — so it never
 * receives a socket, request object or transport writer.
 *
 * `Facilities` is the context an action executes with, expressed directly
 * rather than inferred from a sibling `context` property. `execute` is
 * context-sensitive, so TypeScript fixes this parameter before it reads a
 * neighbouring property — which silently produced `{}` and turned a
 * compile-time guarantee into a runtime surprise. Facilities are bound by the
 * factory that creates the action instead (`actionsWith`, or a plugin's
 * `action` builder), where there is nothing to race with.
 */
/** See `ActionDefinition.exposure`. */
export type ActionExposure = 'public' | 'server'

export interface ActionDefinition<
  In extends StandardSchemaV1 | undefined,
  Out extends StandardSchemaV1 | undefined,
  Facilities extends object,
  Result,
> {
  /** Natural-language description handed to models. */
  describe?: string
  input?: In
  output?: Out
  /** Composed facilities. Prefer a factory over setting this inline. */
  context?: ContextProvider<Facilities>
  /**
   * Whether this action changes anything. Defaults to `'mutate'`, because the
   * safe default is the restrictive one: a read mislabelled as a mutation is
   * merely pessimistic, while a mutation mislabelled as a read gets retried by
   * a cron, a queue and an API caller that all assume replay is free.
   *
   * This is the field caching, retry policy, idempotency and cron eligibility
   * key off — properties of the work, not hints for a model.
   */
  effect?: ActionEffect
  /**
   * Who may call this action. `'public'`, the default, is any caller its
   * guards admit, over HTTP and sockets included. `'server'` is server code
   * only: `createCaller`, `ctx.invoke`, jobs and lifecycle hooks. A call from
   * the network is answered as if the action did not exist, it is left out of
   * the manifest a client reads, and it is never offered to a model as a tool.
   *
   * For an action whose input the server vouches for, such as a route that
   * stored an upload and then registers it, so the action need not distrust
   * its own input.
   */
  exposure?: ActionExposure
  /**
   * Which parts of this action's output are resources, so the client can
   * normalize them by identity instead of treating the result as an opaque blob.
   *
   * ```ts
   * returns: 'todo'                                    // the output is a Todo, or Todos
   * returns: { todo: 'todo' }                          // output.todo is a Todo
   * returns: { document: 'document', notes: 'note' }   // one read, several types
   * ```
   *
   * A mutation reports its writes through the ChangeSet already; this is what
   * gives a READ the same treatment, since a read changes nothing and therefore
   * produces no ChangeSet to piggyback on.
   *
   * Deliberately explicit: the runtime never scans a payload looking for things
   * that resemble resources, because guessing wrong means writing a stranger's
   * object into the cache under a real identity.
   */
  returns?: ReturnsDeclaration
  /**
   * Middleware for this action alone, running inside the app's and the
   * plugin's. Use it for a rule that genuinely belongs to one action —
   * anything broader belongs on the plugin, where it cannot be forgotten.
   */
  use?: readonly Middleware<Facilities>[]
  /**
   * Who may reach this action, checked after the app's and the plugin's.
   * Refused before input is validated, and consulted by `can`, `tools` and
   * `manifest`, so what a caller is shown matches what they may call.
   */
  guards?: readonly Guard[]
  /**
   * Typed metadata for this action, from extensions that support `'action'`.
   * Carried and validated by Praxem, interpreted by whoever defined it.
   */
  extensions?: readonly ExtensionAttachment<'action'>[]
  execute: (input: ActionInput<In>, ctx: ActionContext<Facilities>) => Result | Promise<Result>
}

export type ActionEffect = 'read' | 'mutate'

/**
 * Either the whole output is one resource type, or named output properties map
 * to resource types. Arrays are handled in both forms.
 */
export type ReturnsDeclaration = string | Record<string, string>

export type ActionInput<In> = In extends StandardSchemaV1 ? InferOut<In> : undefined

export interface Action<
  In extends StandardSchemaV1 | undefined = any,
  Out extends StandardSchemaV1 | undefined = any,
  Facilities extends object = any,
  Result = unknown,
> extends ActionDefinition<In, Out, Facilities, Result> {
  readonly kind: 'action'
  /** Assigned by `definePlugin`: `${pluginId}.${key}`. */
  readonly id: string
  /** Phantom types used for end-to-end client inference; never populated. */
  readonly _types: {
    input: In extends StandardSchemaV1 ? InferIn<In> : void
    output: Out extends StandardSchemaV1 ? InferOut<Out> : Awaited<Result>
  }
}

export function defineAction<
  In extends StandardSchemaV1 | undefined = undefined,
  Out extends StandardSchemaV1 | undefined = undefined,
  Facilities extends object = Record<never, never>,
  Result = unknown,
>(definition: ActionDefinition<In, Out, Facilities, Result>): Action<In, Out, Facilities, Result> {
  // `_types` is phantom: declared for inference, never populated at runtime.
  const action: ActionDefinition<In, Out, Facilities, Result> & { kind: 'action'; id: string } = {
    ...definition,
    kind: 'action',
    id: '',
  }
  return action as Action<In, Out, Facilities, Result>
}

/** An action definition minus the facilities the factory already bound. */
export type BoundActionDefinition<
  In extends StandardSchemaV1 | undefined,
  Out extends StandardSchemaV1 | undefined,
  Facilities extends object,
  Result,
> = Omit<ActionDefinition<In, Out, Facilities, Result>, 'context'>

/**
 * Creates actions that already know what they execute with.
 *
 * ```ts
 * const action = actionsWith(composeActionContext(thread, inference))
 * const run = action({ input, execute: (input, ctx) => ctx.inference.run(input) })
 * ```
 *
 * `with()` adds more facilities and returns a new factory, so extras compose
 * without a `context` property ever appearing next to `execute`.
 */
export interface ActionFactory<Facilities extends object> {
  <
    In extends StandardSchemaV1 | undefined = undefined,
    Out extends StandardSchemaV1 | undefined = undefined,
    Result = unknown,
  >(
    definition: BoundActionDefinition<In, Out, Facilities, Result>,
  ): Action<In, Out, Facilities, Result>

  with<Extra extends object>(provider: ContextProvider<Extra>): ActionFactory<Facilities & Extra>
}

/** Builds a factory over an optional provider, merging extras as `with` is called. */
export function createActionFactory<Facilities extends object>(
  provider?: ContextProvider<Facilities>,
): ActionFactory<Facilities> {
  const factory = (<
    In extends StandardSchemaV1 | undefined,
    Out extends StandardSchemaV1 | undefined,
    Result,
  >(
    definition: BoundActionDefinition<In, Out, Facilities, Result>,
  ) =>
    defineAction<In, Out, Facilities, Result>({
      ...definition,
      ...spreadIf('context', provider),
    })) as ActionFactory<Facilities>

  factory.with = <Extra extends object>(next: ContextProvider<Extra>) =>
    createActionFactory<Facilities & Extra>(async (env) => {
      const [base, extra] = await Promise.all([provider?.(env) ?? {}, next(env)])
      return Object.assign({}, base, extra) as Facilities & Extra
    })

  return factory
}

/** Binds composed facilities once, then defines actions against them. */
export function actionsWith<Facilities extends object>(
  provider: ContextProvider<Facilities>,
): ActionFactory<Facilities> {
  return createActionFactory(provider)
}

export type ActionRecord = Record<string, Action<any, any, any, any>>

export type ActionInputOf<A> = A extends Action<any, any, any, any> ? A['_types']['input'] : never
export type ActionOutputOf<A> = A extends Action<any, any, any, any> ? A['_types']['output'] : never
