import { SerializationError, assertValue } from '@praxem/protocol'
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

/** What a store's own write hands back: the records it wrote, or nothing. */
export type WriteResult<Entity> = Entity | readonly Entity[] | null | void

/** A write of a store's own, beyond create, update and delete. */
export type StoreWrite<Entity> = (...args: never[]) => Promise<WriteResult<Entity>>

/** The store a store's own writes work through: the store itself, tracked. */
export type WritingStore<Impl, Entity> = Impl & {
  /**
   * Records this write changed that its result doesn't hand back, such as the
   * rows of a bulk update that returns a count.
   */
  changed(...records: Entity[]): void
  /** Records this write deleted without going through `delete`. */
  removed(...records: Entity[]): void
}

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
  /** The store's own writes, if it has any. See `ResourceStoreOptions.writes`. */
  writes?: OwnWrites | undefined
}

/** A store's own writes: their names, and how one call makes them. */
export interface OwnWrites {
  readonly names: readonly string[]
  make(store: WritingStore<ServedStore<unknown>, unknown>): Record<string, StoreWrite<unknown>>
}

/** How `resourceStore` binds a store to the resource it serves. */
export interface ResourceStoreOptions<
  S extends StandardSchemaV1,
  Entity,
  Impl = ResourceStore<Entity>,
  Writes = {},
> {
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
  /**
   * Writes of the store's own, beyond create, update and delete: an archive, a
   * bulk reprice, an import. Each hands back the records it wrote, and those
   * are published as changed. One whose result isn't those records, such as a
   * bulk update returning a count, names them with `changed` or `removed`.
   * What it writes through `create`, `update` and `delete` is tracked as
   * those always are.
   *
   * A record one hands back or names with `changed` invalidates every list
   * it is in, and one named with `removed` leaves them, as a delete does. Only
   * `update` and `delete` read a record first, so only they know which lists
   * it left.
   *
   * Every other method on the store is a read and isn't tracked.
   */
  // Method syntax, so the parameter is bivariant: a full store's
  // `WritingStore` must still fit the untyped one the writes are made with.
  // The `Record` checks results when explicit type arguments leave `Writes`
  // at `{}`.
  writes?(store: WritingStore<Impl, Entity>): Writes & Record<string, StoreWrite<Entity>>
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
  Writes extends Record<string, StoreWrite<T>> = {},
  // The implementation as written, so a class's methods beyond the five keep
  // their types.
  Impl extends object = {},
>(
  resourceType: string,
  impl: Impl & ResourceStore<T, Query, Create, Patch>,
  options: ResourceStoreOptions<S, T, Impl & ResourceStore<T, Query, Create, Patch>, Writes>,
): Impl & BoundResourceStore<T, Query, Create, Patch> & Writes
/**
 * A store that implements only some writes, such as a read-only view or an
 * append-only log, keeps exactly the methods it has.
 */
export function resourceStore<
  S extends StandardSchemaV1,
  Impl extends ServedStore<InferOut<S>>,
  Writes extends Record<string, StoreWrite<StoreEntity<Impl>>> = {},
>(
  resourceType: string,
  impl: Impl,
  options: ResourceStoreOptions<S, StoreEntity<Impl>, Impl, Writes>,
): Impl & Writes & BoundMarker
export function resourceStore(
  resourceType: string,
  impl: ServedStore<unknown>,
  options: ResourceStoreOptions<
    StandardSchemaV1,
    unknown,
    ServedStore<unknown>,
    Record<string, StoreWrite<unknown>>
  >,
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
  const store = storeView(impl, {})
  const make = options.writes
  if (!make) return Object.assign(store, { [BOUND]: bound })
  // Outside an action nothing is tracked, as for the store's other writes.
  const untracked: WritingStore<ServedStore<unknown>, unknown> = storeView(store, {
    changed() {},
    removed() {},
  })
  const writes = make(untracked)
  const names = Object.keys(writes)
  for (const name of names) {
    if (name in impl || CRUD.has(name)) {
      throw new Error(
        `The "${resourceType}" store can't name a write "${name}", the name of a store method.`,
      )
    }
  }
  bound.writes = { names, make }
  return Object.assign(store, writes, { [BOUND]: bound })
}

/** The record a store serves, as its `get` returns it. */
type StoreEntity<Impl extends ServedStore<unknown>> = NonNullable<Awaited<ReturnType<Impl['get']>>>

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

const CRUD = new Set(['get', 'list', 'create', 'update', 'delete'])

/** What one call of a store's own write has already published, by key. */
interface Seen {
  /** Each record as it was published, with the lists it was in then. */
  written: Map<string, { record: unknown; lists: readonly string[] }>
  removed: Set<string>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * A store with `members` of its own, reading everything else from `impl` when
 * it is used. Getters run on `impl` and methods are bound to it, so a class
 * keeps its private fields, and a method replaced later, such as a test's spy,
 * is the one called.
 */
function storeView<I extends object, M extends object>(impl: I, members: M): I & M {
  const store: I & M = Object.assign(Object.create(impl), members)
  // One bound function per method, so reading it twice gives the same one.
  const boundMethods = new WeakMap<object, unknown>()
  return new Proxy(store, {
    get(target, name) {
      if (Object.hasOwn(target, name)) return Reflect.get(target, name)
      const value: unknown = Reflect.get(impl, name)
      if (typeof value !== 'function' || !isMethod(impl, name)) return value
      if (!boundMethods.has(value)) boundMethods.set(value, value.bind(impl))
      return boundMethods.get(value)
    },
  })
}

/**
 * Whether `name` is a method of `impl`'s own, not a getter's result, a
 * constructor or one of Object's: only methods need `impl` as `this`, and
 * binding anything else would hand back a copy without its properties.
 */
function isMethod(impl: object, name: string | symbol): boolean {
  if (name === 'constructor') return false
  for (
    let layer: object | null = impl;
    layer && layer !== Object.prototype;
    layer = Object.getPrototypeOf(layer)
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(layer, name)
    if (descriptor) return typeof descriptor.value === 'function'
  }
  return false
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

  /**
   * Fold in changes committed elsewhere, as if made here: a later one replaces
   * an earlier one for the same record, as `updated` does.
   *
   * For an action with `transaction: false`, whose steps commit in their own
   * invocations and whose writes each commit alone, yet whose caller expects
   * one account of what it changed.
   */
  absorb(changes: readonly Change[]): void {
    for (const change of changes) {
      if (change.kind === 'updated') this.updated(change.ref, change.data, change.version)
      else if (change.kind === 'deleted') this.deleted(change.ref)
      else if (change.kind === 'invalidated') {
        this.resources.set(`${change.ref.type}:${change.ref.id}`, change)
        this.announce(change)
      } else if (!change.added && !change.removed) this.invalidated(change.collection)
      else {
        for (const entry of change.added ?? []) this.joined(change.collection, entry.ref)
        for (const ref of change.removed ?? []) this.left(change.collection, ref)
      }
    }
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

/**
 * Stores for an action that runs without a transaction (`transaction: false`):
 * each write runs alone, in a transaction `commit` opens for it, and reads go
 * to `stores` as they are.
 *
 * A write and the projection intent it produces must still commit together,
 * or a crash between them leaves a record nobody is told about. With no
 * transaction around the body, the only boundary that can hold them is one
 * per write, on a transactional outbox. `commit` opens it and runs the write
 * it is given against tracked stores bound to it, recording what they changed
 * before it commits.
 *
 * Only tracked writes are routed: an untracked store publishes nothing, so it
 * has no intent to keep atomic and is passed through.
 */
export function writesAlone(
  stores: StoreRecord,
  commit: (write: (tracked: StoreRecord) => Promise<unknown>) => Promise<unknown>,
): StoreRecord {
  const routed: StoreRecord = {}
  for (const [name, store] of Object.entries(stores)) {
    const bound = boundStoreOf(store)
    if (!bound) {
      routed[name] = store
      continue
    }
    const writeNames = new Set([
      ...(['create', 'update', 'delete'] as const).filter((write) => bound.impl[write]),
      ...(bound.writes?.names ?? []),
    ])
    routed[name] = new Proxy(store, {
      get(target, property, receiver) {
        if (typeof property !== 'string' || !writeNames.has(property)) {
          return Reflect.get(target, property, receiver)
        }
        return (...args: unknown[]) =>
          commit((tracked) => callWrite(tracked[name], name, property, args))
      },
    })
  }
  return routed
}

/**
 * Make one write on the store opened for its transaction: `store[method](...args)`.
 * Refused when that store lacks it, as one a factory builds differently per
 * transaction might.
 */
async function callWrite(
  store: object | undefined,
  name: string,
  method: string,
  args: unknown[],
): Promise<unknown> {
  const fn: unknown = store && Reflect.get(store, method)
  if (typeof fn !== 'function') {
    throw new Error(`Store "${name}" has no write "${method}" in this transaction.`)
  }
  const result: unknown = await Reflect.apply(fn, store, args)
  return result
}

function wrap(bound: BoundStore, changeSet: ChangeSet, versionOf: VersionLookup): ServedStore<any> {
  const { impl, resourceType, collection, collectionsOf, mergeable, key, writes } = bound
  const keyOf = (entity: unknown): string => String((entity as Record<string, unknown>)[key])
  const { create, update, delete: remove } = impl

  const tracked: ServedStore<unknown> = storeView(impl, trackedCrud(undefined))
  if (!writes) return tracked
  return Object.assign(
    tracked,
    Object.fromEntries(
      writes.names.map((name) => [
        name,
        (...args: never[]) => runOwnWrite(writes.make, name, args),
      ]),
    ),
  )

  /**
   * Only the writes the store implements: a read-only store wrapped with an
   * `update` that throws would compile at the call site and fail at runtime.
   * Each notes in `seen`, when given, the record it wrote, and is looked up on
   * `impl` when called, so a method replaced mid-action is the one called.
   */
  function trackedCrud(seen: Seen | undefined) {
    const mark = <E>(entity: E): E => {
      seen?.written.set(keyOf(entity), { record: entity, lists: collectionsOf(entity) })
      return entity
    }
    return {
      get: (id: string) => impl.get(id),
      list: (query?: never) => impl.list(query),
      ...(create && {
        create: (data: never) =>
          trackedCreate(() => (impl.create ?? create).call(impl, data)).then(mark),
      }),
      ...(update && {
        update: (id: string, patch: never) =>
          trackedUpdate(id, () => (impl.update ?? update).call(impl, id, patch)).then(mark),
      }),
      ...(remove && {
        delete: (id: string) =>
          trackedDelete(id, () => (impl.delete ?? remove).call(impl, id)).then(() => {
            seen?.removed.add(id)
          }),
      }),
    }
  }

  /** The store a write of the store's own works through, for one call. */
  function writingStore(seen: Seen): WritingStore<ServedStore<unknown>, unknown> {
    return storeView(impl, {
      ...trackedCrud(seen),
      changed: (...records: unknown[]) => {
        for (const record of records) {
          seen.written.set(requiredKeyOf(record), { record, lists: collectionsOf(record) })
          recordChanged(record)
        }
      },
      removed: (...records: unknown[]) => {
        for (const record of records) {
          seen.removed.add(requiredKeyOf(record))
          recordRemoved(record)
        }
      },
    })
  }

  async function runOwnWrite(make: OwnWrites['make'], name: string, args: never[]) {
    const seen: Seen = { written: new Map(), removed: new Set() }
    const method = make(writingStore(seen))[name]
    // The factory chose its writes differently this time.
    if (!method) throw new Error(`The "${resourceType}" store has no write "${name}".`)
    const result = await method(...args)
    const records: readonly unknown[] =
      result == null ? [] : Array.isArray(result) ? result : [result]
    for (const record of records) {
      const id = requiredKeyOf(record)
      if (seen.removed.has(id)) continue
      const earlier = seen.written.get(id)
      if (!earlier) {
        recordChanged(record)
        continue
      }
      // Written already this call, through `create`, `update` or `changed`:
      // publish what changed since, and the lists it moved between, which a
      // record changed in place shows only against those taken then.
      if (earlier.record !== record) publish(record)
      recordMoved(record, earlier.lists)
    }
    return result
  }

  /**
   * A record is published to every client showing it, so it must be a value
   * that can get there. Refused as the store hands it back, which fails the
   * action: the write rolls back with its transaction when the store takes
   * part in one, and stays, as any write followed by a failure does, when it
   * does not (`transaction: false`, or a store outside the runner's). A record
   * is checked as it is then; one changed in place afterwards is the store's
   * own business, and is checked again only if a later write returns it.
   */
  function assertRecord(entity: unknown) {
    try {
      assertValue(entity)
    } catch (error) {
      if (!(error instanceof SerializationError)) throw error
      throw new Error(`A "${resourceType}" record cannot be sent to clients. ${error.message}`, {
        cause: error,
      })
    }
  }

  /** A record's key, from a record a store's own write handed back or named. */
  function requiredKeyOf(entity: unknown): string {
    if (!isRecord(entity) || entity[key] == null) {
      throw new Error(
        `A "${resourceType}" store write handed back or named a record without its "${key}".`,
      )
    }
    return String(entity[key])
  }

  function publish(entity: unknown) {
    assertRecord(entity)
    changeSet.updated(
      { type: resourceType, id: keyOf(entity) },
      entity,
      versionOf(resourceType, entity),
    )
  }

  function recordChanged(entity: unknown) {
    publish(entity)
    // Which lists it joined or left is unknown without the record as it was.
    for (const name of collectionsOf(entity)) changeSet.invalidated(name)
  }

  /** The lists a record joined and left since it was in `left`. Call after `publish`. */
  function recordMoved(entity: unknown, left: readonly string[]) {
    const joined = collectionsOf(entity)
    const ref = { type: resourceType, id: keyOf(entity) }
    for (const name of new Set([...left, ...joined])) {
      if (left.includes(name) === joined.includes(name)) continue
      if (!mergeable(name)) changeSet.invalidated(name)
      else if (joined.includes(name)) changeSet.joined(name, ref)
      else changeSet.left(name, ref)
    }
  }

  function recordRemoved(entity: unknown) {
    const ref = { type: resourceType, id: keyOf(entity) }
    changeSet.deleted(ref)
    for (const name of collectionsOf(entity)) {
      if (mergeable(name)) changeSet.left(name, ref)
      else changeSet.invalidated(name)
    }
  }

  async function trackedCreate(write: () => Promise<unknown>) {
    const entity = await write()
    publish(entity)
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
    publish(entity)
    recordMoved(entity, left)
    return entity
  }

  async function trackedDelete(id: string, write: () => Promise<void>) {
    // Same reason: a delete has to invalidate the groups it was in, and only
    // the entity knows which those are.
    const before = await impl.get(id)
    await write()
    if (before) {
      recordRemoved(before)
    } else {
      // Without the before-state nothing says which lists it was in, so the
      // base list is read again rather than told something unverified.
      changeSet.deleted({ type: resourceType, id })
      changeSet.invalidated(collection)
    }
  }
}
