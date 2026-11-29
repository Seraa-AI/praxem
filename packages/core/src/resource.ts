import type { ActionContext } from './context'
import type { ExtensionAttachment } from './extension'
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

/**
 * The uniform shape every discoverable resource answers in. Uniform is the
 * point: hand-rolled search per resource type is where paging conventions drift
 * — one endpoint taking `perPage`, another `take`, a third nesting the cursor.
 */
export interface ResourceListInput {
  /** Free text, for a mention popover or a search box. */
  query?: string
  limit?: number
  /** Opaque to the caller; the resource decides what it encodes. */
  cursor?: string
  /** Resource-specific narrowing, validated by the resource itself. */
  filter?: Record<string, unknown>
}

export interface ResourceListResult<Entity> {
  items: Entity[]
  /** Absent means there is no further page. */
  nextCursor?: string
}

/** Which live sockets a re-check is for. Absent fields match every socket. */
export interface SessionMatch {
  orgId?: string
  userId?: string
}

export interface ResourceDefinition<
  S extends StandardSchemaV1,
  K extends keyof InferOut<S> & string,
  Facilities extends object = Record<never, never>,
> {
  schema: S
  /** Property holding the stable identity. Defaults to `id`. */
  key?: K
  /** Natural-language description handed to models alongside actions. */
  describe?: string
  /**
   * The record reads differently to different callers: `resolve` computes
   * fields from who is asking (whether a step awaits them, what they may do
   * next) or leaves out what they may not see.
   *
   * Such a record is never broadcast. A change to it is announced as an
   * invalidation, on its topic and in the response to the action that made
   * it, and each client reads it again through `resolve` as itself. An
   * action's output is not lifted into the cache either, for the same reason.
   * One read per watcher per change is the price.
   */
  perViewer?: boolean
  /**
   * Records of this type decide who may see other records: a share, a grant,
   * a membership, a task link.
   *
   * Changing one re-checks live sockets, recorded with the change itself, in
   * the same transaction when the outbox is `transactional`: a revoked grant
   * and the sockets that relied on it are dropped together. `true` re-checks
   * every socket. A function narrows it to whom a record concerns, from the
   * record as written. A deletion carries no record, so it re-checks every
   * socket either way.
   */
  grantsAccess?: boolean | ((entity: InferOut<S>) => SessionMatch | readonly SessionMatch[])
  /**
   * Where to read this resource's version. Defaults to a `version` field, then
   * an `updatedAt` field. A resource with neither has no version, and its
   * projections fall back to last-write-wins.
   */
  version?: VersionSource<InferOut<S>>
  /**
   * Makes this resource discoverable. Optional — a resource without `list` is
   * simply not searchable, and asking for it is a `not_found` rather than an
   * empty page, so a missing implementation cannot look like a missing record.
   */
  list?: (
    input: ResourceListInput,
    ctx: ActionContext<Facilities>,
  ) => Promise<ResourceListResult<InferOut<S>>> | ResourceListResult<InferOut<S>>
  /**
   * Batch fetch by identity. A mention popover resolves what it already has ids
   * for; anything that cannot be found is omitted rather than returned as null.
   */
  resolve?: (
    ids: string[],
    ctx: ActionContext<Facilities>,
  ) => Promise<InferOut<S>[]> | InferOut<S>[]
  /**
   * Whether this caller may read one record, beyond what `resolve` and `list`
   * already scope.
   *
   * Applied wherever a record of this type is handed out by identity: `list`
   * and `resolve` results are filtered by it, and a live subscription to the
   * record's topic is refused unless `resolve` would return it. One rule, so a
   * record cannot be hidden over HTTP and still be watched over the socket.
   */
  canRead?: (entity: InferOut<S>, ctx: ActionContext<Facilities>) => boolean | Promise<boolean>
  /**
   * The lists of this type a client may watch live, besides `${type}.list`,
   * and who may watch each.
   *
   * A collection name is a routing key the app chose, so the runtime cannot
   * tell whose list `todos.children:abc` is. A name no resource owns cannot
   * be joined.
   */
  collections?: CollectionPolicy<Facilities>
  /** Typed metadata from extensions that support `'resource'`. */
  extensions?: readonly ExtensionAttachment<'resource'>[]
}

export interface CollectionPolicy<Facilities extends object> {
  /** Whether a collection name is one of this type's. `${type}.list` always is. */
  owns: (name: string) => boolean
  /**
   * Whether this caller may watch a list `owns` claimed. Defaults to anyone
   * this type's guards admit to a `list`, which is right for a list scoped by the store and wrong
   * for one named after something the caller may not see — a parent's
   * children, say, where the parent decides.
   */
  canWatch?: (
    collection: { name: string; key?: string },
    ctx: ActionContext<Facilities>,
  ) => boolean | Promise<boolean>
}

export interface Resource<
  S extends StandardSchemaV1 = StandardSchemaV1,
  K extends string = string,
  Type extends string = string,
  Facilities extends object = any,
> {
  readonly kind: 'resource'
  /** Assigned by `definePlugin` from the key in the `resources` map. */
  readonly type: Type
  readonly schema: S
  readonly key: K
  readonly describe: string | undefined
  /** See `ResourceDefinition.perViewer`. */
  readonly perViewer: boolean
  /** Reads this entity's version, or undefined when the resource has none. */
  readonly versionOf: (entity: InferOut<S>) => string | number | undefined
  readonly list:
    | ((
        input: ResourceListInput,
        ctx: ActionContext<Facilities>,
      ) => Promise<ResourceListResult<InferOut<S>>> | ResourceListResult<InferOut<S>>)
    | undefined
  readonly resolve:
    | ((ids: string[], ctx: ActionContext<Facilities>) => Promise<InferOut<S>[]> | InferOut<S>[])
    | undefined
  readonly canRead:
    | ((entity: InferOut<S>, ctx: ActionContext<Facilities>) => boolean | Promise<boolean>)
    | undefined
  readonly collections: CollectionPolicy<Facilities> | undefined
  /** See `ResourceDefinition.grantsAccess`. */
  readonly grantsAccess:
    boolean | ((entity: InferOut<S>) => SessionMatch | readonly SessionMatch[]) | undefined
  readonly extensions: readonly ExtensionAttachment<'resource'>[]
  /** Phantom carrier for the entity type; never populated. */
  readonly _entity: InferOut<S>
}

export function defineResource<
  S extends StandardSchemaV1,
  K extends keyof InferOut<S> & string = 'id' & keyof InferOut<S> & string,
  Facilities extends object = Record<never, never>,
>(definition: ResourceDefinition<S, K, Facilities>): Resource<S, K, string, Facilities> {
  return {
    kind: 'resource',
    type: '',
    schema: definition.schema,
    key: (definition.key ?? 'id') as K,
    describe: definition.describe,
    perViewer: definition.perViewer ?? false,
    versionOf: versionReader(definition.version),
    list: definition.list,
    resolve: definition.resolve,
    canRead: definition.canRead,
    collections: definition.collections,
    grantsAccess: definition.grantsAccess,
    extensions: definition.extensions ?? [],
  } as Resource<S, K, string, Facilities>
}

/**
 * Creates resources that already know their plugin's stores, mirroring the
 * action factory. `resources: (resource) => ({ ... })`.
 */
export interface ResourceFactory<Facilities extends object> {
  <
    S extends StandardSchemaV1,
    K extends keyof InferOut<S> & string = 'id' & keyof InferOut<S> & string,
  >(
    definition: ResourceDefinition<S, K, Facilities>,
  ): Resource<S, K, string, Facilities>
}

export function createResourceFactory<Facilities extends object>(): ResourceFactory<Facilities> {
  return (definition) => defineResource(definition)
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
export type ResourceEntity<R> = R extends Resource<infer S, any, any, any> ? InferOut<S> : never

export function refOf<R extends Resource<any, any, any, any>>(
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
