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

/**
 * What a store must do to serve a resource: read it. Writes are its own
 * choice. A record that never changes leaves out `update` and `delete`, an
 * append-only log leaves out those two, and a read-only view leaves out all
 * three; the store bound to it then has no such method, so calling one doesn't
 * compile. Write parameters are `never` here because this type only checks
 * what a store returns; its own signature says what it accepts.
 */
export interface ServedStore<T> {
  get(id: string): Promise<T | null>
  list(query?: never): Promise<T[]>
  create?(data: never): Promise<T>
  update?(id: string, patch: never): Promise<T>
  delete?(id: string): Promise<void>
}

export type StoreRecord = Record<string, ServedStore<any>>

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
  /** Whether a list's changes travel as entries rather than an invalidation. */
  mergeable: (collection: string) => boolean
  impl: ServedStore<any>
}

/** How `resourceStore` binds a store to the resource it serves. */
export interface ResourceStoreOptions<S extends StandardSchemaV1, Entity> {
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
  collections?: (entity: Entity) => readonly string[]
  /**
   * Lists whose changes are sent as the entries that joined and left, so an
   * open client updates without reading the list again.
   *
   * Only for a list whose membership is the same for everyone allowed to
   * watch it. A change goes out on the list's topic once, to every watcher,
   * carrying the record: a list named `connection.list` that holds a
   * different person's connections for each reader would hand one person's
   * record to everyone. Scope the name to whoever shares it —
   * `connections:${orgId}:${userId}` — and have the resource's
   * `collections.canWatch` admit only them. Anything else stays an
   * invalidation, which each reader answers with a read of their own.
   *
   * Entries are appended, so a list kept in a particular order still needs a
   * read to place them correctly.
   */
  mergeable?: (collection: string) => boolean
}

/**
 * Bind a store to the resource type it serves, so its writes are tracked and
 * published. The store must be total over the resource: its records may be
 * wider than the schema, never narrower.
 */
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
  options: ResourceStoreOptions<S, T>,
): BoundResourceStore<T, Query, Create, Patch>
/**
 * A store that implements only some writes, such as a read-only view or an
 * append-only log, keeps exactly the methods it has.
 */
export function resourceStore<S extends StandardSchemaV1, Impl extends ServedStore<InferOut<S>>>(
  resourceType: string,
  impl: Impl,
  options: ResourceStoreOptions<S, NonNullable<Awaited<ReturnType<Impl['get']>>>>,
): Impl & BoundMarker
export function resourceStore(
  resourceType: string,
  impl: ServedStore<unknown>,
  options: ResourceStoreOptions<StandardSchemaV1, unknown>,
): ServedStore<unknown> & BoundMarker {
  const collection = options.collection ?? `${resourceType}.list`
  const bound: BoundStore = {
    resourceType,
    key: options.key ?? 'id',
    collection,
    collectionsOf: options.collections ?? (() => [collection]),
    mergeable: options.mergeable ?? (() => false),
    impl,
  }
  const store: ServedStore<unknown> = Object.create(impl)
  return Object.assign(store, { [BOUND]: bound })
}

export const BOUND = Symbol.for('praxem.boundStore')

/**
 * A store bound to the resource type it serves.
 *
 * A named interface rather than an inline `& { [BOUND]: ... }`, because an app's
 * type is inferred through its stores, and a consumer emitting declarations for
 * `export const app = defineApp(...)` cannot name a `unique symbol` key that
 * appears inline in another package's type (TS4023). It can name an interface.
 */
export interface BoundMarker {
  readonly [BOUND]: BoundStore
}

/** A store with every write, bound. See `BoundMarker` for why it is named. */
export interface BoundResourceStore<T, Query = unknown, Create = T, Patch = Partial<T>>
  extends ResourceStore<T, Query, Create, Patch>, BoundMarker {}

export function boundStoreOf(value: unknown): BoundStore | undefined {
  return (value as Record<symbol, BoundStore | undefined>)?.[BOUND]
}

// ---------------------------------------------------------------------------
// ChangeSet — what one invocation touched
// ---------------------------------------------------------------------------

export type ResourceVersion = string | number

export type Change =
  | { kind: 'updated'; ref: ResourceRef; data: unknown; version?: ResourceVersion }
  /**
   * A per-viewer record changed. Carries no data: what the record is depends
   * on who reads it, so each reader reads it again as itself.
   */
  | { kind: 'invalidated'; ref: ResourceRef }
  | { kind: 'deleted'; ref: ResourceRef; version?: ResourceVersion }
  | {
      kind: 'collection'
      collection: string
      key?: string
      /**
       * Who joined, with the records. With `removed`, present only for a
       * mergeable list; a collection change carrying neither is an
       * invalidation, and the reader reads again.
       */
      added?: CollectionEntry[]
      removed?: ResourceRef[]
    }

/** A record joining a list, with the value it joined at. */
export interface CollectionEntry {
  ref: ResourceRef
  data: unknown
  version?: ResourceVersion
}

export class ChangeSet {
  private readonly resources = new Map<string, Change>()
  private readonly collections = new Set<string>()
  /** Membership deltas for mergeable lists, until something invalidates them outright. */
  private readonly memberships = new Map<
    string,
    { added: Map<string, ResourceRef>; removed: Map<string, ResourceRef> }
  >()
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
    // An invalidation subsumes any delta: the reader reads the whole list.
    this.memberships.delete(collection)
    if (this.collections.has(collection)) return
    this.collections.add(collection)
    this.announce({ kind: 'collection', collection })
  }

  /** A record joined a mergeable list. Call after `updated`, which holds its value. */
  joined(collection: string, ref: ResourceRef): void {
    if (this.collections.has(collection)) return
    const delta = this.deltaOf(collection)
    const key = `${ref.type}:${ref.id}`
    delta.removed.delete(key)
    delta.added.set(key, ref)
    const entry = this.entryOf(ref)
    if (entry) this.announce({ kind: 'collection', collection, added: [entry] })
  }

  /** A record left a mergeable list. */
  left(collection: string, ref: ResourceRef): void {
    if (this.collections.has(collection)) return
    const delta = this.deltaOf(collection)
    const key = `${ref.type}:${ref.id}`
    // Joined and left within one invocation: nobody outside saw it join.
    if (!delta.added.delete(key)) delta.removed.set(key, ref)
    this.announce({ kind: 'collection', collection, removed: [ref] })
  }

  /** Everything the invocation touched, deduplicated by resource. */
  changes(): Change[] {
    const deltas = [...this.memberships].flatMap(([collection, delta]): Change[] => {
      // An entry is the record's last value in this invocation; a record that
      // joined and was then deleted joins nothing.
      const added = [...delta.added.values()].flatMap((ref) => {
        const entry = this.entryOf(ref)
        return entry ? [entry] : []
      })
      const removed = [...delta.removed.values()]
      if (added.length === 0 && removed.length === 0) return []
      return [
        {
          kind: 'collection',
          collection,
          ...(added.length > 0 ? { added } : {}),
          ...(removed.length > 0 ? { removed } : {}),
        },
      ]
    })
    return [
      ...this.resources.values(),
      ...[...this.collections].map((collection): Change => ({ kind: 'collection', collection })),
      ...deltas,
    ]
  }

  get size(): number {
    return this.resources.size + this.collections.size + this.memberships.size
  }

  private deltaOf(collection: string) {
    let delta = this.memberships.get(collection)
    if (!delta) {
      delta = { added: new Map(), removed: new Map() }
      this.memberships.set(collection, delta)
    }
    return delta
  }

  private entryOf(ref: ResourceRef): CollectionEntry | undefined {
    const change = this.resources.get(`${ref.type}:${ref.id}`)
    if (change?.kind !== 'updated') return undefined
    return {
      ref: change.ref,
      data: change.data,
      ...(change.version !== undefined ? { version: change.version } : {}),
    }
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

function wrap(bound: BoundStore, changeSet: ChangeSet, versionOf: VersionLookup): ServedStore<any> {
  const { impl, resourceType, collection, collectionsOf, mergeable, key } = bound
  const keyOf = (entity: unknown): string => String((entity as Record<string, unknown>)[key])
  const { create, update, delete: remove } = impl

  // Only the writes the store implements: a read-only store wrapped with an
  // `update` that throws would compile at the call site and fail at runtime.
  return {
    get: (id) => impl.get(id),
    list: (query) => impl.list(query),
    ...(create && { create: (data: never) => trackedCreate(() => create.call(impl, data)) }),
    ...(update && {
      update: (id: string, patch: never) => trackedUpdate(id, () => update.call(impl, id, patch)),
    }),
    ...(remove && { delete: (id: string) => trackedDelete(id, () => remove.call(impl, id)) }),
  }

  async function trackedCreate(write: () => Promise<unknown>) {
    const entity = await write()
    changeSet.updated(
      { type: resourceType, id: keyOf(entity) },
      entity,
      versionOf(resourceType, entity),
    )
    const ref = { type: resourceType, id: keyOf(entity) }
    for (const name of collectionsOf(entity)) {
      if (mergeable(name)) changeSet.joined(name, ref)
      else changeSet.invalidated(name)
    }
    return entity
  }

  async function trackedUpdate(id: string, write: () => Promise<unknown>) {
    // Read first, so a move between groups invalidates the list it left as
    // well as the one it joined. Without the before-state a reparented record
    // silently lingers in its old parent until something else refetches.
    const before = await impl.get(id)
    // Taken before the write: a store that hands back the same object it
    // then updates in place would otherwise report no move at all.
    const left = before ? collectionsOf(before) : []
    const entity = await write()
    changeSet.updated(
      { type: resourceType, id: keyOf(entity) },
      entity,
      versionOf(resourceType, entity),
    )

    const joined = collectionsOf(entity)
    const ref = { type: resourceType, id: keyOf(entity) }
    for (const name of new Set([...left, ...joined])) {
      if (left.includes(name) === joined.includes(name)) continue
      if (!mergeable(name)) changeSet.invalidated(name)
      else if (joined.includes(name)) changeSet.joined(name, ref)
      else changeSet.left(name, ref)
    }
    return entity
  }

  async function trackedDelete(id: string, write: () => Promise<void>) {
    // Same reason: a delete has to invalidate the groups it was in, and only
    // the entity knows which those are.
    const before = await impl.get(id)
    await write()
    changeSet.deleted({ type: resourceType, id })
    // Without the before-state nothing says which lists it was in, so the
    // base list is read again rather than told something unverified.
    for (const name of before ? collectionsOf(before) : [collection]) {
      if (before && mergeable(name)) changeSet.left(name, { type: resourceType, id })
      else changeSet.invalidated(name)
    }
  }
}
