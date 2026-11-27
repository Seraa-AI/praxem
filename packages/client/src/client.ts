import type {
  ResourceEnvelope,
  ResourceListInput,
  WireChange,
  ActionInputOf,
  ActionOutputOf,
  App,
  PartRecord,
  ResourceEntity,
  StandardSchemaV1,
  TopicScheme,
} from '@noda/core'
import { spreadIf } from '@noda/core'
import { defaultTopicScheme, validate } from '@noda/core'
import { ActionCallError } from './transport'
import type {
  MessagePartWire,
  OutboundMessage,
  OutboundPart,
  ResourceRefWire,
  ResourceVersion,
  ServerFrame,
  ThreadEvent,
  WireError,
} from '@noda/protocol'
import { NormalizedCache } from './cache'
import {
  addPendingMessage,
  applyThreadEvent,
  applyThreadStatus,
  emptyThreadState,
  type ThreadState,
} from './thread-state'
import {
  TopicManager,
  type HttpTransport,
  type RealtimeStatus,
  type RealtimeTransport,
} from './transport'

type AppTypes<A> = A extends App<any> ? A['_types'] : never
type ActionsOf<A> = AppTypes<A>['actions']
type ResourcesOf<A> = AppTypes<A>['resources']

/** One typed call, whichever way it was reached. */
export type ActionCaller<Action> = (
  input: ActionInputOf<Action>,
  options?: { signal?: AbortSignal },
) => Promise<ActionOutputOf<Action>>

/** `client.actions['todos.create']({ title })` — useful when the id is a variable. */
export type FlatActionCallers<A> = {
  [K in keyof ActionsOf<A>]: ActionCaller<ActionsOf<A>[K]>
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
      ActionsOf<A>[`${Plugin}.${Key}` & keyof ActionsOf<A>]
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
  /** Called when a frame fails validation or the server reports an error. */
  onError?: (error: Error) => void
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
  /** Refetch over HTTP — v1 answers invalidation with a canonical read (§10). */
  refetch(): Promise<T[]>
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
}

export class Client<A extends App<any>> {
  readonly cache = new NormalizedCache()
  readonly actions: ActionCallers<A>
  private readonly topics: TopicScheme
  private readonly topicManager: TopicManager | undefined
  private readonly threads = new Map<string, ThreadState>()
  private readonly threadListeners = new Map<string, Set<(state: ThreadState) => void>>()
  private localMessages = 0
  private readonly eventListeners = new Map<
    string,
    Set<(event: ThreadEvent, cursor: string) => void>
  >()

  private readonly collectionReads = new Map<string, Promise<unknown[]>>()

  constructor(private readonly options: ClientOptions) {
    this.topics = options.topics ?? defaultTopicScheme
    this.actions = this.actionProxy()

    if (options.realtime) {
      this.topicManager = new TopicManager(options.realtime)
      options.realtime.onFrame((frame) => this.applyFrame(frame))
      options.realtime.onStatus((status) => {
        // A fresh socket has no memberships; restore them from the last cursors.
        if (status === 'open') this.topicManager?.rejoinAll()
      })
    }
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

  private actionProxy(prefix = ''): ActionCallers<A> {
    return new Proxy({} as ActionCallers<A>, {
      get: (_target, property: string) => {
        const id = prefix ? `${prefix}.${property}` : property
        if (!id.includes('.')) return this.actionProxy(id)

        return async (
          input: unknown,
          callOptions?: { signal?: AbortSignal; requestKey?: string },
        ) => {
          try {
            const response = await this.options.http.call(id, input, {
              ...callOptions,
              // One per call unless the caller names one. A generated key gives
              // the invocation an attempt to be fenced by; a caller-supplied one
              // additionally makes a retry safe, because it says "this is the
              // same intent I sent before" — which only the caller can know.
              requestKey: callOptions?.requestKey ?? this.newRequestKey(),
            })
            this.applyChanges(response.changes)
            this.applyResources(response.resources)
            return response.data
          } catch (error) {
            // A failed mutation says what it touched. Whatever this client holds
            // for those was formed against a state that may have been rolled
            // back, and it cannot tell which — so it stops trusting them rather
            // than guessing, and reads again.
            if (error instanceof ActionCallError && error.invalidate) {
              this.repair(error.invalidate)
            }
            throw error
          }
        }
      },
    })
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
      const result = await this.options.http.discover(type, 'list', input, options)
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
      const result = await this.options.http.discover(type, 'resolve', { ids }, options)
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
    // mounting the same list send one request, not one each.
    const refetch = (): Promise<T[]> => {
      const inFlight = this.collectionReads.get(name)
      if (inFlight) return inFlight as Promise<T[]>
      const request = read().finally(() => {
        if (this.collectionReads.get(name) === request) this.collectionReads.delete(name)
      })
      this.collectionReads.set(name, request)
      return request
    }

    const read = async (): Promise<T[]> => {
      // Captured before the request leaves: if an invalidation lands while it
      // is in flight, this response describes a membership that is already
      // known to be out of date and must not mark the collection fresh.
      const startedAt = this.cache.revisionOf(name)
      const response = await this.options.http.call(source.action, source.input)
      this.applyChanges(response.changes)
      const data = response.data as T[]

      // Envelopes already carry identity and version, so an action that
      // declares `returns` needs no `type` or `keyOf` from the caller.
      const envelopes = response.resources ?? []
      // Entities are canonical regardless — a stale membership does not make
      // the records it named wrong — so they are normalized either way.
      this.applyResources(envelopes)

      if (this.cache.revisionOf(name) !== startedAt) return data

      if (envelopes.length > 0 && !source.type) {
        this.cache.writeCollectionRefs(
          name,
          envelopes.map((envelope) => ({ type: envelope.type, id: envelope.id })),
        )
        return data
      }

      const keyOf =
        source.keyOf ?? ((entity: T) => String((entity as Record<string, unknown>)['id']))
      this.cache.writeCollection(name, source.type ?? '', data, (entity) => keyOf(entity as T))
      return data
    }

    return {
      get: () => this.cache.readCollection<T>(name),
      isStale: () => this.cache.getCollection(name).stale,
      refetch,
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
        break
      case 'thread.event': {
        void this.applyThreadFrame(frame.threadId, frame.event, frame.cursor)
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
        // `expired` means this client's position no longer exists in the log,
        // so whatever it holds is a fragment of unknown shape. Discarding and
        // rebuilding from the replay is the only honest response — appending
        // would leave a thread that looks complete and is not.
        const threadId = this.topics.threadIdOf?.(frame.topic)
        if (frame.resume === 'expired' && threadId) {
          this.setThreadState(threadId, emptyThreadState())
        }
        if (frame.cursor) this.topicManager?.rememberCursor(frame.topic, frame.cursor)
        break
      }
      case 'error':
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
