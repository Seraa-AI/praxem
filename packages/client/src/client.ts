import type { ActionInputOf, ActionOutputOf, App, ResourceEntity, TopicScheme } from '@noda/core'
import { defaultTopicScheme } from '@noda/core'
import type { OutboundMessage, ServerFrame } from '@noda/protocol'
import { NormalizedCache } from './cache'
import { applyThreadEvent, emptyThreadState, type ThreadState } from './thread-state'
import { TopicManager, type HttpTransport, type RealtimeStatus, type RealtimeTransport } from './transport'

type AppTypes<A> = A extends App<any> ? A['_types'] : never
type ActionsOf<A> = AppTypes<A>['actions']
type ResourcesOf<A> = AppTypes<A>['resources']

/** `client.actions['todos.create']({ title })`, fully inferred from the app type. */
export type ActionCallers<A> = {
  [K in keyof ActionsOf<A>]: (
    input: ActionInputOf<ActionsOf<A>[K]>,
    options?: { signal?: AbortSignal },
  ) => Promise<ActionOutputOf<ActionsOf<A>[K]>>
}

export interface ClientOptions {
  http: HttpTransport
  realtime?: RealtimeTransport
  /** Must match the runtime's scheme; both default to the same one. */
  topics?: TopicScheme
}

export interface ResourceHandle<T> {
  get(): T | undefined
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
}

export interface CollectionSource<T> {
  /** Resource type whose entities the collection holds. */
  type: string
  /** Action that returns the canonical list. */
  action: string
  input?: unknown
  keyOf?: (entity: T) => string
}

export class Client<A extends App<any>> {
  readonly cache = new NormalizedCache()
  readonly actions: ActionCallers<A>
  private readonly topics: TopicScheme
  private readonly topicManager: TopicManager | undefined
  private readonly threads = new Map<string, ThreadState>()
  private readonly threadListeners = new Map<string, Set<(state: ThreadState) => void>>()
  private readonly collectionSources = new Map<string, CollectionSource<any>>()

  constructor(private readonly options: ClientOptions) {
    this.topics = options.topics ?? defaultTopicScheme
    this.actions = new Proxy({} as ActionCallers<A>, {
      get: (_target, actionId: string) => (input: unknown, callOptions?: { signal?: AbortSignal }) =>
        this.options.http.call(actionId, input, callOptions),
    })

    if (options.realtime) {
      this.topicManager = new TopicManager(options.realtime)
      options.realtime.onFrame((frame) => this.applyFrame(frame))
      options.realtime.onStatus((status) => {
        // A fresh socket has no memberships; restore them from the last cursors.
        if (status === 'open') this.topicManager?.rejoinAll()
      })
    }
  }

  get status(): RealtimeStatus {
    return this.options.realtime?.status ?? 'idle'
  }

  connect(): void {
    this.options.realtime?.connect()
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
    this.collectionSources.set(name, source)

    const refetch = async (): Promise<T[]> => {
      const data = (await this.options.http.call(source.action, source.input)) as T[]
      const keyOf = source.keyOf ?? ((entity: T) => String((entity as Record<string, unknown>)['id']))
      this.cache.writeCollection(name, source.type, data, (entity) => keyOf(entity as T))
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
        this.options.realtime?.send({ t: 'thread.send', threadId, message })
      },
      stop: () => {
        this.options.realtime?.send({ t: 'thread.stop', threadId })
      },
    }
  }

  /** Route one server frame into the cache or a thread view. */
  private applyFrame(frame: ServerFrame): void {
    switch (frame.t) {
      case 'resource.updated':
        this.cache.writeEntity(frame.resource, frame.data)
        break
      case 'resource.deleted':
        this.cache.deleteEntity(frame.resource)
        break
      case 'collection.invalidated':
        this.cache.invalidateCollection(frame.collection)
        break
      case 'thread.event': {
        const current = this.threads.get(frame.threadId) ?? emptyThreadState()
        const next = applyThreadEvent(current, frame.event, frame.cursor)
        if (next === current) break
        this.threads.set(frame.threadId, next)
        this.topicManager?.rememberCursor(this.topics.thread(frame.threadId), frame.cursor)
        for (const listener of this.threadListeners.get(frame.threadId) ?? []) listener(next)
        break
      }
      case 'topic.ready':
        if (frame.cursor) this.topicManager?.rememberCursor(frame.topic, frame.cursor)
        break
      case 'error':
        // Surfaced through status/consumer logging; the socket stays usable.
        break
    }
  }
}

export function createClient<A extends App<any>>(options: ClientOptions): Client<A> {
  return new Client<A>(options)
}
