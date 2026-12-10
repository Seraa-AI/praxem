import type { ReadDependency } from '@praxem/core'
import type { Topic } from '@praxem/protocol'
import type { ActionResponse, TopicManager } from './transport'

/** What a live read holds: its last result, or why it has none. */
export interface ReadState<T> {
  data: T | undefined
  error: unknown
  /** No result yet, or the principal changed and it is being read again. */
  loading: boolean
}

/** A read action's result, kept current while subscribed. See `Client.read`. */
export interface ReadHandle<T> {
  /** The same object until something changes, so a renderer can compare by identity. */
  get(): ReadState<T>
  /**
   * Reads now, and again whenever something the read declared in `dependsOn`
   * changes, for as long as anyone is subscribed.
   */
  subscribe(listener: (state: ReadState<T>) => void): () => void
  /** Read again now: after a change this page made that the server can't announce. */
  refetch(): Promise<void>
}

export interface LiveReadsOptions {
  call(actionId: string, input: unknown): Promise<ActionResponse>
  /** Applies what a response carries besides its data: changes and resources. */
  apply(response: ActionResponse): void
  /** Moves on `reset`; a response read under another principal is discarded. */
  epoch(): number
  /** Absent without a socket: reads then happen once and on `refetch`. */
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

const LOADING: ReadState<never> = { data: undefined, error: undefined, loading: true }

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

  handle<T>(actionId: string, input: unknown): ReadHandle<T> {
    const key = `${actionId}\u0000${JSON.stringify(input ?? null)}`
    // Typed by the caller, which knows the action's output; held untyped here.
    const typed = (state: ReadState<unknown>): ReadState<T> => state as ReadState<T>
    return {
      get: () => typed(this.entries.get(key)?.state ?? LOADING),
      subscribe: (listener) => {
        const entry = this.entries.get(key) ?? this.open(key, actionId, input)
        const each = (state: ReadState<unknown>) => listener(typed(state))
        entry.listeners.add(each)
        if (entry.listeners.size === 1) void this.run(entry)
        return () => {
          entry.listeners.delete(each)
          if (entry.listeners.size === 0) this.close(entry)
        }
      },
      refetch: () => {
        const entry = this.entries.get(key)
        return entry ? this.run(entry) : Promise.resolve()
      },
    }
  }

  /** Something a read may depend on changed: run each read that does. */
  changed(route: string): void {
    for (const entry of this.routes.get(route) ?? []) void this.run(entry)
  }

  /** The socket came back: whatever changed while it was down was never announced. */
  rerunAll(): void {
    for (const entry of this.entries.values()) void this.run(entry)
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
   * At most one read in flight per entry. A change during it asks for one
   * more after it, however many changes there were, so a burst of writes
   * costs two reads at most rather than one each.
   */
  private run(entry: Entry): Promise<void> {
    if (entry.running) {
      entry.again = true
      return entry.running
    }
    const running = (async () => {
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
      if (this.isCurrent(entry, epoch)) this.set(entry, { ...entry.state, error, loading: false })
      return
    }
    if (!this.isCurrent(entry, epoch)) return

    this.options.apply(response)
    const joining = this.follow(entry, response.depends ?? [])
    this.set(entry, { data: response.data, error: undefined, loading: false })

    // Joined only now, after the server read: a change in between was
    // announced to nobody this client was listening as. Once the join is
    // acknowledged, one more read sees it.
    if (joining.length > 0) {
      await Promise.all(joining)
      entry.again = true
    }
  }

  /**
   * Join what the read now depends on and leave what it no longer does. A
   * dependency can change between reads when it is a function of the input.
   * Returns the joins still being acknowledged.
   */
  private follow(entry: Entry, depends: readonly ReadDependency[]): Array<Promise<void>> {
    const topics = this.options.topics
    if (!topics) return []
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
    const joining: Array<Promise<void>> = []
    for (const [topic, route] of wanted) {
      if (entry.joined.has(topic)) continue
      entry.joined.set(topic, { route, leave: topics.join(topic) })
      const routed = this.routes.get(route) ?? new Set()
      routed.add(entry)
      this.routes.set(route, routed)
      // Undefined when another read or list already holds the topic: then it
      // was live before this read, and nothing was missed.
      const acknowledged = topics.whenJoined(topic)
      if (acknowledged) joining.push(acknowledged)
    }
    return joining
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
