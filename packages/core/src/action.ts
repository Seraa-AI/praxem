import type { InferIn, InferOut, StandardSchemaV1 } from './schema.js'

/**
 * PROVISIONAL SEAM — the shape below is a placeholder so the workspace builds
 * end to end. The real API design lands on top of these three primitives:
 * an action (unit of work), a runtime (registry + dispatch), a client (caller).
 */

/** Everything a handler is given at call time. `ctx` is app-defined. */
export interface ActionContext<Ctx> {
  ctx: Ctx
  /** Who initiated this call: a human in the UI, or a model choosing a tool. */
  caller: Caller
  signal?: AbortSignal | undefined
}

export type Caller = { type: 'user' } | { type: 'model'; model?: string; runId?: string }

export interface ActionDefinition<Ctx, In extends StandardSchemaV1 | undefined, Out> {
  /** Natural-language description handed to the model. Required — this is the point. */
  describe: string
  input?: In
  /** Whether a model may call this action without human confirmation. */
  readonly?: boolean
  handler: (args: {
    input: In extends StandardSchemaV1 ? InferOut<In> : undefined
    context: ActionContext<Ctx>
  }) => Out | Promise<Out>
}

export interface Action<
  Ctx = unknown,
  In extends StandardSchemaV1 | undefined = any,
  Out = unknown,
> extends ActionDefinition<Ctx, In, Out> {
  readonly _kind: 'action'
  /** Phantom types for client-side inference; never populated at runtime. */
  readonly _types: { input: In extends StandardSchemaV1 ? InferIn<In> : void; output: Awaited<Out> }
}

export function defineAction<
  Ctx = unknown,
  In extends StandardSchemaV1 | undefined = undefined,
  Out = unknown,
>(definition: ActionDefinition<Ctx, In, Out>): Action<Ctx, In, Out> {
  return { ...definition, _kind: 'action' } as Action<Ctx, In, Out>
}

/**
 * Binds a context type once so each action doesn't have to restate it:
 * `const action = actionsFor<Ctx>()` then `action({ describe, input, handler })`.
 */
export function actionsFor<Ctx>() {
  return <In extends StandardSchemaV1 | undefined = undefined, Out = unknown>(
    definition: ActionDefinition<Ctx, In, Out>,
  ): Action<Ctx, In, Out> => defineAction<Ctx, In, Out>(definition)
}

export type ActionRecord<Ctx = any> = Record<string, Action<Ctx, any, any>>
