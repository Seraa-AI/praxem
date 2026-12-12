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
  Exposure extends ActionExposure = ActionExposure,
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
   * `false` runs this action without a transaction around its body, for work
   * that waits on something outside the database: a model, a provider, a
   * human. The rest of the invocation is unchanged: guards, validation, the
   * principal, the request key, tracing.
   *
   * - Each `ctx.invoke` it makes commits on its own, as a top-level call, and
   *   is delivered when it does. A child that fails can be caught and the
   *   action carry on; one not caught fails it.
   * - Each `ctx.store` write commits alone, with the projection intent it
   *   produces, as it returns.
   * - `ctx.schedule`, `ctx.unschedule` and `ctx.event.emit` are persisted at
   *   the call, through the outbox where there is one, rather than held for a
   *   commit that will not come, and before the action's outcome, failed or
   *   not. One that cannot be persisted fails the action. Each attempt is its
   *   own intent: give a `ctx.schedule` its own `key` if a retry must not
   *   queue it twice. An emit has none, so a retried action emits again.
   * - `ctx.tx` is `undefined`.
   *
   * By default every invocation is one transaction, nested calls included. An
   * action with `transaction: false` cannot run inside one: called through
   * `ctx.invoke` from an action that has a transaction, it is refused. Schedule
   * it instead, or call it from an action that also sets `transaction: false`.
   *
   * Nothing here makes a retry resume where an attempt stopped. A retried
   * action runs its body again; a child it calls with a `requestKey` returns
   * the outcome it already committed instead of running twice.
   */
  transaction?: false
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
  exposure?: Exposure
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
   * What a read is computed from, so a client showing its result reads it
   * again when that changes: `useRead` and `client.read` re-run it. For a read
   * that returns derived data, such as a total, which no record change would
   * otherwise reach.
   *
   * ```ts
   * dependsOn: ['transaction', 'counterparty']
   * dependsOn: (input) => [`project:${input.projectId}:payees`, 'transaction']
   * ```
   *
   * A declared resource type means any record of that type, in the caller's
   * organization. Any other name is a collection some type owns. A function
   * is given the validated input. Only for `effect: 'read'`.
   */
  dependsOn?: DependsOnDeclaration<ActionInput<In>>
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

/** See `ActionDefinition.dependsOn`. */
export type DependsOnDeclaration<Input> = readonly string[] | ((input: Input) => readonly string[])

export type ActionInput<In> = In extends StandardSchemaV1 ? InferOut<In> : undefined

/**
 * What a caller passes an action that takes no input: nothing, `undefined`, or
 * an empty object, which is what a call written as `run({})` sends. Anything
 * with properties is refused, since there is no schema for them to satisfy.
 */
export type NoInput = void | Record<string, never>

export interface Action<
  In extends StandardSchemaV1 | undefined = any,
  Out extends StandardSchemaV1 | undefined = any,
  Facilities extends object = any,
  Result = unknown,
  Exposure extends ActionExposure = ActionExposure,
> extends ActionDefinition<In, Out, Facilities, Result, Exposure> {
  readonly kind: 'action'
  /** The contract this action implements, when it was defined from one. */
  readonly ref?: ActionRef<any, any>
  /** Assigned by `definePlugin`: `${pluginId}.${key}`. */
  readonly id: string
  /** Phantom types used for end-to-end client inference; never populated. */
  readonly _types: {
    input: In extends StandardSchemaV1 ? InferIn<In> : NoInput
    output: Out extends StandardSchemaV1 ? InferOut<Out> : Awaited<Result>
    /**
     * The exposure as declared: `'server'`, `'public'`, or `ActionExposure` when
     * it isn't declared or isn't known. A client's types leave out only a
     * certain `'server'`.
     */
    exposure: Exposure
  }
}

/**
 * An action's contract: its id and schemas, with no implementation.
 *
 * Plugins that call each other can't import each other's actions: each
 * plugin's type includes its actions' results, which would include the other
 * plugin's, and TypeScript gives up on the cycle. A contract depends on its
 * schemas alone, so it can live in a module both plugins import. The plugin
 * that owns the action implements it with `action({ ref, execute })`, which
 * takes every schema from the contract, and any plugin calls it with
 * `ctx.invoke(ref, input)`, typed by the same schemas. One declaration, so the
 * caller and the implementation can't drift apart.
 *
 * ```ts
 * // ledger/contracts.ts
 * export const categories = actionRef('ledger.categories', {
 *   effect: 'read',
 *   output: z.array(CategorySchema),
 * })
 * ```
 */
export interface ActionRef<
  In extends StandardSchemaV1 | undefined = undefined,
  Out extends StandardSchemaV1 | undefined = undefined,
> {
  readonly kind: 'action-ref'
  /** The id the implementing action is registered under: `${pluginId}.${key}`. */
  readonly id: string
  readonly input?: In
  readonly output?: Out
  readonly effect?: ActionEffect
  readonly describe?: string
}

/** What an action's contract declares: everything about it but how it runs. */
export interface ActionContract<
  In extends StandardSchemaV1 | undefined,
  Out extends StandardSchemaV1 | undefined,
> {
  input?: In
  output?: Out
  effect?: ActionEffect
  describe?: string
}

/** Declare an action's contract. See `ActionRef`. */
export function actionRef<
  In extends StandardSchemaV1 | undefined = undefined,
  Out extends StandardSchemaV1 | undefined = undefined,
>(id: string, contract: ActionContract<In, Out>): ActionRef<In, Out> {
  return {
    kind: 'action-ref',
    id,
    ...spreadIf('input', contract.input),
    ...spreadIf('output', contract.output),
    ...spreadIf('effect', contract.effect),
    ...spreadIf('describe', contract.describe),
  }
}

/** What a caller passes to the action behind a contract. */
export type RefInputOf<R> =
  R extends ActionRef<infer In, any> ? (In extends StandardSchemaV1 ? InferIn<In> : NoInput) : never

/** What a caller gets back from the action behind a contract. */
export type RefOutputOf<R> =
  R extends ActionRef<any, infer Out>
    ? Out extends StandardSchemaV1
      ? InferOut<Out>
      : unknown
    : never

/** What an implementation's `execute` must return: whatever the output schema accepts. */
export type ContractResult<Out> = Out extends StandardSchemaV1 ? InferIn<Out> : unknown

/**
 * An action implementing a contract. The contract's schemas, effect and
 * description are the action's, so the implementation can't restate them.
 */
export type ContractImplementation<
  In extends StandardSchemaV1 | undefined,
  Out extends StandardSchemaV1 | undefined,
  Facilities extends object,
  Exposure extends ActionExposure = ActionExposure,
> = Omit<
  ActionDefinition<In, Out, Facilities, ContractResult<Out>, Exposure>,
  'input' | 'output' | 'effect' | 'describe'
> & {
  ref: ActionRef<In, Out>
  input?: never
  output?: never
  effect?: never
  describe?: never
}

/** A contract implementation minus the facilities the factory already bound. */
export type BoundContractImplementation<
  In extends StandardSchemaV1 | undefined,
  Out extends StandardSchemaV1 | undefined,
  Facilities extends object,
  Exposure extends ActionExposure = ActionExposure,
> = Omit<ContractImplementation<In, Out, Facilities, Exposure>, 'context'>

/**
 * `NoInfer` on the return types here and on `ActionFactory` is load-bearing.
 * Inside `definePlugin`, the action record's `Action<any, …>` is the expected
 * return type, and without `NoInfer` TypeScript takes it as a candidate: an
 * action with no `input` or `output` was typed `any` there, its context too.
 * `plugin-const.test-d.ts` fails if it goes. Needs TypeScript 5.4.
 */
export function defineAction<
  In extends StandardSchemaV1 | undefined,
  Out extends StandardSchemaV1 | undefined,
  Facilities extends object = Record<never, never>,
  Exposure extends ActionExposure = ActionExposure,
>(
  definition: ContractImplementation<In, Out, Facilities, Exposure>,
): NoInfer<Action<In, Out, Facilities, ContractResult<Out>, Exposure>>
export function defineAction<
  In extends StandardSchemaV1 | undefined = undefined,
  Out extends StandardSchemaV1 | undefined = undefined,
  Facilities extends object = Record<never, never>,
  Result = unknown,
  Exposure extends ActionExposure = ActionExposure,
>(
  definition: ActionDefinition<In, Out, Facilities, Result, Exposure>,
): NoInfer<Action<In, Out, Facilities, Result, Exposure>>
export function defineAction(
  definition: ActionDefinition<any, any, any, unknown> | ContractImplementation<any, any, any>,
): Action {
  // `_types` is phantom: declared for inference, never populated at runtime.
  if (!('ref' in definition) || !definition.ref) {
    const action: ActionDefinition<any, any, any, unknown> & { kind: 'action'; id: string } = {
      ...definition,
      kind: 'action',
      id: '',
    }
    return action as Action
  }

  const { ref } = definition
  // The types forbid these; a JavaScript caller gets the same answer.
  for (const field of ['input', 'output', 'effect', 'describe'] as const) {
    if (definition[field] !== undefined) {
      throw new Error(
        `The action implementing "${ref.id}" sets \`${field}\`, which its contract declares. ` +
          'Change the contract instead, so every caller sees the same thing.',
      )
    }
  }
  const action: ActionDefinition<any, any, any, unknown> & {
    kind: 'action'
    id: string
    ref: ActionRef<any, any>
  } = {
    ...definition,
    ...spreadIf('input', ref.input),
    ...spreadIf('output', ref.output),
    ...spreadIf('effect', ref.effect),
    ...spreadIf('describe', ref.describe),
    ref,
    kind: 'action',
    id: '',
  }
  return action as Action
}

/** An action definition minus the facilities the factory already bound. */
export type BoundActionDefinition<
  In extends StandardSchemaV1 | undefined,
  Out extends StandardSchemaV1 | undefined,
  Facilities extends object,
  Result,
  Exposure extends ActionExposure = ActionExposure,
> = Omit<ActionDefinition<In, Out, Facilities, Result, Exposure>, 'context'>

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
  // `NoInfer` on the returns: see `defineAction`.
  <
    In extends StandardSchemaV1 | undefined,
    Out extends StandardSchemaV1 | undefined,
    Exposure extends ActionExposure = ActionExposure,
  >(
    definition: BoundContractImplementation<In, Out, Facilities, Exposure>,
  ): NoInfer<Action<In, Out, Facilities, ContractResult<Out>, Exposure>>
  <
    In extends StandardSchemaV1 | undefined = undefined,
    Out extends StandardSchemaV1 | undefined = undefined,
    Result = unknown,
    Exposure extends ActionExposure = ActionExposure,
  >(
    definition: BoundActionDefinition<In, Out, Facilities, Result, Exposure>,
  ): NoInfer<Action<In, Out, Facilities, Result, Exposure>>

  with<Extra extends object>(provider: ContextProvider<Extra>): ActionFactory<Facilities & Extra>
}

/** Builds a factory over an optional provider, merging extras as `with` is called. */
export function createActionFactory<Facilities extends object>(
  provider?: ContextProvider<Facilities>,
): ActionFactory<Facilities> {
  const factory = ((
    definition:
      | BoundActionDefinition<any, any, Facilities, unknown>
      | BoundContractImplementation<any, any, Facilities>,
  ) =>
    defineAction({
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

/**
 * The actions a client may call: every one but those whose type is exactly
 * `exposure: 'server'`, which the network can't reach. An action declared
 * server-only with its type arguments written out isn't certain by type, so it
 * stays, and the server still refuses it. Server code (`createCaller`,
 * `ctx.invoke`) keeps the full set. For code that types its own client;
 * `ClientActionsOf` takes the app itself.
 */
export type ClientActions<Actions> = {
  [K in keyof Actions as IsServerOnly<Actions[K]> extends true ? never : K]: Actions[K]
}

/**
 * Whether an action is certainly server-only. An exposure typed `any` says
 * nothing, so it isn't taken for `'server'`, which `any` would otherwise match.
 */
type IsServerOnly<A> = A extends { _types: { exposure: infer E } }
  ? IsAny<E> extends true
    ? false
    : [E] extends ['server']
      ? true
      : false
  : false

/** `true` only for `any`, which every other check would take for whatever it asks about. */
export type IsAny<T> = 0 extends 1 & T ? true : false

export type ActionInputOf<A> = A extends Action<any, any, any, any> ? A['_types']['input'] : never
export type ActionOutputOf<A> = A extends Action<any, any, any, any> ? A['_types']['output'] : never
