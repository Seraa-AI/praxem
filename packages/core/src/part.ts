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
}

export type PartCategory = 'content' | 'work' | 'interaction'

export interface Part<S extends StandardSchemaV1 = StandardSchemaV1, Name extends string = string> {
  readonly kind: 'part'
  /** Assigned by `definePlugin` from the key in the `parts` map. */
  readonly name: Name
  readonly schema: S
  readonly describe: string | undefined
  readonly category: PartCategory
  readonly _data: InferOut<S>
  readonly _input: InferIn<S>
}

export function definePart<S extends StandardSchemaV1>(definition: PartDefinition<S>): Part<S, string> {
  return {
    kind: 'part',
    name: '',
    schema: definition.schema,
    describe: definition.describe,
    category: definition.category ?? 'content',
  } as Part<S, string>
}

export type PartRecord = Record<string, Part<any, any>>

/** Built-in parts every thread can carry, regardless of plugin. */
export interface BuiltinParts {
  text: { text: string }
  action: { actionId: string; status: 'running' | 'completed' | 'failed'; callId: string }
  error: { message: string; code?: string }
}
