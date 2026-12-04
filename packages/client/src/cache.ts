import type { CollectionEntryWire, ResourceRefWire, ResourceVersion } from '@praxem/protocol'

/**
 * Normalized entity store (brief §10).
 *
 * Two invariants hold everything else up:
 *
 *  1. For every resource identity the cache holds at most one canonical
 *     snapshot, and only a strictly newer server version may replace it.
 *     Collections never own resource data; they only reference it.
 *  2. Every canonical change invalidates AND notifies every derived view that
 *     depends on it. Dropping a memoised array is not enough on its own —
 *     nothing re-reads a view whose listeners never fired.
 */
export type EntityKey = string

/**
 * Length-prefixed rather than `type:id`, because `foo:bar` + `baz` and `foo` +
 * `bar:baz` produce the same naive key, and two resources sharing one cache
 * entry is the worst failure this store can have.
 */
export function entityKey(ref: ResourceRefWire): EntityKey {
  return `${ref.type.length}:${ref.type}:${ref.id}`
}

export interface EntityRecord<T = unknown> {
  ref: ResourceRefWire
  value: T
  version: ResourceVersion | undefined
  /**
   * The server said to stop trusting this, and a fresh read has not landed yet.
   *
   * The value stays: dropping it would send whatever renders it back to a
   * loading state, and a spinner where correct-a-second-ago data used to be is
   * a worse answer than the data with a caveat. Consumers show what they have
   * and re-read behind it.
   */
  stale?: true
}

export interface CollectionState {
  /** Entity keys in order, or undefined while the collection is unresolved. */
  refs: EntityKey[] | undefined
  /** Set when the server said membership may have changed (brief §10). */
  stale: boolean
  /**
   * Bumped on every invalidation. A refetch captures it before starting and
   * discards its own result if it moved, so a response that left before an
   * invalidation cannot mark the collection fresh after it.
   */
  revision: number
  /**
   * Where the next page starts, for a paginated collection. Absent when there
   * is no further page, or the collection is not paginated.
   */
  nextCursor?: string
}

/** How a read's membership combines with what the collection already holds. */
export interface CollectionWrite {
  /**
   * `replace` (the default) makes this read the whole membership. `append`
   * adds it after what is there, skipping identities already present — the
   * next page of a cursor-paginated list, which may overlap the previous one
   * when something was inserted between the two reads.
   */
  mode?: 'replace' | 'append'
  /** Where the page after this one starts; absent when this was the last. */
  nextCursor?: string | undefined
}

/** One pending operation's prediction for one entity. */
type OverlayEntry = { kind: 'value'; value: unknown } | { kind: 'deleted' }

/**
 * What an optimistic operation may predict, written against the current view.
 *
 * Updates and removals of records the cache already holds. Not creation: a
 * record made up on the client needs an identity the server would have to
 * adopt, and renaming a temporary one later reaches entity keys, collection
 * membership, subscriptions and every pending operation that named it.
 */
export interface OverlayBuilder {
  /**
   * Predict this record's next value from what is shown now. Does nothing
   * when the cache holds no such record.
   */
  update(ref: ResourceRefWire, next: (current: unknown) => unknown): void
  /** Predict that this record is gone: it disappears from reads and lists. */
  remove(ref: ResourceRefWire): void
}

/** Shared instance: an unresolved collection must not be a new object per read. */
const UNRESOLVED: CollectionState = { refs: undefined, stale: true, revision: 0 }

/** One canonical write, whatever transport it arrived on. */
export type Projection =
  | { ref: ResourceRefWire; value: unknown; version?: ResourceVersion }
  | { ref: ResourceRefWire; deleted: true; version?: ResourceVersion }

type Listener = () => void

export class NormalizedCache {
  private readonly entities = new Map<EntityKey, EntityRecord>()
  /**
   * Deleted identities with the version they died at, so a slow update that
   * predates the delete cannot resurrect an entity while a genuinely newer one
   * still can.
   */
  private readonly tombstones = new Map<EntityKey, ResourceVersion | undefined>()
  private readonly collections = new Map<string, CollectionState>()
  /**
   * Which collections reference each entity. Without it every update walks
   * every collection times every ref it holds; with it an update costs what it
   * actually affects.
   */
  private readonly dependents = new Map<EntityKey, Set<string>>()
  /** Resolved collections, cached so `useSyncExternalStore` sees stable arrays. */
  private readonly resolved = new Map<string, unknown[]>()
  private readonly entityListeners = new Map<EntityKey, Set<Listener>>()
  private readonly collectionListeners = new Map<string, Set<Listener>>()
  private generation = 0
  /**
   * Pending optimistic operations, in the order they began. Each holds its
   * predictions apart from the canonical records, so acknowledging or
   * rejecting one is removing it — never reversing a write that was made.
   */
  private readonly overlays = new Map<string, Map<EntityKey, OverlayEntry>>()

  // -------------------------------------------------------------------------
  // The one door
  // -------------------------------------------------------------------------

  /**
   * Apply canonical server state. HTTP envelopes, socket frames and hydration
   * all arrive here, which is what keeps ordering and notification identical
   * regardless of how the data reached the client.
   */
  applyProjection(projection: Projection): void {
    const key = entityKey(projection.ref)

    if ('deleted' in projection) {
      this.tombstones.set(key, projection.version ?? this.entities.get(key)?.version)
      if (!this.entities.delete(key)) return
      this.afterChange(key, { membershipChanged: true })
      return
    }

    if (this.tombstones.has(key)) {
      // An unknown death version means this write cannot be proven newer.
      if (!isNewer(projection.version, this.tombstones.get(key))) return
      this.tombstones.delete(key)
    }

    const current = this.entities.get(key)
    let version = projection.version
    if (current) {
      if (current.version !== undefined && projection.version === undefined) {
        // An unversioned value cannot be ordered against a versioned one. Taking
        // it would also erase the version, after which any straggler wins — so
        // it is refused, unless the record is stale and owed exactly this read.
        // Then the old version stays as a floor: a read issued after the record
        // was at version v cannot describe anything older than v.
        if (!current.stale) return
        version = current.version
      } else if (!isNewer(projection.version, current.version)) {
        const comparable = projection.version !== undefined && current.version !== undefined
        // A stale record accepts its own version again: a failed mutation rolls
        // back, so the read that repairs it legitimately returns the version it
        // already had, and refusing that would leave it stale forever.
        const repairs = current.stale === true && projection.version === current.version
        // Comparable and not newer: a duplicate or a straggler, either way stale.
        if (comparable && !repairs) return
        // Not comparable: fall back to identity, so unversioned resources keep
        // last-write-wins without re-rendering on an identical payload.
        if (!comparable && !current.stale && Object.is(current.value, projection.value)) return
      }
    }

    // A canonical value ends any doubt about this record, so `stale` is simply
    // absent from the new one.
    this.entities.set(key, { ref: projection.ref, value: projection.value, version })
    this.afterChange(key, { membershipChanged: current === undefined })
  }

  /** Convenience over `applyProjection`, for a value that arrived on its own. */
  writeEntity(ref: ResourceRefWire, value: unknown, version?: ResourceVersion): void {
    this.applyProjection({ ref, value, ...(version !== undefined ? { version } : {}) })
  }

  deleteEntity(ref: ResourceRefWire, version?: ResourceVersion): void {
    this.applyProjection({ ref, deleted: true, ...(version !== undefined ? { version } : {}) })
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  getEntity<T>(ref: ResourceRefWire): T | undefined {
    return this.viewOf(entityKey(ref)) as T | undefined
  }

  /** Whether what `getEntity` shows for this record is a prediction. */
  isOptimistic(ref: ResourceRefWire): boolean {
    const key = entityKey(ref)
    for (const overlay of this.overlays.values()) if (overlay.has(key)) return true
    return false
  }

  /** The version currently held, if the resource carries one. */
  /**
   * Mark this entity as no longer trustworthy, without throwing it away.
   *
   * Not a tombstone: the record may be perfectly alive, and a tombstone would
   * make every later update look stale and be refused. Not a deletion either —
   * that would send whatever renders it back to a loading state, and losing
   * correct-a-second-ago data to show a spinner is the wrong trade.
   *
   * So the value stays and is flagged. Readers show it, ask again behind it,
   * and the next canonical value clears the flag. A new record object is stored
   * rather than the flag being set in place, because `useSyncExternalStore`
   * compares snapshots by identity and would otherwise never hear about it.
   */
  invalidateEntity(ref: ResourceRefWire): void {
    const key = entityKey(ref)
    const current = this.entities.get(key)
    if (!current || current.stale) return

    this.entities.set(key, { ...current, stale: true })
    this.afterChange(key, { membershipChanged: false })
  }

  /** Whether this record is showing while a fresh read is owed. */
  isStale(ref: ResourceRefWire): boolean {
    return this.entities.get(entityKey(ref))?.stale === true
  }

  versionOf(ref: ResourceRefWire): ResourceVersion | undefined {
    return this.entities.get(entityKey(ref))?.version
  }

  getCollection(name: string): CollectionState {
    return this.collections.get(name) ?? UNRESOLVED
  }

  /**
   * Resolve a collection's references into entities. The same array instance is
   * returned until something it references changes.
   */
  readCollection<T>(name: string): T[] | undefined {
    const cached = this.resolved.get(name)
    if (cached) return cached as T[]

    const state = this.collections.get(name)
    if (!state?.refs) return undefined

    const entities: unknown[] = []
    for (const key of state.refs) {
      const value = this.viewOf(key)
      if (value !== undefined) entities.push(value)
    }
    this.resolved.set(name, entities)
    return entities as T[]
  }

  // -------------------------------------------------------------------------
  // Collections
  // -------------------------------------------------------------------------

  /** Membership plus the entities themselves, from a canonical read. */
  writeCollection(
    name: string,
    type: string,
    entities: unknown[],
    keyOf: (entity: unknown) => string,
    write: CollectionWrite = {},
  ): void {
    this.writeCollectionRefs(
      name,
      entities.map((entity) => ({ type, id: keyOf(entity) })),
      entities,
      write,
    )
  }

  /** Membership from refs the server already identified. */
  writeCollectionRefs(
    name: string,
    refs: ResourceRefWire[],
    values?: unknown[],
    write: CollectionWrite = {},
  ): void {
    // Entities first, through the one door, so a snapshot cannot undo a newer
    // live update and every dependent view is notified exactly once.
    values?.forEach((value, index) => {
      const ref = refs[index]
      if (ref) this.writeEntity(ref, value)
    })

    const previous = this.collections.get(name)
    const incoming = refs.map(entityKey)
    const held = write.mode === 'append' ? previous?.refs : undefined
    const present = new Set(held)
    const keys = held ? [...held, ...incoming.filter((key) => !present.has(key))] : incoming

    this.collections.set(name, {
      refs: keys,
      stale: false,
      revision: previous?.revision ?? 0,
      ...(write.nextCursor === undefined ? {} : { nextCursor: write.nextCursor }),
    })
    this.reindex(name, previous?.refs, keys)
    this.resolved.delete(name)
    this.notify(this.collectionListeners.get(name))
  }

  /**
   * Apply who joined and left a list, when the server could say exactly.
   *
   * The records land first, through the one door, so a version older than one
   * already held is refused exactly as any projection would be. Membership is
   * only edited where an edit is the truth: a list not yet read gets the
   * entries from its first read; a list already owed a read, or one with an
   * unread further page that a new entry might belong after, is read again
   * instead of guessed at. Otherwise entries are appended and leavers removed.
   *
   * The revision moves either way, so a read that left before this change
   * cannot land after it and put the old membership back.
   */
  mergeCollection(name: string, added: CollectionEntryWire[], removed: ResourceRefWire[]): void {
    for (const entry of added) {
      this.applyProjection({
        ref: entry.resource,
        value: entry.data,
        ...(entry.version !== undefined ? { version: entry.version } : {}),
      })
    }

    const state = this.collections.get(name)
    if (!state?.refs) return
    if (state.stale || (added.length > 0 && state.nextCursor !== undefined)) {
      this.invalidateCollection(name)
      return
    }

    const leaving = new Set(removed.map(entityKey))
    const kept = state.refs.filter((key) => !leaving.has(key))
    const present = new Set(kept)
    const joining = added
      .map((entry) => entityKey(entry.resource))
      .filter((key) => !present.has(key))
    const keys = [...kept, ...joining]

    this.collections.set(name, { ...state, refs: keys, revision: state.revision + 1 })
    this.reindex(name, state.refs, keys)
    this.resolved.delete(name)
    this.notify(this.collectionListeners.get(name))
  }

  /**
   * Drop a record this client may no longer see, without a tombstone: it was
   * not deleted, and if access returns, the next read must be able to show it.
   */
  forgetEntity(ref: ResourceRefWire): void {
    const key = entityKey(ref)
    if (!this.entities.delete(key)) return
    this.afterChange(key, { membershipChanged: true })
  }

  /** Drop a list this client may no longer see, back to unread. */
  forgetCollection(name: string): void {
    const previous = this.collections.get(name)
    if (!previous) return
    this.collections.set(name, { refs: undefined, stale: false, revision: previous.revision + 1 })
    this.reindex(name, previous.refs, [])
    this.resolved.delete(name)
    this.notify(this.collectionListeners.get(name))
  }

  /**
   * v1 does not try to maintain arbitrary filtered membership (brief §22):
   * mark stale and let the consumer answer with a canonical read.
   */
  invalidateCollection(name: string): void {
    const current = this.getCollection(name)
    this.collections.set(name, { ...current, stale: true, revision: current.revision + 1 })
    this.notify(this.collectionListeners.get(name))
  }

  /** Capture before a refetch, compare when it returns. */
  revisionOf(name: string): number {
    return this.getCollection(name).revision
  }

  // -------------------------------------------------------------------------
  // Optimistic overlays
  // -------------------------------------------------------------------------

  /**
   * Show a prediction for operation `id` until it is removed.
   *
   * Canonical records are untouched: projections keep landing underneath,
   * versions keep guarding them, and the prediction is drawn on top. A record
   * a later overlay also predicts shows the later one.
   */
  applyOverlay(id: string, build: (overlay: OverlayBuilder) => void): void {
    if (this.overlays.has(id))
      throw new Error(`An optimistic operation "${id}" is already pending.`)
    const entries = new Map<EntityKey, OverlayEntry>()
    // Registered before building, so a prediction reads its own earlier ones.
    this.overlays.set(id, entries)

    build({
      update: (ref, next) => {
        const key = entityKey(ref)
        const current = this.viewOf(key)
        if (current === undefined) return
        entries.set(key, { kind: 'value', value: next(current) })
      },
      remove: (ref) => {
        entries.set(entityKey(ref), { kind: 'deleted' })
      },
    })

    if (entries.size === 0) {
      this.overlays.delete(id)
      return
    }
    for (const key of entries.keys()) this.afterChange(key, { membershipChanged: false })
  }

  /**
   * Stop showing operation `id`'s prediction — because the server answered,
   * and its answer is now canonical, or because it refused.
   */
  removeOverlay(id: string): void {
    const entries = this.overlays.get(id)
    if (!entries) return
    this.overlays.delete(id)
    for (const key of entries.keys()) this.afterChange(key, { membershipChanged: false })
  }

  /** The record as a reader sees it: canonical, then each pending prediction in order. */
  private viewOf(key: EntityKey): unknown {
    let value = this.entities.get(key)?.value
    for (const overlay of this.overlays.values()) {
      const entry = overlay.get(key)
      if (!entry) continue
      value = entry.kind === 'deleted' ? undefined : entry.value
    }
    return value
  }

  // -------------------------------------------------------------------------
  // Whole-cache operations
  // -------------------------------------------------------------------------

  /**
   * Which generation of the cache this is. `reset` advances it.
   *
   * A read captures it when it leaves and gives up on its result if it moved.
   * Per-collection revisions cannot do this: they start again from nothing
   * after a reset, so a read that left under the previous principal would
   * find the revision it expected and write the previous tenant's records into
   * the new cache.
   */
  get epoch(): number {
    return this.generation
  }

  /**
   * Forget everything: entities, tombstones, collections.
   *
   * For a change of principal — signing out, switching organization — where
   * nothing held so far may be shown again. Every watcher is notified, so what
   * was on screen goes to its unloaded state rather than lingering.
   */
  reset(): void {
    this.generation += 1
    const predicted = [...this.overlays.values()].flatMap((entries) => [...entries.keys()])
    const entityKeys = [...this.entities.keys(), ...this.tombstones.keys(), ...predicted]
    const collectionNames = [...this.collections.keys()]

    this.entities.clear()
    this.tombstones.clear()
    this.overlays.clear()
    this.collections.clear()
    this.dependents.clear()
    this.resolved.clear()

    for (const key of entityKeys) this.notify(this.entityListeners.get(key))
    for (const name of collectionNames) this.notify(this.collectionListeners.get(name))
  }

  /**
   * Stop trusting everything, without throwing any of it away.
   *
   * For a reconnect: projections published while the socket was down never
   * arrived, so every record and membership may be behind. Each is kept on
   * screen and marked stale, and whatever is still being watched reads again.
   */
  invalidateAll(): void {
    for (const [key, record] of this.entities) {
      if (record.stale) continue
      this.entities.set(key, { ...record, stale: true })
      this.notify(this.entityListeners.get(key))
    }
    for (const name of this.collections.keys()) this.invalidateCollection(name)
  }

  // -------------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------------

  onEntity(ref: ResourceRefWire, listener: Listener): () => void {
    return this.subscribe(this.entityListeners, entityKey(ref), listener)
  }

  onCollection(name: string, listener: Listener): () => void {
    return this.subscribe(this.collectionListeners, name, listener)
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Everything that must happen when one entity changes: drop the memoised
   * arrays that included it, notify every derived view that depends on it, and
   * notify its own watchers.
   */
  private afterChange(key: EntityKey, options: { membershipChanged: boolean }): void {
    for (const name of this.dependents.get(key) ?? []) {
      this.resolved.delete(name)
      // An entity appearing or disappearing may change what belongs in a
      // filtered collection, and the client cannot decide that for itself.
      if (options.membershipChanged) {
        const current = this.getCollection(name)
        this.collections.set(name, { ...current, stale: true, revision: current.revision + 1 })
      }
      this.notify(this.collectionListeners.get(name))
    }

    this.notify(this.entityListeners.get(key))
  }

  /** Keep the reverse index in step with a collection's membership. */
  private reindex(name: string, before: EntityKey[] | undefined, after: EntityKey[]): void {
    for (const key of before ?? []) this.dependents.get(key)?.delete(name)

    for (const key of after) {
      const set = this.dependents.get(key) ?? new Set<string>()
      set.add(name)
      this.dependents.set(key, set)
    }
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
 * against a versioned entry cannot be ordered, so it counts as not newer.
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
