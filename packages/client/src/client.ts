import type {
  ActionManifestEntry,
  ResourceEnvelope,
  ResourceListInput,
  WireChange,
  ActionInputOf,
  ActionOutputOf,
  App,
  ClientActionsOf,
  PartRecord,
  ResourceEntity,
  StandardSchemaV1,
  TopicScheme,
} from '@praxem/core'
import { spreadIf } from '@praxem/core'
import { defaultTopicScheme, validate } from '@praxem/core'
import { ActionCallError, ClientResetError } from './transport'
import type {
  MessagePartWire,
  OutboundMessage,
  OutboundPart,
  ResourceRefWire,
  ResourceVersion,
  ServerFrame,
  ThreadEvent,
  WireError,
} from '@praxem/protocol'
import { NormalizedCache } from './cache'
import {
  addPendingMessage,
  applyThreadEvent,
  applyThreadStatus,
  emptyThreadState,
  type ThreadState,
} from './thread-state'
import { collectionRoute, LiveReads, typeRoute, type ReadHandle } from './reads'
import {
  TopicManager,
  type HttpTransport,
  type RealtimeStatus,
  type RealtimeTransport,
} from './transport'

type AppTypes<A> = A extends App<any> ? A['_types'] : never
type ActionsOf<A> = ClientActionsOf<A>
type ResourcesOf<A> = AppTypes<A>['resources']

/**
 * What an optimistic prediction is written against: the records this client
 * shows right now, typed by resource.
 */
export interface OptimisticView<A> {
  /** Predict a record's next value from what is shown now. Ignored if the record is not cached. */
  update<Type extends keyof ResourcesOf<A> & string>(
    type: Type,
    id: string,
    next: (current: ResourceEntity<ResourcesOf<A>[Type]>) => ResourceEntity<ResourcesOf<A>[Type]>,
  ): void
  /** Predict that a record is gone: it disappears from reads and lists. */
  remove<Type extends keyof ResourcesOf<A> & string>(type: Type, id: string): void
}

export interface ActionCallOptions<A> {
  signal?: AbortSignal
  /**
   * Show the result before the server confirms it.
   *
   * Called once, before the request leaves, to describe what the action is
   * expected to do to records already in the cache. The prediction is drawn
   * over the canonical records rather than written into them, and removed
   * when the call settles: on success the server's own changes have landed by
   * then, so nothing flickers; on failure the view returns to what the server
   * last said.
   *
   * Domain code supplies it because only the domain knows what an action does;
   * the runtime never guesses.
   */
  optimistic?: (view: OptimisticView<A>) => void
  /**
   * This caller tells the person about a failure itself, so the client's
   * `onActionError` is not called for it. The call still throws.
   */
  handled?: boolean
}

/** What `.result()` resolves to: the output, or why there is none. */
export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: Error }

/** One typed call, whichever way it was reached. */
export interface ActionCaller<Action, A = unknown> {
  /** Resolves to the output; throws on failure, reported to `onActionError`. */
  (input: ActionInputOf<Action>, options?: ActionCallOptions<A>): Promise<ActionOutputOf<Action>>
  /**
   * The same call, resolving to `{ ok, data }` or `{ ok, error }` instead of
   * throwing. The caller has the error in hand, so it counts as handled:
   * `onActionError` is not called.
   */
  result(
    input: ActionInputOf<Action>,
    options?: Omit<ActionCallOptions<A>, 'handled'>,
  ): Promise<ActionResult<ActionOutputOf<Action>>>
}

/** `client.actions['todos.create']({ title })` — useful when the id is a variable. */
export type FlatActionCallers<A> = {
  [K in keyof ActionsOf<A>]: ActionCaller<ActionsOf<A>[K], A>
}

type PluginIdOf<K> = K extends `${infer Plugin}.${string}` ? Plugin : never
type ActionKeyOf<K, Plugin extends string> = K extends `${Plugin}.${infer Key}` ? Key : never

/**
 * `client.actions.todos.create({ title })` — the same calls, grouped by plugin.
 *
 * The flat map is what the app type actually holds, since ids are namespaced
 * strings; this splits them back apart on the way out so reading code says
 * `todos.create` once instead of quoting it.
 */
export type NestedActionCallers<A> = {
  [Plugin in PluginIdOf<keyof ActionsOf<A> & string>]: {
    [Key in ActionKeyOf<keyof ActionsOf<A> & string, Plugin>]: ActionCaller<
      ActionsOf<A>[`${Plugin}.${Key}` & keyof ActionsOf<A>],
      A
    >
  }
}

/** Both views of the same actions: nested for reading, flat for dispatching. */
export type ActionCallers<A> = FlatActionCallers<A> & NestedActionCallers<A>

export interface ClientOptions {
  http: HttpTransport
  realtime?: RealtimeTransport
  /** Must match the runtime's scheme; both default to the same one. */
  topics?: TopicScheme
  /**
   * Part schemas for validating inbound payloads (brief §26). Pass the app's
   * parts — schemas only, so no server code is pulled into the browser bundle.
   * Parts with no registered schema pass through untouched.
   */
  parts?: PartRecord
  /**
   * Resource schemas, by type. A projection must be a COMPLETE resource, and
   * this is what enforces it: a summary payload that happens to share an id —
   * a list returning `{ id, title }` where the record also has a description
   * and a status — is rejected rather than allowed to overwrite the full
   * record with a narrower one.
   *
   * Resources with no registered schema pass through unchecked.
   */
  resources?: Record<string, StandardSchemaV1>
  /**
   * Called when a frame fails validation or the server reports an error, and
   * when `onActionError` itself throws.
   */
  onError?: (error: Error) => void
  /**
   * Called once for every action call that fails, made through
   * `client.actions` or `useAction`: the one place to tell the person, in
   * place of a catch at every call site. Reads (`useRead`, collections) keep
   * their own `error` instead.
   *
   * Not called for a call made with `handled: true`, or through `.result()`,
   * where the caller has the error and words its own message; nor for one
   * its own `signal` aborted, or one a `reset` overtook. The call still throws
   * after it. A handler that throws is reported through `onError`.
   */
  onActionError?: (error: Error, call: { actionId: string; input: unknown }) => void
  /**
   * Whether a reconnect marks everything stale, so what is still being watched
   * reads again. Defaults to `true`: projections published while the socket
   * was down never arrived, and without this a list stays behind until
   * something else happens to touch it. Live reads (`read`) re-read on every
   * rejoin regardless: that is how they hear what they missed.
   */
  refetchOnReconnect?: boolean
}

export interface ResourceHandle<T> {
  get(): T | undefined
  /** Whether what `get` returns is showing while a fresh read is owed. */
  isStale(): boolean
  /** Joins the resource topic while subscribed, leaves on unsubscribe. */
  subscribe(listener: (value: T | undefined) => void): () => void
}

export interface CollectionHandle<T> {
  get(): T[] | undefined
  isStale(): boolean
  /**
   * Refetch over HTTP — v1 answers invalidation with a canonical read (§10).
   * For a paginated collection this reads the first page again and replaces
   * the membership: the cursors of later pages may no longer be valid once
   * membership has changed, so they are not replayed.
   */
  refetch(): Promise<T[]>
  /**
   * Read the next page and append it, skipping identities already present.
   * Does nothing when there is no further page. Paginated collections only.
   */
  fetchMore(): Promise<void>
  /** Whether a paginated collection has a page after the ones it holds. */
  hasMore(): boolean
  subscribe(listener: (value: T[] | undefined, stale: boolean) => void): () => void
}

export interface ThreadHandle {
  id: string
  state(): ThreadState
  subscribe(listener: (state: ThreadState) => void): () => void
  send(message: OutboundMessage): void
  stop(): void
  /** Web-standard view of the same events, for consumers that aren't React. */
  stream(): ReadableStream<ThreadEvent>
}

export interface CollectionSource<T> {
  /**
   * Resource type whose entities the collection holds. Unnecessary when the
   * action declares `returns` — the envelopes say what came back.
   */
  type?: string | undefined
  /** Action that returns the canonical list. */
  action: string
  input?: unknown | undefined
  keyOf?: ((entity: T) => string) | undefined
  /**
   * The action returns one page, `{ items, nextCursor? }`, and accepts a
   * `cursor` alongside `input`. The collection keeps the cursor for
   * `fetchMore`, and the items are its membership.
   */
  paginated?: boolean | undefined
}

/** One page of a paginated collection, as its action returns it. */
export interface CollectionPage<T> {
  items: T[]
  nextCursor?: string
}

export class Client<A extends App<any>> {
  readonly cache = new NormalizedCache()
  readonly actions: ActionCallers<A>
  private readonly topics: TopicScheme
  private readonly topicManager: TopicManager | undefined
  private readonly threads = new Map<string, ThreadState>()
  /**
   * Per thread, the work of applying its frames, chained so each lands in the
   * order it arrived. Part validation is asynchronous, so without this a part
   * could land after the delta that appends to it, and a `topic.ready` could
   * be acted on before the replay it ends.
   */
  private readonly threadWork = new Map<string, Promise<void>>()
  /**
   * Threads whose join is in flight, with the events replayed so far. On an
   * `expired` ready the thread is rebuilt from exactly these.
   */
  private readonly replaying = new Map<string, Array<{ event: ThreadEvent; cursor?: string }>>()
  private readonly threadListeners = new Map<string, Set<(state: ThreadState) => void>>()
  /** This principal's manifest, read once. Dropped by `reset`, with the principal. */
  private manifestRead: Promise<ActionManifestEntry[]> | undefined
  private manifestGeneration = 0
  private readonly manifestListeners = new Set<() => void>()
  private localMessages = 0
  private readonly eventListeners = new Map<
    string,
    Set<(event: ThreadEvent, cursor: string) => void>
  >()

  private readonly collectionReads = new Map<string, Promise<void>>()
  private readonly reads: LiveReads

  constructor(private readonly options: ClientOptions) {
    this.topics = options.topics ?? defaultTopicScheme
    this.actions = callerTree<A>((id, input, options) => this.callAction(id, input, options))

    if (options.realtime) {
      this.topicManager = new TopicManager(options.realtime, (topic) => {
        const threadId = this.topics.threadIdOf?.(topic)
        if (threadId) this.inOrder(threadId, () => void this.replaying.set(threadId, []))
      })
      options.realtime.onFrame((frame) => this.applyFrame(frame))
      let opened = false
      options.realtime.onStatus((status) => {
        // A join sent on a socket that went away will never be acknowledged.
        if (status === 'closed' || status === 'unauthorized' || status === 'incompatible') {
          this.topicManager?.settle()
        }
        if (status !== 'open') return
        // Anything published while the socket was down never arrived. The first
        // open has nothing to have missed; every later one might.
        if (opened && options.refetchOnReconnect !== false) this.cache.invalidateAll()
        if (opened) this.reads.reopened()
        opened = true
        // A fresh socket has no memberships; restore them from the last cursors.
        this.topicManager?.rejoinAll()
      })
    }
    this.reads = new LiveReads({
      call: (actionId, input) => this.options.http.call(actionId, input, { readOnly: true }),
      apply: (response) => {
        this.applyChanges(response.changes)
        this.applyResources(response.resources)
      },
      epoch: () => this.cache.epoch,
      topics: this.topicManager,
    })
  }

  /**
   * Both access shapes over one dispatcher, with no generated methods.
   *
   * Every action id is namespaced, so a property containing a dot is a full id
   * and a property without one is a plugin — which is all the runtime needs to
   * know to serve `actions['todos.create']` and `actions.todos.create` from the
   * same object.
   */
  /**
   * A fresh name for one intent.
   *
   * `crypto.randomUUID` where it exists — every browser this targets, and Node
   * since 19 — with a random fallback so a constrained runtime degrades to a
   * weaker key rather than sending none. A collision would look like a repeated
   * intent and replay the wrong outcome, which is why this is random rather
   * than a counter that resets when a tab reloads.
   */
  private newRequestKey(): string {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
    return `req_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
  }

  private async callAction(
    id: string,
    input: unknown,
    callOptions?: ActionCallOptions<A> & { requestKey?: string },
  ): Promise<unknown> {
    // Captured before the request leaves. A response that comes back after
    // `reset` describes the previous principal's data and is not applied, and
    // a failure after it is not the next principal's to hear about.
    const epoch = this.cache.epoch
    const { optimistic, handled, ...transportOptions } = callOptions ?? {}
    try {
      return await this.callActionUnreported(id, input, epoch, optimistic, transportOptions)
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error), { cause: error })
      // The person's to hear about, unless they said otherwise, aborted it, or
      // the principal it ran for has gone, whether it failed or came back late.
      const reportable =
        handled !== true &&
        transportOptions.signal?.aborted !== true &&
        this.cache.epoch === epoch &&
        !(failure instanceof ClientResetError)
      if (reportable && this.options.onActionError) {
        try {
          this.options.onActionError(failure, { actionId: id, input })
        } catch (thrown) {
          this.options.onError?.(thrown instanceof Error ? thrown : new Error(String(thrown)))
        }
      }
      throw failure
    }
  }

  private async callActionUnreported(
    id: string,
    input: unknown,
    epoch: number,
    optimistic: ActionCallOptions<A>['optimistic'],
    transportOptions: { signal?: AbortSignal; requestKey?: string },
  ): Promise<unknown> {
    const operation = optimistic ? this.predict(optimistic) : undefined
    try {
      const response = await this.options.http.call(id, input, {
        ...transportOptions,
        // One per call unless the caller names one. A generated key gives
        // the invocation an attempt to be fenced by; a caller-supplied one
        // additionally makes a retry safe, because it says "this is the
        // same intent I sent before" — which only the caller can know.
        requestKey: transportOptions.requestKey ?? this.newRequestKey(),
      })
      if (this.cache.epoch !== epoch) {
        if (operation) this.cache.removeOverlay(operation)
        throw new ClientResetError(`"${id}"`)
      }
      this.applyChanges(response.changes)
      this.applyResources(response.resources)
      this.rerunReadsAfter(response.changes)
      // After the canonical changes, so the record goes straight from the
      // prediction to the server's value without showing the old one.
      if (operation) this.cache.removeOverlay(operation)
      return response.data
    } catch (error) {
      if (operation) this.cache.removeOverlay(operation)
      // A failed mutation says what it touched. Whatever this client holds
      // for those was formed against a state that may have been rolled
      // back, and it cannot tell which — so it stops trusting them rather
      // than guessing, and reads again.
      if (error instanceof ActionCallError && error.invalidate && this.cache.epoch === epoch) {
        this.repair(error.invalidate)
        this.rerunReadsAfterFailure(error.invalidate)
      }
      throw error
    }
  }

  /** Draw a prediction over the cache; returns the operation that owns it. */
  private predict(optimistic: (view: OptimisticView<A>) => void): string {
    const operation = `op_${this.newRequestKey()}`
    this.cache.applyOverlay(operation, (overlay) =>
      optimistic({
        update: (type, id, next) => {
          type Entity = ResourceEntity<ResourcesOf<A>[typeof type]>
          const ref = { type, id }
          // Read through the cache's typed view, which already includes the
          // predictions made earlier in this call and by other pending ones.
          const current = this.cache.getEntity<Entity>(ref)
          if (current === undefined) return
          overlay.update(ref, () => next(current))
        },
        remove: (type, id) => overlay.remove({ type, id }),
      }),
    )
    return operation
  }

  get status(): RealtimeStatus {
    return this.options.realtime?.status ?? 'idle'
  }

  /** Watch the realtime connection. Returns an unsubscribe function. */
  onStatus(listener: (status: RealtimeStatus) => void): () => void {
    return this.options.realtime?.onStatus(listener) ?? (() => {})
  }

  connect(): void {
    this.options.realtime?.connect()
  }

  /**
   * Fold an action's reported changes into the cache. This is what keeps an
   * HTTP-only client correct: the same ChangeSet that drives socket projection
   * rides back on the response.
   */
  private applyChanges(changes: WireChange[] | undefined): void {
    for (const change of changes ?? []) {
      if (change.kind === 'updated') this.project(change.resource, change.data, change.version)
      else if (change.kind === 'deleted') this.cache.deleteEntity(change.resource, change.version)
      else if (change.kind === 'invalidated') this.cache.invalidateEntity(change.resource)
      else if (change.added || change.removed)
        this.cache.mergeCollection(change.collection, change.added ?? [], change.removed ?? [])
      else this.cache.invalidateCollection(change.collection)
    }
  }

  /**
   * Normalize the resources an action declared it returns. This is what makes a
   * read live: the entities land in the cache under their identities, so the
   * next `useResource` finds them and every later projection updates them.
   */
  /**
   * Stop trusting what a failed mutation touched.
   *
   * Dropping an entity rather than tombstoning it: the record may be perfectly
   * alive, and a tombstone would make every later update look stale and be
   * refused. Anything rendering it reads again through its own load path, and
   * the next canonical value is accepted whatever its version.
   */
  private repair(invalidate: NonNullable<WireError['invalidate']>): void {
    for (const resource of invalidate.resources) this.cache.invalidateEntity(resource)
    for (const collection of invalidate.collections) this.cache.invalidateCollection(collection)
  }

  private applyResources(resources: ResourceEnvelope[] | undefined): void {
    for (const envelope of resources ?? []) {
      this.project({ type: envelope.type, id: envelope.id }, envelope.data, envelope.version)
    }
  }

  /**
   * The client's half of the one door: validate, then apply.
   *
   * Validation is synchronous whenever the validator is, which every practical
   * one is, so ordering between two frames is preserved. A schema that returns
   * a promise falls back to an async apply, where the version guard is what
   * keeps the result correct.
   */
  private project(ref: ResourceRefWire, value: unknown, version?: ResourceVersion): void {
    const schema = this.options.resources?.[ref.type]
    const apply = (checked: unknown) =>
      this.cache.applyProjection({
        ref,
        value: checked,
        ...(version !== undefined ? { version } : {}),
      })

    if (!schema) {
      apply(value)
      return
    }

    const result = schema['~standard'].validate(value)

    if (result instanceof Promise) {
      void result.then((settled) => {
        if (settled.issues) return this.reportInvalid(ref, settled.issues)
        apply(settled.value)
      })
      return
    }

    if (result.issues) return this.reportInvalid(ref, result.issues)
    apply(result.value)
  }

  private reportInvalid(ref: ResourceRefWire, issues: readonly { message: string }[]): void {
    this.options.onError?.(
      new Error(
        `Dropped ${ref.type}:${ref.id} — not a complete ${ref.type}: ${issues
          .map((issue) => issue.message)
          .join('; ')}`,
      ),
    )
  }

  /**
   * Store an entity a read returned, for an action that declares no `returns`.
   * Prefer `returns` — this is the escape hatch, and the caller has to know the
   * resource type itself.
   */
  normalize<Type extends keyof ResourcesOf<A> & string>(
    type: Type,
    entity: ResourceEntity<ResourcesOf<A>[Type]>,
    options: { keyOf?: (entity: ResourceEntity<ResourcesOf<A>[Type]>) => string } = {},
  ): void {
    const id = options.keyOf
      ? options.keyOf(entity)
      : String((entity as Record<string, unknown>)['id'])
    this.cache.writeEntity({ type, id }, entity)
  }

  /**
   * Discovery. Results arrive as envelopes, so anything found is normalized by
   * identity on the way in — a mention popover gets live entities rather than
   * a detached copy it has to reconcile itself.
   */
  readonly resources = {
    list: async <Type extends keyof ResourcesOf<A> & string>(
      type: Type,
      input: ResourceListInput = {},
      options: { signal?: AbortSignal } = {},
    ): Promise<{
      items: ResourceEntity<ResourcesOf<A>[Type]>[]
      nextCursor?: string
    }> => {
      const epoch = this.cache.epoch
      const result = await this.options.http.discover(type, 'list', input, options)
      // As for an action's response: one that lands after `reset` is the
      // previous principal's, and reaches neither the cache nor the caller.
      if (this.cache.epoch !== epoch) throw new ClientResetError(`a ${type} list`)
      this.applyResources(result.resources)
      return {
        items: result.items as ResourceEntity<ResourcesOf<A>[Type]>[],
        ...spreadIf('nextCursor', result.nextCursor),
      }
    },

    resolve: async <Type extends keyof ResourcesOf<A> & string>(
      type: Type,
      ids: string[],
      options: { signal?: AbortSignal } = {},
    ): Promise<ResourceEntity<ResourcesOf<A>[Type]>[]> => {
      const epoch = this.cache.epoch
      const result = await this.options.http.discover(type, 'resolve', { ids }, options)
      if (this.cache.epoch !== epoch) throw new ClientResetError(`a ${type} resolve`)
      this.applyResources(result.resources)
      return result.items as ResourceEntity<ResourcesOf<A>[Type]>[]
    },
  }

  /** One canonical entity, live while subscribed. */
  resource<Type extends keyof ResourcesOf<A> & string>(
    type: Type,
    id: string,
  ): ResourceHandle<ResourceEntity<ResourcesOf<A>[Type]>> {
    type Entity = ResourceEntity<ResourcesOf<A>[Type]>
    const ref = { type, id }

    return {
      get: () => this.cache.getEntity<Entity>(ref),
      /**
       * Whether what `get` returns is owed a fresh read.
       *
       * True after a failed mutation touched this record: the value is still
       * shown, because losing correct-a-second-ago data to show a spinner is
       * the wrong trade, and a read is issued behind it.
       */
      isStale: () => this.cache.isStale(ref),
      subscribe: (listener) => {
        const leave = this.topicManager?.join(this.topics.resource(type, id))
        const off = this.cache.onEntity(ref, () => listener(this.cache.getEntity<Entity>(ref)))
        listener(this.cache.getEntity<Entity>(ref))
        return () => {
          off()
          leave?.()
        }
      },
    }
  }

  /**
   * A collection is a named membership set plus the read that resolves it.
   * Registering the source is what lets `collection.invalidated` refetch.
   */
  collection<T>(name: string, source: CollectionSource<T>): CollectionHandle<T> {
    // Every handle for one name shares its in-flight read: two components
    // mounting the same list send one request, not one each. Shared by page
    // too, so a refetch and a `fetchMore` racing each other are not merged.
    const shared = (key: string, run: () => Promise<void>): Promise<void> => {
      const inFlight = this.collectionReads.get(key)
      if (inFlight) return inFlight
      const request = run().finally(() => {
        if (this.collectionReads.get(key) === request) this.collectionReads.delete(key)
      })
      this.collectionReads.set(key, request)
      return request
    }

    const read = async (cursor: string | undefined): Promise<void> => {
      // Both captured before the request leaves. A revision that moved means
      // an invalidation landed while it was in flight, so this membership is
      // already known to be out of date. An epoch that moved means `reset`
      // happened, and nothing in this response belongs in the cache at all.
      // Subscribe, then read. A read that leaves before this list's join is
      // acknowledged can miss a change made after the server read it and
      // before the subscription started — and nothing would ever say so.
      const joining = this.topicManager?.whenJoined(this.topics.collection(name))
      if (joining) await joining
      const startedAt = this.cache.revisionOf(name)
      const epoch = this.cache.epoch
      const input = source.paginated ? withCursor(source.input, cursor) : source.input
      const response = await this.options.http.call(source.action, input)
      if (this.cache.epoch !== epoch) return

      this.applyChanges(response.changes)
      // Envelopes already carry identity and version, so an action that
      // declares `returns` needs no `type` or `keyOf` from the caller.
      const envelopes = response.resources ?? []
      // Entities are canonical regardless — a stale membership does not make
      // the records it named wrong — so they are normalized either way.
      this.applyResources(envelopes)

      if (this.cache.revisionOf(name) !== startedAt) return

      const page = source.paginated ? pageOf(source.action, response.data) : undefined
      const items = page ? page.items : response.data
      const write = {
        mode: cursor === undefined ? ('replace' as const) : ('append' as const),
        nextCursor: page?.nextCursor,
      }

      if (envelopes.length > 0 && !source.type) {
        this.cache.writeCollectionRefs(
          name,
          envelopes.map((envelope) => ({ type: envelope.type, id: envelope.id })),
          undefined,
          write,
        )
        return
      }

      if (!Array.isArray(items)) {
        throw new Error(
          `Collection "${name}": "${source.action}" returned ${typeof items}, not a list. ` +
            'Declare `returns` on the action, or pass `paginated: true` if it returns a page.',
        )
      }
      const keyOf =
        source.keyOf ?? ((entity: T) => String((entity as Record<string, unknown>)['id']))
      this.cache.writeCollection(
        name,
        source.type ?? '',
        items,
        (entity) => keyOf(entity as T),
        write,
      )
    }

    const refetch = async (): Promise<T[]> => {
      await shared(name, () => read(undefined))
      return this.cache.readCollection<T>(name) ?? []
    }

    const fetchMore = async (): Promise<void> => {
      if (!source.paginated) {
        throw new Error(`Collection "${name}" is not paginated; pass \`paginated: true\`.`)
      }
      const cursor = this.cache.getCollection(name).nextCursor
      if (cursor === undefined) return
      await shared(`${name}\u0000${cursor}`, () => read(cursor))
    }

    return {
      get: () => this.cache.readCollection<T>(name),
      isStale: () => this.cache.getCollection(name).stale,
      refetch,
      fetchMore,
      hasMore: () => this.cache.getCollection(name).nextCursor !== undefined,
      subscribe: (listener) => {
        const leave = this.topicManager?.join(this.topics.collection(name))
        const emit = () =>
          listener(this.cache.readCollection<T>(name), this.cache.getCollection(name).stale)
        const off = this.cache.onCollection(name, emit)
        emit()
        return () => {
          off()
          leave?.()
        }
      },
    }
  }

  /**
   * A read action's result, read again whenever something it declared in
   * `dependsOn` changes, for as long as anyone is subscribed: a total, a
   * balance, a list of alerts, which no record's topic would reach.
   *
   * ```ts
   * const totals = client.read('ledger.projectTotal', { projectId })
   * const stop = totals.subscribe(({ data }) => render(data))
   * ```
   *
   * For read actions only: a mutation passed here is refused by the server
   * before it runs.
   * Subscribers to the same action and input share one read. Changes that
   * arrive while a read is in flight cause one more read, not one each.
   */
  read<Id extends keyof ActionsOf<A> & string>(
    actionId: Id,
    input: ActionInputOf<ActionsOf<A>[Id]>,
  ): ReadHandle<ActionOutputOf<ActionsOf<A>[Id]>>
  read(actionId: string, input: unknown): ReadHandle<unknown> {
    return this.reads.handle(actionId, input)
  }

  /**
   * Forget everything this client knows, for a change of principal.
   *
   * Signing out or switching organization must not leave the previous
   * identity's records on screen, in a list that refetches into the new one,
   * or in a response that lands a moment later. So: the cache is emptied and
   * its epoch advanced, which makes every in-flight read discard its result;
   * thread state and resume cursors are dropped; and the socket reconnects,
   * because its session was authenticated as the previous principal. Topic
   * memberships still wanted are rejoined under the new one.
   *
   * Watchers are notified, so mounted views fall back to their loading state
   * and read again.
   */
  reset(): void {
    // What the previous principal could call says nothing about the next one.
    this.manifestRead = undefined
    this.manifestGeneration += 1
    for (const listener of [...this.manifestListeners]) listener()
    this.cache.reset()
    this.collectionReads.clear()
    this.reads.reset()
    this.topicManager?.forgetCursors()
    const threadIds = [...this.threads.keys()]
    this.threads.clear()
    this.replaying.clear()
    for (const threadId of threadIds) {
      for (const listener of this.threadListeners.get(threadId) ?? []) listener(emptyThreadState())
    }
    this.options.realtime?.reconnect?.()
  }

  /**
   * The actions this caller may invoke: the server's guards' answer, read once
   * per principal and shared by every caller until `reset`.
   *
   * For deciding what to show. It can go stale (a role changes, a share is
   * revoked) and the server decides again on every call, so a stale yes costs
   * a refused call, never one that should not have run.
   */
  manifest(): Promise<readonly ActionManifestEntry[]> {
    const transport = this.options.http
    if (!transport.manifest) {
      return Promise.reject(new Error('This HTTP transport cannot read the manifest.'))
    }
    if (this.manifestRead) return this.manifestRead

    const generation = this.manifestGeneration
    const read = transport.manifest()
    this.manifestRead = read
    // A failed read is not remembered, so the next ask tries again. Nor is
    // one that finishes after a `reset`: it describes the previous principal.
    read.catch(() => {
      if (this.manifestRead === read) this.manifestRead = undefined
    })
    return read.then((actions) => {
      if (generation !== this.manifestGeneration) return this.manifest()
      return actions
    })
  }

  /** Whether this caller may invoke the action, by the manifest. See `manifest`. */
  async can(actionId: keyof ActionsOf<A> & string): Promise<boolean> {
    return (await this.manifest()).some((action) => action.id === actionId)
  }

  /** Called when what `manifest` returns may have changed: after `reset`. */
  onManifestChange(listener: () => void): () => void {
    this.manifestListeners.add(listener)
    return () => void this.manifestListeners.delete(listener)
  }

  thread(threadId: string): ThreadHandle {
    return {
      id: threadId,
      state: () => this.threads.get(threadId) ?? emptyThreadState(),
      subscribe: (listener) => {
        const leave = this.topicManager?.join(this.topics.thread(threadId))
        const listeners = this.threadListeners.get(threadId) ?? new Set()
        listeners.add(listener)
        this.threadListeners.set(threadId, listeners)
        listener(this.threads.get(threadId) ?? emptyThreadState())
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0) this.threadListeners.delete(threadId)
          leave?.()
        }
      },
      send: (message) => {
        // Shown before the round trip. An input that clears into silence reads
        // as a dropped message, and a thread is the one surface where that
        // matters most — it is meant to be a record of what was asked.
        const clientId = message.clientId ?? `local_${++this.localMessages}`
        const current = this.threads.get(threadId) ?? emptyThreadState()

        this.setThreadState(
          threadId,
          addPendingMessage(current, clientId, message.parts.map(toPendingPart)),
        )

        this.options.realtime?.send({
          t: 'thread.send',
          threadId,
          message: { ...message, clientId },
        })
      },
      stop: () => {
        this.options.realtime?.send({ t: 'thread.stop', threadId })
      },
      stream: () => this.threadStream(threadId),
    }
  }

  /** Bridges the thread's live events into a ReadableStream (idea doc §23). */
  private threadStream(threadId: string): ReadableStream<ThreadEvent> {
    let unsubscribe: (() => void) | undefined
    return new ReadableStream<ThreadEvent>({
      start: (controller) => {
        const seen = new Set<string>()
        unsubscribe = this.onThreadEvent(threadId, (event, cursor) => {
          if (seen.has(cursor)) return
          seen.add(cursor)
          controller.enqueue(event)
        })
      },
      cancel: () => unsubscribe?.(),
    })
  }

  private onThreadEvent(
    threadId: string,
    listener: (event: ThreadEvent, cursor: string) => void,
  ): () => void {
    const listeners = this.eventListeners.get(threadId) ?? new Set()
    listeners.add(listener)
    this.eventListeners.set(threadId, listeners)
    const leave = this.topicManager?.join(this.topics.thread(threadId))
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.eventListeners.delete(threadId)
      leave?.()
    }
  }

  /**
   * Wire payloads are untrusted until validated against the part schema the app
   * declared (brief §26). An invalid part is dropped rather than rendered.
   */
  /** Drop whatever is held for a topic this client may no longer observe. */
  private forgetTopic(topic: string): void {
    const resource = this.topics.resourceOf?.(topic)
    if (resource) return this.cache.forgetEntity(resource)
    const collection = this.topics.collectionOf?.(topic)
    if (collection) return this.cache.forgetCollection(collection.name)
    const threadId = this.topics.threadIdOf?.(topic)
    if (threadId) this.inOrder(threadId, () => this.setThreadState(threadId, emptyThreadState()))
  }

  /** Run `work` after everything already queued for this thread. */
  private inOrder(threadId: string, work: () => void | Promise<void>): void {
    const previous = this.threadWork.get(threadId) ?? Promise.resolve()
    // Work queued before a `reset` belongs to the previous principal's session.
    const epoch = this.cache.epoch
    const next = previous
      .then(() => (this.cache.epoch === epoch ? work() : undefined))
      .catch((error: unknown) =>
        this.options.onError?.(error instanceof Error ? error : new Error(String(error))),
      )
    this.threadWork.set(threadId, next)
    void next.finally(() => {
      if (this.threadWork.get(threadId) === next) this.threadWork.delete(threadId)
    })
  }

  private async applyThreadFrame(
    threadId: string,
    event: ThreadEvent,
    cursor?: string,
  ): Promise<void> {
    let checked = event
    if (event.type === 'message.part') {
      const part = this.options.parts?.[event.part.name]
      if (part) {
        try {
          const data = await validate(part.schema, event.part.data)
          checked = { ...event, part: { ...event.part, data } }
        } catch (error) {
          this.options.onError?.(
            new Error(
              `Dropped part "${event.part.name}": ${error instanceof Error ? error.message : String(error)}`,
            ),
          )
          return
        }
      }
    }

    this.replaying.get(threadId)?.push({ event: checked, ...(cursor ? { cursor } : {}) })
    const current = this.threads.get(threadId) ?? emptyThreadState()
    const next = applyThreadEvent(current, checked, cursor)
    // Only a durable event advances what a reconnect resumes from.
    if (cursor !== undefined)
      this.topicManager?.rememberCursor(this.topics.thread(threadId), cursor)
    if (next === current) return
    this.threads.set(threadId, next)
    for (const listener of this.threadListeners.get(threadId) ?? []) listener(next)
    for (const listener of this.eventListeners.get(threadId) ?? []) listener(checked, cursor ?? '')
  }

  private setThreadState(threadId: string, state: ThreadState): void {
    this.threads.set(threadId, state)
    for (const listener of this.threadListeners.get(threadId) ?? []) listener(state)
  }

  /**
   * Without an open socket, nothing announces this client's own writes to
   * its live reads, so the response does. With one, the topics do, for every
   * tab.
   */
  private rerunReadsAfter(changes: WireChange[] | undefined): void {
    if (this.options.realtime?.status === 'open') return
    for (const change of changes ?? []) {
      this.reads.changed(
        change.kind === 'collection'
          ? collectionRoute(change.collection)
          : typeRoute(change.resource.type),
      )
    }
  }

  /** `rerunReadsAfter`, for a failed mutation's refs: its writes may have stayed. */
  private rerunReadsAfterFailure(invalidate: NonNullable<WireError['invalidate']>): void {
    this.rerunReadsAfter([
      ...invalidate.resources.map((resource): WireChange => ({ kind: 'invalidated', resource })),
      ...invalidate.collections.map((collection): WireChange => ({
        kind: 'collection',
        collection,
      })),
    ])
  }

  /** Route one server frame into the cache or a thread view. */
  private applyFrame(frame: ServerFrame): void {
    switch (frame.t) {
      case 'resource.invalidated':
        this.cache.invalidateEntity(frame.resource)
        break

      case 'resource.updated':
        this.project(frame.resource, frame.data, frame.version)
        break
      case 'resource.deleted':
        this.cache.deleteEntity(frame.resource, frame.version)
        break
      case 'collection.invalidated':
        this.cache.invalidateCollection(frame.collection)
        // A read depends on a whole collection, never one key of it.
        if (frame.key === undefined) this.reads.changed(collectionRoute(frame.collection))
        break
      case 'collection.changed':
        this.cache.mergeCollection(frame.collection, frame.added ?? [], frame.removed ?? [])
        if (frame.key === undefined) this.reads.changed(collectionRoute(frame.collection))
        break
      case 'type.changed':
        this.reads.changed(typeRoute(frame.type))
        break
      case 'thread.event': {
        this.inOrder(frame.threadId, () =>
          this.applyThreadFrame(frame.threadId, frame.event, frame.cursor),
        )
        return
      }
      case 'thread.status': {
        // Live state, never logged — so it is applied without touching the
        // cursor a reconnect resumes from.
        this.setThreadState(
          frame.threadId,
          applyThreadStatus(this.threads.get(frame.threadId) ?? emptyThreadState(), frame.status),
        )
        break
      }
      case 'topic.ready': {
        this.topicManager?.settle(frame.topic)
        this.reads.joined(frame.topic)
        // `expired` means this client's position no longer exists in the log,
        // so whatever it holds is a fragment of unknown shape. Discarding and
        // rebuilding from the replay is the only honest response — appending
        // would leave a thread that looks complete and is not.
        const threadId = this.topics.threadIdOf?.(frame.topic)
        const cursor = frame.cursor
        if (!threadId) {
          if (cursor) this.topicManager?.rememberCursor(frame.topic, cursor)
          break
        }
        // After the replay's events have landed, which arrived before this.
        this.inOrder(threadId, () => {
          const replayed = this.replaying.get(threadId)
          this.replaying.delete(threadId)
          if (frame.resume === 'expired') {
            // The replay is the whole history; what was held before it is
            // a fragment. Rebuilt from the replay, not emptied after it.
            let rebuilt = emptyThreadState()
            for (const entry of replayed ?? []) {
              rebuilt = applyThreadEvent(rebuilt, entry.event, entry.cursor)
            }
            this.setThreadState(threadId, rebuilt)
          }
          if (cursor) this.topicManager?.rememberCursor(frame.topic, cursor)
        })
        break
      }
      case 'error':
        // Access to a topic was refused or revoked: what this client holds
        // for it may be exactly what it must no longer show.
        if (frame.topic) this.topicManager?.settle(frame.topic)
        if (frame.topic && (frame.code === 'forbidden' || frame.code === 'unauthorized')) {
          this.forgetTopic(frame.topic)
        }
        // The socket stays usable; the consumer decides what to surface.
        this.options.onError?.(new Error(`${frame.code}: ${frame.message}`))
        break
    }
  }
}

export function createClient<A extends App<any>>(options: ClientOptions): Client<A> {
  return new Client<A>(options)
}

/** An outbound part as the sender's own view of it, before the server sees it. */
function toPendingPart(part: OutboundPart, index: number): MessagePartWire {
  const id = `local_part_${index}`
  if (part.type === 'text') return { id, name: 'text', data: { text: part.text } }
  if (part.type === 'resource') return { id, name: 'resource', data: part.resource }
  return { id, name: 'command', data: { action: part.action, input: part.input } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A paginated collection's input, with the cursor of the page to read. */
function withCursor(input: unknown, cursor: string | undefined): unknown {
  if (cursor === undefined) return input
  if (input === undefined) return { cursor }
  if (isRecord(input)) return { ...input, cursor }
  throw new Error('A paginated collection needs an object input, so a cursor can be added to it.')
}

/** The page a paginated action returned, checked rather than assumed. */
function pageOf(action: string, data: unknown): { items: unknown[]; nextCursor?: string } {
  if (!isRecord(data) || !Array.isArray(data['items'])) {
    throw new Error(
      `"${action}" is used as a paginated collection but did not return { items, nextCursor? }.`,
    )
  }
  const nextCursor = data['nextCursor']
  if (nextCursor !== undefined && nextCursor !== null && typeof nextCursor !== 'string') {
    throw new Error(`"${action}" returned a nextCursor that is not a string.`)
  }
  return typeof nextCursor === 'string'
    ? { items: data['items'], nextCursor }
    : { items: data['items'] }
}

/**
 * The tree behind `client.actions`: a plugin id read first gives the plugin's
 * actions, and a namespaced id gives the call.
 *
 * Built from property names as they are read, so the implementation can only
 * promise a record of callers. The public overload states what the app's
 * types promise, and TypeScript checks that the two agree, so nothing is
 * asserted.
 */
function callerTree<A>(
  call: (
    id: string,
    input: unknown,
    options?: ActionCallOptions<A> & { requestKey?: string },
  ) => Promise<unknown>,
): ActionCallers<A>
function callerTree<A>(
  call: (
    id: string,
    input: unknown,
    options?: ActionCallOptions<A> & { requestKey?: string },
  ) => Promise<unknown>,
  plugin?: string,
): Record<string, unknown>
function callerTree<A>(
  call: (
    id: string,
    input: unknown,
    options?: ActionCallOptions<A> & { requestKey?: string },
  ) => Promise<unknown>,
  plugin?: string,
): Record<string, unknown> {
  return new Proxy<Record<string, unknown>>(
    {},
    {
      get: (_target, property) => {
        // `then` would make a plugin's node look like a promise: awaiting it
        // called `plugin.then` as an action and never settled. Symbols are the
        // runtime asking about the object, not for an action.
        if (typeof property !== 'string' || property === 'then') return undefined
        const id = plugin ? `${plugin}.${property}` : property
        if (!id.includes('.')) return callerTree(call, id)
        return Object.assign(
          (input: unknown, options?: ActionCallOptions<A> & { requestKey?: string }) =>
            call(id, input, options),
          {
            result: async (
              input: unknown,
              options?: ActionCallOptions<A> & { requestKey?: string },
            ): Promise<ActionResult<unknown>> => {
              try {
                return { ok: true, data: await call(id, input, { ...options, handled: true }) }
              } catch (error) {
                return {
                  ok: false,
                  error: error instanceof Error ? error : new Error(String(error)),
                }
              }
            },
          },
        )
      },
    },
  )
}
