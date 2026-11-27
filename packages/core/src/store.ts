import type { ResourceRef } from './resource'
import type { InferOut, StandardSchemaV1 } from './schema'

/**
 * The store contract for the spike. Plugins write normal domain code against it;
 * the runtime wraps every store so mutations land in the invocation's ChangeSet
 * and get projected after success (brief §9, open question §24).
 */
export interface ResourceStore<T, Query = unknown, Create = T, Patch = Partial<T>> {
  get(id: string): Promise<T | null>
  list(query?: Query): Promise<T[]>
  create(data: Create): Promise<T>
  update(id: string, patch: Patch): Promise<T>
  delete(id: string): Promise<void>
}

export type StoreRecord = Record<string, ResourceStore<any, any, any, any>>

/** Binds a store implementation to the resource type it owns. */
export interface BoundStore {
  resourceType: string
  /** Property holding the entity's identity — mirrors the resource's `key`. */
  key: string
  /** Collections invalidated when this store's membership changes. */
  collection: string
  /**
   * Which collections a given entity belongs to.
   *
   * A single fixed name only works while every entity of a type belongs to the
   * same one list. The moment records are grouped — subtasks under a parent,
   * documents in a matter, messages in a channel — membership depends on the
   * entity, and a creation has to invalidate the group it joined as well as the
   * list of everything.
   */
  collectionsOf: (entity: unknown) => readonly string[]
  impl: ResourceStore<any, any, any, any>
}

export function resourceStore<
  S extends StandardSchemaV1,
  // Constrained rather than merely compared: a store that cannot produce every
  // field the schema promises is rejected here, where the mistake is, rather
  // than on a client that can only name the type that failed validation.
  T extends InferOut<S>,
  Query = unknown,
  Create = T,
  Patch = Partial<T>,
>(
  resourceType: string,
  impl: ResourceStore<T, Query, Create, Patch>,
  options: {
    /**
     * The resource schema this store must be total over.
     *
     * The relationship nothing used to enforce. Stores and resources were
     * independent type parameters, so a store returning eight fields against a
     * schema declaring ten compiled, shipped, and failed on the client at
     * validation — naming a type rather than the store that produced it.
     *
     * The direction is the whole point, and only one way round is a bug. A row
     * is *meant* to be wider than its resource: embeddings, provider ids, lock
     * tokens, soft-delete flags, the column somebody added last week. The store
     * narrows, always. What must hold is that it can always produce every field
     * the schema promises a client.
     */
    serves: S
    collection?: string
    key?: string
    /**
     * Every collection this entity belongs to, including the base list.
     *
     * Return names a client would use with `useCollection`, so a create, delete
     * or reparent invalidates exactly the lists that changed and nothing else.
     */
    collections?: (entity: T) => readonly string[]
  },
): BoundResourceStore<T, Query, Create, Patch> {
  const collection = options.collection ?? `${resourceType}.list`
  const bound: BoundStore = {
    resourceType,
    key: options.key ?? 'id',
    collection,
    collectionsOf: options.collections
      ? (entity) => options.collections!(entity as T)
      : () => [collection],
    impl,
  }
  return Object.assign(Object.create(impl) as ResourceStore<T, Query, Create, Patch>, {
    [BOUND]: bound,
  })
}

export const BOUND = Symbol.for('noda.boundStore')

/**
 * A store bound to the resource type it serves.
 *
 * A named interface rather than an inline `& { [BOUND]: ... }`, because an app's
 * type is inferred through its stores, and a consumer emitting declarations for
 * `export const app = defineApp(...)` cannot name a `unique symbol` key that
 * appears inline in another package's type (TS4023). It can name an interface.
 */
export interface BoundResourceStore<
  T,
  Query = unknown,
  Create = T,
  Patch = Partial<T>,
> extends ResourceStore<T, Query, Create, Patch> {
  readonly [BOUND]: BoundStore
}

export function boundStoreOf(value: unknown): BoundStore | undefined {
  return (value as Record<symbol, BoundStore | undefined>)?.[BOUND]
}

// ---------------------------------------------------------------------------
// ChangeSet — what one invocation touched
// ---------------------------------------------------------------------------

export type ResourceVersion = string | number

export type Change =
  | { kind: 'updated'; ref: ResourceRef; data: unknown; version?: ResourceVersion }
  | { kind: 'deleted'; ref: ResourceRef; version?: ResourceVersion }
  | { kind: 'collection'; collection: string; key?: string }

export class ChangeSet {
  private readonly resources = new Map<string, Change>()
  private readonly collections = new Set<string>()
  private readonly listeners = new Set<(change: Change) => void>()

  /** Notified when a mutation commits, for `projection: 'on-commit'`. */
  onCommit(listener: (change: Change) => void): void {
    this.listeners.add(listener)
  }

  private announce(change: Change): void {
    for (const listener of this.listeners) listener(change)
  }

  updated(ref: ResourceRef, data: unknown, version?: ResourceVersion): void {
    const change: Change = {
      kind: 'updated',
      ref,
      data,
      ...(version !== undefined ? { version } : {}),
    }
    this.resources.set(`${ref.type}:${ref.id}`, change)
    this.announce(change)
  }

  deleted(ref: ResourceRef): void {
    const change: Change = { kind: 'deleted', ref }
    this.resources.set(`${ref.type}:${ref.id}`, change)
    this.announce(change)
  }

  invalidated(collection: string): void {
    if (this.collections.has(collection)) return
    this.collections.add(collection)
    this.announce({ kind: 'collection', collection })
  }

  /** Everything the invocation touched, deduplicated by resource. */
  changes(): Change[] {
    return [
      ...this.resources.values(),
      ...[...this.collections].map((collection): Change => ({ kind: 'collection', collection })),
    ]
  }

  get size(): number {
    return this.resources.size + this.collections.size
  }
}

// ---------------------------------------------------------------------------
// Registry — tracked stores handed to actions
// ---------------------------------------------------------------------------

export interface StoreRegistry {
  /** The calling plugin's stores, wrapped with mutation tracking. */
  forCurrentPlugin(): StoreRecord
}

/** Reads an entity's version, given its resource type. Supplied by the runtime. */
export type VersionLookup = (resourceType: string, entity: unknown) => ResourceVersion | undefined

/** Wraps one plugin store record so every mutation records into `changeSet`. */
export function trackStores(
  stores: StoreRecord,
  changeSet: ChangeSet,
  versionOf: VersionLookup = () => undefined,
): StoreRecord {
  const tracked: StoreRecord = {}

  for (const [name, store] of Object.entries(stores)) {
    const bound = boundStoreOf(store)
    if (!bound) {
      tracked[name] = store
      continue
    }
    tracked[name] = wrap(bound, changeSet, versionOf)
  }

  return tracked
}

function wrap(
  bound: BoundStore,
  changeSet: ChangeSet,
  versionOf: VersionLookup,
): ResourceStore<any, any, any, any> {
  const { impl, resourceType, collection, collectionsOf, key } = bound
  const keyOf = (entity: unknown): string => String((entity as Record<string, unknown>)[key])

  return {
    get: (id) => impl.get(id),
    list: (query) => impl.list(query),
    async create(data) {
      const entity = await impl.create(data)
      changeSet.updated(
        { type: resourceType, id: keyOf(entity) },
        entity,
        versionOf(resourceType, entity),
      )
      for (const name of collectionsOf(entity)) changeSet.invalidated(name)
      return entity
    },
    async update(id, patch) {
      // Read first, so a move between groups invalidates the list it left as
      // well as the one it joined. Without the before-state a reparented record
      // silently lingers in its old parent until something else refetches.
      const before = await impl.get(id)
      const entity = await impl.update(id, patch)
      changeSet.updated(
        { type: resourceType, id: keyOf(entity) },
        entity,
        versionOf(resourceType, entity),
      )

      const left = before ? collectionsOf(before) : []
      const joined = collectionsOf(entity)
      for (const name of new Set([...left, ...joined])) {
        if (left.includes(name) !== joined.includes(name)) changeSet.invalidated(name)
      }
      return entity
    },
    async delete(id) {
      // Same reason: a delete has to invalidate the groups it was in, and only
      // the entity knows which those are.
      const before = await impl.get(id)
      await impl.delete(id)
      changeSet.deleted({ type: resourceType, id })
      for (const name of before ? collectionsOf(before) : [collection]) {
        changeSet.invalidated(name)
      }
    },
  }
}
