import type { ReadDependency } from '@praxem/core'
import { SerializationError, canonicalize } from '@praxem/protocol'
import type { Topic } from '@praxem/protocol'
import { ActionCallError } from './transport'
import type { ActionResponse, TopicManager } from './transport'

/** What a live read holds: its last result, or why it has none. */
export interface ReadState<T> {
  data: T | undefined
  error: unknown
  /** Nothing to show yet: no result, or the principal changed and it is being read again. */
  isLoading: boolean
  /** Showing a result while a fresh read is on its way. */
  isRefreshing: boolean
}

/** A read action's result, kept current while subscribed. See `Client.read`. */
export interface ReadHandle<T> {
  /** The same object until something changes, so a renderer can compare by identity. */
  get(): ReadState<T>
  /**
   * Reads now if nothing else is showing it, and again whenever something the
   * read declared in `dependsOn` changes, for as long as anyone is subscribed.
   */
  subscribe(listener: (state: ReadState<T>) => void): () => void
  /** Read again now. Does nothing unless something is subscribed. */
  refetch(): Promise<void>
}

export interface LiveReadsOptions {
  /** Must refuse anything but a read: a live read repeats its calls. */
  call(actionId: string, input: unknown): Promise<ActionResponse>
  /** Applies what a response carries besides its data: changes and resources. */
  apply(response: ActionResponse): void
  /** Moves on `reset`; a response read under another principal is discarded. */
  epoch(): number
  /** Absent without a socket: reads then run again on `refetch` and after this client's own writes. */
  topics: TopicManager | undefined
}

interface Entry {
  readonly key: string
  readonly actionId: string
  readonly input: unknown
  state: ReadState<unknown>
  readonly listeners: Set<(state: ReadState<unknown>) => void>
  /** Each topic this read joined, under the route its frames arrive by. */
  readonly joined: Map<Topic, { route: string; leave: () => void }>
  running: Promise<void> | undefined
  /** Something changed while a read was in flight: read once more after it. */
  again: boolean
}

const LOADING: ReadState<never> = {
  data: undefined,
  error: undefined,
  isLoading: true,
  isRefreshing: false,
}

/**
 * A read whose input could not be sent: its refusal is its error, and there is
 * nothing to share, join or read again, since every attempt would be refused.
 */
function refusedRead(error: ActionCallError): ReadHandle<unknown> {
  const state: ReadState<never> = { data: undefined, error, isLoading: false, isRefreshing: false }
  return {
    get: () => state,
    // Nothing will change: subscribing starts no read and is never called back.
    subscribe: () => () => {},
    refetch: () => Promise.resolve(),
  }
}

/**
 * Which read an action and input are: the key every subscriber to it shares,
 * whatever order the input's keys were written in, or why it can be no read.
 * An input outside the value model is refused here, before anything is sent,
 * as the server would refuse it; it never throws, so a renderer can ask.
 */
export function identifyRead(
  actionId: string,
  input: unknown,
): { key: string; refused?: undefined } | { key: string; refused: ActionCallError } {
  try {
    return { key: `${actionId}\u0000${canonicalize(input)}` }
  } catch (error) {
    if (!(error instanceof SerializationError)) throw error
    const refused = new ActionCallError(
      'validation_failed',
      `Input to "${actionId}": ${error.message}`,
      undefined,
      { retryable: false },
    )
    // Canonical text never starts with a space, so this names no real read.
    return { key: `${actionId}\u0000 ${error.message}`, refused }
  }
}

/** The key `Client.read` shares a read under; see `identifyRead`. Never throws. */
export function readKey(actionId: string, input: unknown): string {
  return identifyRead(actionId, input).key
}

/** How a frame names what changed, so it can find the reads that depend on it. */
export const typeRoute = (type: string) => `type\u0000${type}`
export const collectionRoute = (collection: string) => `collection\u0000${collection}`

/**
 * The reads a client keeps live. One entry per action and input, shared by
 * every subscriber to it, so two components showing one total send one read.
 */
export class LiveReads {
  private readonly entries = new Map<string, Entry>()
  private readonly routes = new Map<string, Set<Entry>>()

  constructor(private readonly options: LiveReadsOptions) {}

  /** Untyped: `Client.read` types it by the app, as `caller.actions` is typed. */
  handle(actionId: string, input: unknown): ReadHandle<unknown> {
    const { key, refused } = identifyRead(actionId, input)
    if (refused) return refusedRead(refused)
    return {
      get: () => this.entries.get(key)?.state ?? LOADING,
      subscribe: (listener) => {
        const entry = this.entries.get(key) ?? this.open(key, actionId, input)
        entry.listeners.add(listener)
        if (entry.listeners.size === 1) void this.run(entry)
        return () => {
          entry.listeners.delete(listener)
          if (entry.listeners.size === 0) this.close(entry)
        }
      },
      refetch: () => {
        const entry = this.entries.get(key)
        return entry ? this.run(entry) : Promise.resolve()
      },
    }
  }

  /**
   * The socket came back. A read that holds no topics, because its first read
   * failed or it depends on nothing yet, gets no acknowledgement to re-read
   * on, so it is read again here.
   */
  reopened(): void {
    for (const entry of this.entries.values()) {
      if (entry.joined.size === 0) void this.run(entry)
    }
  }

  /** Something a read may depend on changed: run each read that does. */
  changed(route: string): void {
    for (const entry of this.routes.get(route) ?? []) void this.run(entry)
  }

  /**
   * A join was acknowledged. Each read holding the topic was read before it
   * was listening there: on its first read, after a reconnect, after `reset`.
   * A change in that gap was announced to nobody here, so it reads once more.
   */
  joined(topic: Topic): void {
    for (const entry of this.entries.values()) {
      if (entry.joined.has(topic)) void this.run(entry)
    }
  }

  /**
   * The principal changed. Its results are dropped and read again as the new
   * one, and the topics are joined afresh: a type's topic names the
   * organization, which may not be the new principal's.
   */
  reset(): void {
    for (const entry of this.entries.values()) {
      this.leaveAll(entry)
      this.set(entry, LOADING)
      void this.run(entry)
    }
  }

  private open(key: string, actionId: string, input: unknown): Entry {
    const entry: Entry = {
      key,
      actionId,
      input,
      state: LOADING,
      listeners: new Set(),
      joined: new Map(),
      running: undefined,
      again: false,
    }
    this.entries.set(key, entry)
    return entry
  }

  private close(entry: Entry): void {
    this.leaveAll(entry)
    this.entries.delete(entry.key)
  }

  /**
   * At most one read in flight per entry. Changes during it ask for one more
   * read after it, however many there were, rather than one read each.
   */
  private run(entry: Entry): Promise<void> {
    if (entry.running) {
      entry.again = true
      return entry.running
    }
    const running = (async () => {
      // Started a microtask late, so triggers raised in one turn, such as a
      // response's changes or a reset, become one read. Frames from the socket
      // arrive one task each; those merge only while a read is in flight.
      await Promise.resolve()
      // Closed in that microtask, as React's StrictMode does: nobody to read for.
      if (!this.isOpen(entry)) return
      // Say a read is on its way, once: refreshing over a result that is
      // showing, loading when there is none, as after a failed first read.
      if (!entry.state.isLoading && !entry.state.isRefreshing) {
        const showing = entry.state.data !== undefined
        this.set(entry, { ...entry.state, isLoading: !showing, isRefreshing: showing })
      }
      do {
        entry.again = false
        await this.readOnce(entry)
      } while (entry.again && this.isOpen(entry))
    })().finally(() => {
      entry.running = undefined
    })
    entry.running = running
    return running
  }

  private async readOnce(entry: Entry): Promise<void> {
    const epoch = this.options.epoch()
    let response: ActionResponse
    try {
      response = await this.options.call(entry.actionId, entry.input)
    } catch (error) {
      if (this.isCurrent(entry, epoch)) {
        this.set(entry, { ...entry.state, error, isLoading: false, isRefreshing: false })
      }
      return
    }
    if (!this.isCurrent(entry, epoch)) return

    this.options.apply(response)
    this.follow(entry, response.depends ?? [])
    this.set(entry, {
      data: response.data,
      error: undefined,
      isLoading: false,
      isRefreshing: false,
    })
  }

  /**
   * Join what the read now depends on and leave what it no longer does. A
   * dependency can change between reads when it is a function of the input.
   * A new join's acknowledgement reads once more; see `joined`.
   */
  private follow(entry: Entry, depends: readonly ReadDependency[]): void {
    const topics = this.options.topics
    const wanted = new Map(
      depends.map((dependency) => [
        dependency.topic,
        'type' in dependency ? typeRoute(dependency.type) : collectionRoute(dependency.collection),
      ]),
    )
    for (const [topic, joined] of entry.joined) {
      if (wanted.has(topic)) continue
      this.leave(entry, topic, joined)
    }
    for (const [topic, route] of wanted) {
      if (entry.joined.has(topic)) continue
      // Already joined by a list or another read: no acknowledgement will come
      // for this read, and a change during its read may already have been
      // delivered before it was routed here. Read once more.
      if (topics?.topics.includes(topic)) entry.again = true
      // Routed even without a socket: this client's own writes still reach it.
      entry.joined.set(topic, { route, leave: topics?.join(topic) ?? (() => {}) })
      const routed = this.routes.get(route) ?? new Set()
      routed.add(entry)
      this.routes.set(route, routed)
    }
  }

  private leaveAll(entry: Entry): void {
    for (const [topic, joined] of entry.joined) this.leave(entry, topic, joined)
  }

  private leave(entry: Entry, topic: Topic, joined: { route: string; leave: () => void }): void {
    joined.leave()
    entry.joined.delete(topic)
    const routed = this.routes.get(joined.route)
    routed?.delete(entry)
    if (routed?.size === 0) this.routes.delete(joined.route)
  }

  private set(entry: Entry, state: ReadState<unknown>): void {
    entry.state = state
    for (const listener of [...entry.listeners]) listener(state)
  }

  private isOpen(entry: Entry): boolean {
    return this.entries.get(entry.key) === entry
  }

  /** Still wanted, and read as the principal it was asked for. */
  private isCurrent(entry: Entry, epoch: number): boolean {
    return this.isOpen(entry) && this.options.epoch() === epoch
  }
}
