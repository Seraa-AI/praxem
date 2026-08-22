import type { ResourceRefWire } from '@noda/protocol'

/**
 * Apollo-style normalized entity cache (brief §10). Resources have stable
 * type + id identity, so one canonical copy is stored per entity and
 * collections hold references rather than copies.
 */
export type EntityKey = `${string}:${string}`

export function entityKey(ref: ResourceRefWire): EntityKey {
  return `${ref.type}:${ref.id}`
}

export interface CollectionState {
  /** Entity keys in order, or undefined while the collection is unresolved. */
  refs: EntityKey[] | undefined
  /** Set when the server said membership may have changed (brief §10). */
  stale: boolean
}

type Listener = () => void

export class NormalizedCache {
  private readonly entities = new Map<EntityKey, unknown>()
  /**
   * Resolved collections, cached by name. `useSyncExternalStore` compares
   * snapshots by identity, so returning a freshly mapped array on every read
   * would re-render forever. Entries are dropped whenever anything they
   * reference changes.
   */
  private readonly resolved = new Map<string, unknown[]>()
  private readonly collections = new Map<string, CollectionState>()
  private readonly entityListeners = new Map<EntityKey, Set<Listener>>()
  private readonly collectionListeners = new Map<string, Set<Listener>>()

  getEntity<T>(ref: ResourceRefWire): T | undefined {
    return this.entities.get(entityKey(ref)) as T | undefined
  }

  /** Replace one canonical entity; every component reading it re-renders. */
  writeEntity(ref: ResourceRefWire, data: unknown): void {
    const key = entityKey(ref)
    if (Object.is(this.entities.get(key), data)) return
    this.entities.set(key, data)
    this.dropResolved(key)
    this.notify(this.entityListeners.get(key))
  }

  deleteEntity(ref: ResourceRefWire): void {
    const key = entityKey(ref)
    if (!this.entities.delete(key)) return
    this.dropResolved(key)
    this.notify(this.entityListeners.get(key))
    // Membership of any collection holding it is now questionable.
    for (const [name, state] of this.collections) {
      if (state.refs?.includes(key)) this.invalidateCollection(name)
    }
  }

  getCollection(name: string): CollectionState {
    return this.collections.get(name) ?? { refs: undefined, stale: true }
  }

  /**
   * Normalize an HTTP result into the cache: entities are stored canonically and
   * the collection keeps only their keys.
   */
  writeCollection(
    name: string,
    type: string,
    entities: unknown[],
    keyOf: (entity: unknown) => string,
  ): void {
    const refs: EntityKey[] = []
    for (const entity of entities) {
      const ref = { type, id: keyOf(entity) }
      this.entities.set(entityKey(ref), entity)
      refs.push(entityKey(ref))
    }
    this.collections.set(name, { refs, stale: false })
    this.resolved.delete(name)
    this.notify(this.collectionListeners.get(name))
    for (const key of refs) this.notify(this.entityListeners.get(key))
  }

  /**
   * v1 deliberately does not try to maintain arbitrary filtered membership
   * (brief §22): mark stale and let the consumer refetch over HTTP.
   */
  invalidateCollection(name: string): void {
    const current = this.getCollection(name)
    this.collections.set(name, { ...current, stale: true })
    this.notify(this.collectionListeners.get(name))
  }

  /**
   * Resolve a collection's references into entities. The same array instance is
   * returned until something it references changes, so React can compare it by
   * identity.
   */
  readCollection<T>(name: string): T[] | undefined {
    const cached = this.resolved.get(name)
    if (cached) return cached as T[]

    const state = this.collections.get(name)
    if (!state?.refs) return undefined

    const entities: unknown[] = []
    for (const key of state.refs) {
      const entity = this.entities.get(key)
      if (entity !== undefined) entities.push(entity)
    }
    this.resolved.set(name, entities)
    return entities as T[]
  }

  /** Forget any resolved array that included this entity. */
  private dropResolved(key: EntityKey): void {
    for (const [name, state] of this.collections) {
      if (state.refs?.includes(key)) this.resolved.delete(name)
    }
  }

  onEntity(ref: ResourceRefWire, listener: Listener): () => void {
    return this.subscribe(this.entityListeners, entityKey(ref), listener)
  }

  onCollection(name: string, listener: Listener): () => void {
    return this.subscribe(this.collectionListeners, name, listener)
  }

  private subscribe<K>(registry: Map<K, Set<Listener>>, key: K, listener: Listener): () => void {
    const set = registry.get(key) ?? new Set<Listener>()
    set.add(listener)
    registry.set(key, set)
    return () => {
      set.delete(listener)
      if (set.size === 0) registry.delete(key)
    }
  }

  private notify(listeners: Set<Listener> | undefined): void {
    if (!listeners) return
    for (const listener of [...listeners]) listener()
  }
}
