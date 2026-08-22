import type { InferOut, StandardSchemaV1 } from './schema'

/** A stable pointer to one entity. The client caches by `${type}:${id}`. */
export interface ResourceRef<Type extends string = string> {
  type: Type
  id: string
}

export interface ResourceDefinition<S extends StandardSchemaV1, K extends keyof InferOut<S> & string> {
  schema: S
  /** Property holding the stable identity. Defaults to `id`. */
  key?: K
  /** Natural-language description handed to models alongside actions. */
  describe?: string
}

export interface Resource<
  S extends StandardSchemaV1 = StandardSchemaV1,
  K extends string = string,
  Type extends string = string,
> {
  readonly kind: 'resource'
  /** Assigned by `definePlugin` from the key in the `resources` map. */
  readonly type: Type
  readonly schema: S
  readonly key: K
  readonly describe: string | undefined
  /** Phantom carrier for the entity type; never populated. */
  readonly _entity: InferOut<S>
}

export function defineResource<S extends StandardSchemaV1, K extends keyof InferOut<S> & string = 'id' & keyof InferOut<S> & string>(
  definition: ResourceDefinition<S, K>,
): Resource<S, K, string> {
  return {
    kind: 'resource',
    type: '',
    schema: definition.schema,
    key: (definition.key ?? 'id') as K,
    describe: definition.describe,
  } as Resource<S, K, string>
}

/** The entity type behind a resource definition. */
export type ResourceEntity<R> = R extends Resource<infer S, any, any> ? InferOut<S> : never

export function refOf<R extends Resource<any, any, any>>(
  resource: R,
  entity: ResourceEntity<R>,
): ResourceRef {
  const id = (entity as Record<string, unknown>)[resource.key]
  if (typeof id !== 'string' && typeof id !== 'number') {
    throw new Error(`Resource "${resource.type}" is missing key "${resource.key}"`)
  }
  return { type: resource.type, id: String(id) }
}

export function refKey(ref: ResourceRef): string {
  return `${ref.type}:${ref.id}`
}

/**
 * Schema for `{ type: 'todo', id }` action inputs, as a Standard Schema so it
 * composes with zod/valibot/arktype without core depending on any of them:
 *
 * ```ts
 * input: z.object({ todo: resourceRef('todo') })
 * ```
 */
export function resourceRef<Type extends string>(
  type: Type,
): StandardSchemaV1<ResourceRef<Type>, ResourceRef<Type>> {
  return {
    '~standard': {
      version: 1,
      vendor: 'noda',
      validate: (value: unknown) => {
        if (!value || typeof value !== 'object') {
          return { issues: [{ message: `Expected a ${type} reference` }] }
        }
        const ref = value as Partial<ResourceRef>
        if (ref.type !== type) {
          return { issues: [{ message: `Expected type "${type}", got "${String(ref.type)}"`, path: ['type'] }] }
        }
        if (typeof ref.id !== 'string' || !ref.id) {
          return { issues: [{ message: 'Expected a non-empty id', path: ['id'] }] }
        }
        return { value: { type, id: ref.id } }
      },
    },
  }
}
