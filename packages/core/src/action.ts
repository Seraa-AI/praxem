import type { ActionContext, ContextProvider } from './context'
import type { InferIn, InferOut, StandardSchemaV1 } from './schema'

/** The facilities a provider hands to an action; nothing extra when there is none. */
export type FacilitiesOf<Ctx> =
  Ctx extends ContextProvider<infer Facilities> ? Facilities : Record<never, never>

/**
 * An action returns a result, never a continuation (brief §3). The same action
 * must stay usable from a thread, a direct server call, or a job — so it never
 * receives a socket, request object or transport writer.
 *
 * The definition is generic over the context PROVIDER rather than over the
 * facilities it produces: `execute` is context-sensitive, so TypeScript resolves
 * it in a second inference pass, and a payload type inferred through a nested
 * `composeActionContext(...)` call would already have fallen back to `{}` — the
 * compile-time guarantee this whole design rests on.
 */
export interface ActionDefinition<
  In extends StandardSchemaV1 | undefined,
  Out extends StandardSchemaV1 | undefined,
  Ctx extends ContextProvider<object> | undefined,
  Result,
> {
  /** Natural-language description handed to models. */
  describe?: string
  input?: In
  output?: Out
  /** Composed facilities. Omit for base context only. */
  context?: Ctx
  /** A model may call this without human confirmation. */
  readonly?: boolean
  execute: (
    input: ActionInput<In>,
    ctx: ActionContext<FacilitiesOf<Ctx>>,
  ) => Result | Promise<Result>
}

export type ActionInput<In> = In extends StandardSchemaV1 ? InferOut<In> : undefined

export interface Action<
  In extends StandardSchemaV1 | undefined = any,
  Out extends StandardSchemaV1 | undefined = any,
  Ctx extends ContextProvider<object> | undefined = any,
  Result = unknown,
> extends ActionDefinition<In, Out, Ctx, Result> {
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
  Ctx extends ContextProvider<object> | undefined = undefined,
  Result = unknown,
>(definition: ActionDefinition<In, Out, Ctx, Result>): Action<In, Out, Ctx, Result> {
  // `_types` is phantom: declared for inference, never populated at runtime.
  const action: ActionDefinition<In, Out, Ctx, Result> & { kind: 'action'; id: string } = {
    ...definition,
    kind: 'action',
    id: '',
  }
  return action as Action<In, Out, Ctx, Result>
}

/**
 * Bind composed facilities once, then define actions against them:
 *
 * ```ts
 * const action = actionsWith(composeActionContext(store, thread, inference))
 *
 * const executeTodo = action({
 *   input: ...,
 *   execute: (input, ctx) => ctx.inference.run(input),   // ctx fully typed
 * })
 * ```
 *
 * Prefer this over passing `context` inline. `execute` is context-sensitive, so
 * TypeScript fixes the context type parameter before it ever looks at a sibling
 * `context:` property — currying resolves it in the outer call instead, where
 * there is nothing to race with.
 */
export function actionsWith<Ctx extends ContextProvider<object>>(context: Ctx) {
  return function define<
    In extends StandardSchemaV1 | undefined = undefined,
    Out extends StandardSchemaV1 | undefined = undefined,
    Result = unknown,
  >(
    definition: Omit<ActionDefinition<In, Out, Ctx, Result>, 'context'>,
  ): Action<In, Out, Ctx, Result> {
    return defineAction<In, Out, Ctx, Result>({ ...definition, context })
  }
}

export type ActionRecord = Record<string, Action<any, any, any, any>>

export type ActionInputOf<A> = A extends Action<any, any, any, any> ? A['_types']['input'] : never
export type ActionOutputOf<A> = A extends Action<any, any, any, any> ? A['_types']['output'] : never
