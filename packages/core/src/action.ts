import type { ActionContext, ContextProvider } from './context'
import type { InferIn, InferOut, StandardSchemaV1 } from './schema'

/**
 * An action returns a result, never a continuation (brief §3). The same action
 * must stay usable from a thread, a direct server call, or a job — so it never
 * receives a socket, request object or transport writer.
 */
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
  /** Composed facilities. Omit for base context only. */
  context?: ContextProvider<Facilities>
  /** A model may call this without human confirmation. */
  readonly?: boolean
  execute: (input: ActionInput<In>, ctx: ActionContext<Facilities>) => Result | Promise<Result>
}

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
  return { ...definition, kind: 'action', id: '' } as Action<In, Out, Facilities, Result>
}

export type ActionRecord = Record<string, Action<any, any, any, any>>

export type ActionInputOf<A> = A extends Action<any, any, any, any> ? A['_types']['input'] : never
export type ActionOutputOf<A> = A extends Action<any, any, any, any> ? A['_types']['output'] : never
