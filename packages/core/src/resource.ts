import type { InferOut, StandardSchemaV1 } from './schema'

/** A stable pointer to one entity. The client caches by `${type}:${id}`. */
export interface ResourceRef<Type extends string = string> {
  type: Type
  id: string
}

/**
 * Where a resource's version lives. A field name, or a function for anything
 * more involved. Versions must be monotonic per identity — they do not need to
 * be comparable across resources, and they do not need to be numbers: an
 * `updatedAt` ISO string orders correctly as a string.
 */
export type VersionSource<Entity> =
  (keyof Entity & string) | ((entity: Entity) => string | number | undefined)

export interface ResourceDefinition<
  S extends StandardSchemaV1,
  K extends keyof InferOut<S> & string,
> {
  schema: S
  /** Property holding the stable identity. Defaults to `id`. */
  key?: K
  /** Natural-language description handed to models alongside actions. */
  describe?: string
  /**
   * Where to read this resource's version. Defaults to a `version` field, then
   * an `updatedAt` field. A resource with neither has no version, and its
   * projections fall back to last-write-wins.
   */
  version?: VersionSource<InferOut<S>>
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
  /** Reads this entity's version, or undefined when the resource has none. */
  readonly versionOf: (entity: InferOut<S>) => string | number | undefined
  /** Phantom carrier for the entity type; never populated. */
  readonly _entity: InferOut<S>
}

export function defineResource<
  S extends StandardSchemaV1,
  K extends keyof InferOut<S> & string = 'id' & keyof InferOut<S> & string,
>(definition: ResourceDefinition<S, K>): Resource<S, K, string> {
  return {
    kind: 'resource',
    type: '',
    schema: definition.schema,
    key: (definition.key ?? 'id') as K,
    describe: definition.describe,
    versionOf: versionReader(definition.version),
  } as Resource<S, K, string>
}

/** Declared source, else a `version` field, else `updatedAt`, else no version. */
function versionReader<Entity>(
  source: VersionSource<Entity> | undefined,
): (entity: Entity) => string | number | undefined {
  if (typeof source === 'function') return source

  const fields = source ? [source] : ['version', 'updatedAt']

  return (entity: Entity) => {
    if (!entity || typeof entity !== 'object') return undefined
    const record = entity as Record<string, unknown>
    for (const field of fields) {
      const value = record[field]
      if (typeof value === 'string' || typeof value === 'number') return value
    }
    return undefined
  }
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
