import type { InferIn, InferOut, StandardSchemaV1 } from './schema'

/**
 * Typed content inside an assistant message. Plugins define domain parts;
 * the runtime streams them and the client renders them with inference.
 */
export interface PartDefinition<S extends StandardSchemaV1> {
  schema: S
  describe?: string
  /** Rough render family — content / work / interaction (brief §7). */
  category?: PartCategory
  /**
   * Stream it, never persist it.
   *
   * For status nobody should have to read back: "connecting…", "thinking…", a
   * spinner label. Without this every write is durable, and a thread replayed
   * as evidence months later contains every spinner that was ever shown.
   *
   * Transient parts must carry a stable id, because delivery is at least once
   * and replacing by id is what makes a duplicate harmless.
   */
  transient?: boolean
}

export type PartCategory = 'content' | 'work' | 'interaction'

/** What `todos.parts.progress({...})` produces: a write ready for the thread. */
export interface PartWrite<Data = unknown> {
  type: string
  data: Data
  /** Reuse an id to replace a part already written instead of appending. */
  id?: string
  /** Override the part's own setting for this one write. */
  transient?: boolean
}

/**
 * A part definition is callable, so writing one stays a single expression with
 * full inference on the payload:
 *
 * ```ts
 * await ctx.thread.write(todos.parts.progress({ todoId, progress: 0.4, message: 'Comparing' }))
 * ```
 *
 * A typo in the part name is a property error; a wrong payload is an argument
 * error. Both are caught at compile time.
 */
export interface Part<S extends StandardSchemaV1 = StandardSchemaV1, Name extends string = string> {
  (data: InferIn<S>, options?: { id?: string; transient?: boolean }): PartWrite<InferIn<S>>
  readonly kind: 'part'
  /** Assigned by `definePlugin`: `${pluginId}.${key}` — e.g. `todos.progress`. */
  readonly name: Name
  readonly schema: S
  readonly describe: string | undefined
  readonly category: PartCategory
  readonly transient: boolean
  readonly _data: InferOut<S>
  readonly _input: InferIn<S>
}

/** definePlugin assigns names after the fact; the box keeps that off the public type. */
const names = new WeakMap<object, { value: string }>()

export function definePart<S extends StandardSchemaV1>(
  definition: PartDefinition<S>,
): Part<S, string> {
  const box = { value: '' }
  const build = (
    data: InferIn<S>,
    options?: { id?: string; transient?: boolean },
  ): PartWrite<InferIn<S>> => ({
    type: box.value,
    data,
    ...(options?.id ? { id: options.id } : {}),
    ...(options?.transient !== undefined ? { transient: options.transient } : {}),
  })

  names.set(build, box)
  return Object.defineProperties(build, {
    kind: { value: 'part', enumerable: true },
    schema: { value: definition.schema, enumerable: true },
    describe: { value: definition.describe, enumerable: true },
    category: { value: definition.category ?? 'content', enumerable: true },
    transient: { value: definition.transient ?? false, enumerable: true },
    name: { get: () => box.value, enumerable: true, configurable: true },
  }) as unknown as Part<S, string>
}

/** Internal: used by `definePlugin` to namespace a part with its plugin id. */
export function setPartName(part: object, name: string): void {
  const box = names.get(part)
  if (box) box.value = name
}

export type PartRecord = Record<string, Part<any, any>>

/** Payload a part carries once validated — what a renderer receives as props. */
export type PartDataOf<P> = P extends Part<infer S, any> ? InferOut<S> : never

/** Payload a part accepts when written. */
export type PartInputOf<P> = P extends Part<infer S, any> ? InferIn<S> : never

/** Built-in parts every thread can carry, regardless of plugin. */
export interface BuiltinParts {
  text: { text: string }
  action: {
    actionId: string
    status: 'running' | 'completed' | 'failed'
    callId: string
    output?: unknown
    error?: string
  }
  resource: { type: string; id: string }
  command: { action: string; input?: unknown }
}
