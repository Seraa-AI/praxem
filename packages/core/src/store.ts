import type { ResourceRef } from './resource'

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
  impl: ResourceStore<any, any, any, any>
}

export function resourceStore<T, Query, Create, Patch>(
  resourceType: string,
  impl: ResourceStore<T, Query, Create, Patch>,
  options: { collection?: string; key?: string } = {},
): ResourceStore<T, Query, Create, Patch> & { readonly [BOUND]: BoundStore } {
  const bound: BoundStore = {
    resourceType,
    key: options.key ?? 'id',
    collection: options.collection ?? `${resourceType}.list`,
    impl,
  }
  return Object.assign(Object.create(impl) as ResourceStore<T, Query, Create, Patch>, {
    [BOUND]: bound,
  })
}

export const BOUND = Symbol.for('noda.boundStore')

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
  const { impl, resourceType, collection, key } = bound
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
      changeSet.invalidated(collection)
      return entity
    },
    async update(id, patch) {
      const entity = await impl.update(id, patch)
      changeSet.updated(
        { type: resourceType, id: keyOf(entity) },
        entity,
        versionOf(resourceType, entity),
      )
      return entity
    },
    async delete(id) {
      await impl.delete(id)
      changeSet.deleted({ type: resourceType, id })
      changeSet.invalidated(collection)
    },
  }
}
