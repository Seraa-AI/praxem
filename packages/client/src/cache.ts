import type { ResourceRefWire, ResourceVersion } from '@noda/protocol'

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

interface EntityEntry {
  value: unknown
  version: ResourceVersion | undefined
}

export class NormalizedCache {
  private readonly entities = new Map<EntityKey, EntityEntry>()
  /**
   * Deleted identities, with the version at which they died. Kept so a slow
   * update that predates the delete cannot resurrect an entity; a genuinely
   * newer version still can.
   */
  private readonly tombstones = new Map<EntityKey, ResourceVersion | undefined>()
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
    return this.entities.get(entityKey(ref))?.value as T | undefined
  }

  /** The version currently held, if the resource carries one. */
  versionOf(ref: ResourceRefWire): ResourceVersion | undefined {
    return this.entities.get(entityKey(ref))?.version
  }

  /**
   * Replace one canonical entity, if the incoming write is newer.
   *
   * Both transports write here — an action response and a socket projection —
   * and they race. Without versions the loser is whichever arrives last, which
   * is how a slow HTTP response overwrites a newer live update. With versions
   * the rule is simply monotonic: older or equal is ignored.
   *
   * A resource that declares no version has no such protection and keeps
   * last-write-wins.
   */
  writeEntity(ref: ResourceRefWire, data: unknown, version?: ResourceVersion): void {
    const key = entityKey(ref)

    if (this.tombstones.has(key)) {
      const diedAt = this.tombstones.get(key)
      // Unknown death version means we cannot prove this write is newer.
      if (!isNewer(version, diedAt)) return
      this.tombstones.delete(key)
    }

    const current = this.entities.get(key)
    if (current) {
      if (!isNewer(version, current.version)) {
        // Identical payloads are common and harmless; a stale one is dropped.
        if (version !== undefined && current.version !== undefined) return
        if (Object.is(current.value, data)) return
      }
    }

    this.entities.set(key, { value: data, version })
    this.dropResolved(key)
    this.notify(this.entityListeners.get(key))
  }

  deleteEntity(ref: ResourceRefWire, version?: ResourceVersion): void {
    const key = entityKey(ref)
    this.tombstones.set(key, version ?? this.entities.get(key)?.version)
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
      // Through writeEntity, so a snapshot cannot undo a newer live update.
      this.writeEntity(ref, entity)
      refs.push(entityKey(ref))
    }
    this.collections.set(name, { refs, stale: false })
    this.resolved.delete(name)
    this.notify(this.collectionListeners.get(name))
    // Entity listeners were already notified by writeEntity, and only for the
    // entities that actually changed. Notifying again here would re-render
    // every row of a list on every refetch.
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

  /** Set membership from refs the server already identified. */
  writeCollectionRefs(name: string, refs: ResourceRefWire[]): void {
    this.collections.set(name, { refs: refs.map(entityKey), stale: false })
    this.resolved.delete(name)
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
      const entry = this.entities.get(key)
      if (entry !== undefined) entities.push(entry.value)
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

/**
 * Strictly newer, and only when both sides are comparable. An unversioned write
 * against a versioned entry cannot be ordered, so it is treated as not newer
 * and falls through to the identity check.
 */
function isNewer(
  incoming: ResourceVersion | undefined,
  current: ResourceVersion | undefined,
): boolean {
  if (incoming === undefined) return current === undefined
  if (current === undefined) return true
  if (typeof incoming === typeof current) return incoming > current
  return Number(incoming) > Number(current)
}
