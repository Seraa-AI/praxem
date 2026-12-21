'use client'

import type {
  ActionResult,
  Client,
  ReadState,
  CollectionSource,
  OptimisticView,
  RealtimeStatus,
  ThreadHandle,
} from '@praxem/client'
import { ClientResetError, emptyThreadState } from '@praxem/client'
import type {
  ActionInputOf,
  ActionOutputOf,
  App,
  ClientActionsOf,
  ResourceEntity,
} from '@praxem/core'
import { canonicalize } from '@praxem/protocol'
import type { OutboundMessage } from '@praxem/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { usePraxemClient } from './provider'
import { shallowEqual, useSelected, type Equality } from './select'

type AppTypes<A> = A extends App<any> ? A['_types'] : never
type ActionsOf<A> = ClientActionsOf<A>
type ResourcesOf<A> = AppTypes<A>['resources']

export interface UseResourceInput<A extends App<any>, Type extends keyof ResourcesOf<A> & string> {
  type: Type
  id: string | undefined
  /**
   * Read to run when the cache has no copy yet — opening a detail page directly
   * is the common case. Mutations self-populate the cache from the ChangeSet on
   * their response, but a read mutates nothing, so it has to say what it loaded.
   */
  load?: (client: Client<A>) => Promise<ResourceEntity<ResourcesOf<A>[Type]>>
  /**
   * Fetch through discovery when the cache has no copy, instead of naming a
   * read. Useful where the type is only known at runtime — a `resource` part in
   * a thread mentioning something this client never loaded — since
   * `resources.resolve` works for any resource that implements it.
   */
  resolve?: boolean
}

/**
 * Read part of a value, and render only when that part changes.
 *
 * A component showing a record's title has no reason to render when its status
 * moves. `select` picks what it reads; the component renders when the picked
 * value changes, judged by `equal` — shallow by default, so a selection like
 * `({ title, status })` or `items.filter(...)` is compared by its members, not
 * by the fresh container the selector built around them.
 */
export interface Selection<T, S> {
  select: (value: T) => S
  equal?: Equality<S>
}

/**
 * What a view needs to render a record honestly: the record, and which of the
 * four states it is in when there is none.
 */
export interface UseResourceResult<T> {
  data: T | undefined
  /** A read is on its way and there is nothing to show yet. */
  isLoading: boolean
  /**
   * A read finished and found nothing — deleted, never existed, or not this
   * caller's to see. Distinct from loading, which will end, and from an error,
   * which might go away on a retry.
   */
  isMissing: boolean
  /** The last read failed. Cleared by the next one that succeeds. */
  error: Error | undefined
  /** Showing a value the server said to stop trusting, while a fresh read is owed. */
  isStale: boolean
}

/**
 * One canonical entity, live, with loading, missing and failed told apart.
 * Because the cache is normalized by type + id, every component watching the
 * same resource sees the same object (brief §10).
 */
export function useResourceState<A extends App<any>, Type extends keyof ResourcesOf<A> & string>(
  input: UseResourceInput<A, Type>,
): UseResourceResult<ResourceEntity<ResourcesOf<A>[Type]>>
export function useResourceState<A extends App<any>, Type extends keyof ResourcesOf<A> & string, S>(
  input: UseResourceInput<A, Type> & Selection<ResourceEntity<ResourcesOf<A>[Type]>, S>,
): UseResourceResult<S>
export function useResourceState<A extends App<any>, Type extends keyof ResourcesOf<A> & string>(
  input: UseResourceInput<A, Type> &
    Partial<Selection<ResourceEntity<ResourcesOf<A>[Type]>, unknown>>,
): UseResourceResult<unknown> {
  return useResourceSelection<A, Type>(input)
}

/** The one implementation behind every typed and untyped resource hook. */
export function useResourceSelection<
  A extends App<any>,
  Type extends keyof ResourcesOf<A> & string,
>(
  input: UseResourceInput<A, Type> &
    Partial<Selection<ResourceEntity<ResourcesOf<A>[Type]>, unknown>>,
): UseResourceResult<unknown> {
  const client = usePraxemClient<A>()
  const { type, id, load, resolve } = input
  const handle = useMemo(() => (id ? client.resource(type, id) : undefined), [client, type, id])

  const subscribe = useCallback(
    (onChange: () => void) => (handle ? handle.subscribe(() => onChange()) : () => {}),
    [handle],
  )

  // What the component reads, re-rendering only when that changes.
  const pick = input.select
  const data = useSelected(
    subscribe,
    () => handle?.get(),
    (entity) => (entity === undefined ? undefined : pick ? pick(entity) : entity),
    input.equal ?? shallowEqual,
  )
  // Whether there is a record at all, which is what loading depends on. Kept
  // apart from the selection, so a selected field that is legitimately
  // undefined does not read as a missing record.
  const entity = useSyncExternalStore(
    subscribe,
    () => handle?.get() !== undefined,
    () => handle?.get() !== undefined,
  )

  // Separate from the value, because the value does not change when the server
  // says to stop trusting it — that is the whole point of keeping it on screen.
  const stale = useSyncExternalStore(
    subscribe,
    () => handle?.isStale() ?? false,
    () => false,
  )

  const [reading, setReading] = useState(false)
  const [missing, setMissing] = useState<string | undefined>(undefined)
  const [error, setError] = useState<Error | undefined>(undefined)
  // Bumped when a read is discarded by `client.reset()`, so the effect below
  // reads again as the new principal instead of waiting for nothing.
  const [readsDiscarded, setReadsDiscarded] = useState(0)

  const loadRef = useRef(load)
  loadRef.current = load
  const inFlight = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!id) return

    // Read when there is nothing, and again when what there is has been
    // disowned. The key distinguishes those two so a revalidation is not
    // suppressed by the first read having already happened.
    const needed = !entity || stale
    if (!needed) return

    const attempt = stale ? `${id}:revalidate` : id
    if (inFlight.current === attempt) return
    // A read already found nothing for this id; reading again would loop.
    if (!entity && missing === id) return

    const fetcher = loadRef.current
    if (!fetcher && !resolve) return

    inFlight.current = attempt
    setReading(true)
    const pending = fetcher
      ? fetcher(client).then((loaded) => client.normalize(type, loaded))
      : // Envelopes normalize on the way in, so nothing else is needed here.
        client.resources.resolve(type, [id]).then(() => undefined)

    // Cleared once the read settles, so the next invalidation of this record
    // reads again. Kept only if the record is still stale after a successful
    // read — the cache refused it — because retrying that would loop.
    void pending.then(
      () => {
        if (inFlight.current === attempt && !handle?.isStale()) inFlight.current = undefined
        setReading(false)
        setError(undefined)
        // Resolved, and the cache still has nothing: the server had nothing.
        setMissing(handle?.get() === undefined ? id : undefined)
      },
      (failure: unknown) => {
        inFlight.current = undefined
        setReading(false)
        // Not a failure: the answer belonged to the previous principal, and
        // the client threw it away. Ask again.
        if (failure instanceof ClientResetError) {
          setReadsDiscarded((count) => count + 1)
          return
        }
        setError(failure instanceof Error ? failure : new Error(String(failure)))
      },
    )
  }, [client, handle, type, id, entity, stale, resolve, missing, readsDiscarded])

  const isMissing = !entity && id !== undefined && missing === id
  return {
    data,
    isLoading: !entity && reading,
    isMissing,
    error,
    isStale: stale,
  }
}

/** One canonical entity, live. `useResourceState` for loading, missing and failed. */
export function useResource<A extends App<any>, Type extends keyof ResourcesOf<A> & string>(
  input: UseResourceInput<A, Type>,
): ResourceEntity<ResourcesOf<A>[Type]> | undefined
export function useResource<A extends App<any>, Type extends keyof ResourcesOf<A> & string, S>(
  input: UseResourceInput<A, Type> & Selection<ResourceEntity<ResourcesOf<A>[Type]>, S>,
): S | undefined
export function useResource<A extends App<any>, Type extends keyof ResourcesOf<A> & string>(
  input: UseResourceInput<A, Type> &
    Partial<Selection<ResourceEntity<ResourcesOf<A>[Type]>, unknown>>,
): unknown {
  return useResourceSelection<A, Type>(input).data
}

export interface UseCollectionResult<T> {
  data: T[] | undefined
  isStale: boolean
  /** Nothing to show yet: a read is on its way and the cache holds no list. */
  isLoading: boolean
  /**
   * Showing data while a fresh read is on its way. The same name, for the
   * same state, as `useRead`'s.
   *
   * The distinction that matters for rendering: `isLoading` is a blank slate
   * and deserves a skeleton, while this is correct-a-moment-ago
   * data being refreshed and deserves at most a quiet indicator. Sending a
   * populated list back to a spinner because the server said "read again" makes
   * the app feel worse for being more correct.
   */
  isRefreshing: boolean
  error: Error | undefined
  refetch: () => Promise<void>
  /** Read the next page and append it. Paginated collections only. */
  fetchMore: () => Promise<void>
  /** Whether a paginated collection has a page after the ones it holds. */
  hasMore: boolean
  /** A `fetchMore` is in flight. */
  isFetchingMore: boolean
}

/**
 * When a mounted collection reads from the server.
 *
 * - `cache-and-network` (default): show what the cache holds and read on mount.
 * - `cache-first`: read on mount only when the cache holds nothing for it.
 * - `cache-only`: never read; show what the cache holds, if anything.
 *
 * All three read again when the server invalidates the collection, except
 * `cache-only`, which never reads. There is no `network-only`: the cache is
 * canonical — what a read returns is what it stores — so showing the cache
 * while reading is already showing the network's last answer.
 */
export type FetchPolicy = 'cache-and-network' | 'cache-first' | 'cache-only'

export interface UseCollectionOptions {
  fetchPolicy?: FetchPolicy
  /**
   * `false` reads nothing, and watches nothing, until it turns `true`: for a
   * list whose source is not ready yet, such as one keyed by an id still
   * loading. Shows what the cache holds when it renders, and is never
   * `isLoading`. Put the id in the name as well as the source: the source is
   * taken when a name is first seen, so a source that changes under one name
   * is not read again.
   */
  enabled?: boolean
}

/** What `useRead` takes besides the action and its input. */
export interface UseReadOptions {
  /**
   * `false` reads nothing, and holds no read open, until it turns `true`:
   * for an input that is not ready yet. Returns no data and is never
   * `isLoading`.
   */
  enabled?: boolean
}

/** A read held back by `enabled: false`: nothing yet, and nothing on its way. */
const WAITING: ReadState<never> = {
  data: undefined,
  error: undefined,
  isLoading: false,
  isRefreshing: false,
}
const waitingStore = {
  subscribe: () => () => {},
  get: () => WAITING,
  refetch: async () => {},
}

/** A collection read through a selector: what it renders, not the whole list. */
export type UseSelectedCollectionResult<S> = Omit<UseCollectionResult<never>, 'data'> & {
  data: S | undefined
}

/**
 * A collection resolves over HTTP and refetches when the server says its
 * membership changed. No magical query dependency system in v1 (idea doc §38).
 */
export function useCollection<T>(
  name: string,
  source: CollectionSource<T>,
  options?: UseCollectionOptions,
): UseCollectionResult<T>
export function useCollection<T, S>(
  name: string,
  source: CollectionSource<T>,
  options: UseCollectionOptions & Selection<T[], S>,
): UseSelectedCollectionResult<S>
export function useCollection<T>(
  name: string,
  source: CollectionSource<T>,
  options: UseCollectionOptions & Partial<Selection<T[], unknown>> = {},
): UseSelectedCollectionResult<unknown> {
  return useCollectionSelection(name, source, options)
}

/** The one implementation behind every typed and untyped collection hook. */
export function useCollectionSelection<T>(
  name: string,
  source: CollectionSource<T>,
  options: UseCollectionOptions & Partial<Selection<T[], unknown>> = {},
): UseSelectedCollectionResult<unknown> {
  const client = usePraxemClient()
  const sourceRef = useRef(source)
  sourceRef.current = source
  // Held back: read nothing, as `cache-only` reads nothing.
  const enabled = options.enabled !== false
  const fetchPolicy = enabled ? (options.fetchPolicy ?? 'cache-and-network') : 'cache-only'

  const handle = useMemo(() => client.collection<T>(name, sourceRef.current), [client, name])
  const [error, setError] = useState<Error | undefined>(undefined)
  // A read in flight, whether or not a list is showing.
  const [reading, setReading] = useState(fetchPolicy !== 'cache-only')
  const [isFetchingMore, setIsFetchingMore] = useState(false)
  // Turning a read on starts it from this render, not the effect's a render
  // later, so it is a skeleton at once rather than a moment of "no items".
  const [policyFor, setPolicyFor] = useState(fetchPolicy)
  const starting =
    policyFor !== fetchPolicy &&
    fetchPolicy !== 'cache-only' &&
    !(fetchPolicy === 'cache-first' && handle.get() !== undefined)
  if (policyFor !== fetchPolicy) {
    setPolicyFor(fetchPolicy)
    if (starting) setReading(true)
  }

  const refetch = useCallback(async () => {
    setReading(true)
    try {
      await handle.refetch()
      setError(undefined)
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error(String(caught)))
    } finally {
      setReading(false)
    }
  }, [handle])

  const fetchMore = useCallback(async () => {
    setIsFetchingMore(true)
    try {
      await handle.fetchMore()
      setError(undefined)
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error(String(caught)))
    } finally {
      setIsFetchingMore(false)
    }
  }, [handle])

  // Held back, it watches nothing, so a name built from an id not yet loaded
  // is never joined: it shows what the cache holds whenever it renders.
  const subscribe = useCallback(
    (onChange: () => void) => (enabled ? handle.subscribe(() => onChange()) : () => {}),
    [handle, enabled],
  )
  const pick = options.select
  const data = useSelected(
    subscribe,
    () => handle.get(),
    (items) => (items === undefined ? undefined : pick ? pick(items) : items),
    options.equal ?? shallowEqual,
  )
  const isStale = useSyncExternalStore(
    subscribe,
    () => handle.isStale(),
    () => true,
  )
  const hasMore = useSyncExternalStore(
    subscribe,
    () => handle.hasMore(),
    () => false,
  )

  useEffect(() => {
    if (fetchPolicy === 'cache-only') return
    if (fetchPolicy === 'cache-first' && handle.get() !== undefined) {
      setReading(false)
      return
    }
    void refetch()
  }, [refetch, handle, fetchPolicy])

  // Invalidation is the server saying "membership may have changed" — answer it
  // with a canonical read rather than guessing locally (idea doc §14).
  // A failed read leaves the collection stale, so this must not retry on error:
  // that turns one broken endpoint into an unbounded request loop. The next
  // invalidation, or an explicit refetch(), tries again.
  useEffect(() => {
    if (fetchPolicy === 'cache-only') return
    if (isStale && !reading && !error) void refetch()
  }, [isStale, reading, error, refetch, fetchPolicy])

  const showing = handle.get() !== undefined
  return {
    data,
    isStale,
    // Held back, it is neither, even with a read it started before still settling.
    isLoading: enabled && (reading || starting) && !showing,
    // Data on screen with a read in flight behind it, or about to be: a stale
    // list reads again unless its last read failed or the policy reads never.
    isRefreshing:
      enabled && showing && (reading || (isStale && !error && fetchPolicy !== 'cache-only')),
    error,
    refetch,
    fetchMore,
    hasMore,
    isFetchingMore,
  }
}

export interface UseActionResult<In, Out, View = unknown> {
  /**
   * Call the action. Pass `optimistic` to show its expected effect on cached
   * records until the server answers — see `ActionCallOptions.optimistic` —
   * and `handled: true` when this caller tells the person about a failure
   * itself, so the client's `onActionError` stays quiet.
   */
  run: (
    input: In,
    options?: { optimistic?: (view: View) => void; handled?: boolean },
  ) => Promise<Out>
  /**
   * The same call, resolving to `{ ok, data }` or `{ ok, error }` instead of
   * throwing; it counts as handled, so the client's `onActionError` stays
   * quiet. `data`, `error` and `isPending` follow it as they follow `run`.
   */
  result: (input: In, options?: { optimistic?: (view: View) => void }) => Promise<ActionResult<Out>>
  data: Out | undefined
  error: Error | undefined
  isPending: boolean
}

export interface UseReadResult<T> {
  data: T | undefined
  error: Error | undefined
  /** Nothing to show yet: no result, or the principal changed and it is being read again. */
  isLoading: boolean
  /** Showing a result while a fresh read is on its way. */
  isRefreshing: boolean
  /** Read again now: after a change the server can't announce, such as one outside Praxem. */
  refetch: () => Promise<void>
}

/**
 * A read action's result, kept current: read on mount, and again whenever
 * something the action declared in `dependsOn` changes, in this tab or any
 * other. For derived data, such as a total, that no record's topic reaches.
 *
 * ```ts
 * const { data: total } = useRead('ledger.projectTotal', { projectId })
 * ```
 *
 * The input is compared by value, so an object literal is fine. Components
 * reading the same action and input share one read.
 */
export function useRead<A extends App<any>, K extends keyof ActionsOf<A> & string>(
  actionId: K,
  input: ActionInputOf<ActionsOf<A>[K]>,
  options: UseReadOptions = {},
): UseReadResult<ActionOutputOf<ActionsOf<A>[K]>> {
  const client = usePraxemClient<A>()
  const inputRef = useRef(input)
  inputRef.current = input
  const key = canonicalize(input)
  const enabled = options.enabled !== false
  // Keyed by the input's value, not its identity: a literal is a new object each render.
  // Not opened at all while held back, so an input not ready yet is never sent.
  const handle = useMemo(
    () => (enabled ? client.read(actionId, inputRef.current) : undefined),
    [client, actionId, key, enabled],
  )
  const store = handle ?? waitingStore
  const state = useSyncExternalStore(store.subscribe, store.get, store.get)
  const { error } = state
  return {
    data: state.data,
    error: error === undefined || error instanceof Error ? error : new Error(String(error)),
    isLoading: state.isLoading,
    isRefreshing: state.isRefreshing,
    refetch: store.refetch,
  }
}

/** Imperative action call over HTTP. Work worth watching belongs in a thread. */
export function useAction<A extends App<any>, K extends keyof ActionsOf<A> & string>(
  actionId: K,
): UseActionResult<
  ActionInputOf<ActionsOf<A>[K]>,
  ActionOutputOf<ActionsOf<A>[K]>,
  OptimisticView<A>
> {
  type In = ActionInputOf<ActionsOf<A>[K]>
  type Out = ActionOutputOf<ActionsOf<A>[K]>

  const client = usePraxemClient<A>()
  const [data, setData] = useState<Out | undefined>(undefined)
  const [error, setError] = useState<Error | undefined>(undefined)
  const [isPending, setIsPending] = useState(false)

  const run = useCallback(
    async (
      input: In,
      options?: { optimistic?: (view: OptimisticView<A>) => void; handled?: boolean },
    ): Promise<Out> => {
      setIsPending(true)
      setError(undefined)
      try {
        const result = await client.actions[actionId](input, {
          ...(options?.optimistic ? { optimistic: options.optimistic } : {}),
          ...(options?.handled ? { handled: true } : {}),
        })
        setData(result)
        return result
      } catch (caught) {
        const wrapped = caught instanceof Error ? caught : new Error(String(caught))
        setError(wrapped)
        throw wrapped
      } finally {
        setIsPending(false)
      }
    },
    [client, actionId],
  )

  const result = useCallback(
    async (
      input: In,
      options?: { optimistic?: (view: OptimisticView<A>) => void },
    ): Promise<ActionResult<Out>> => {
      try {
        return { ok: true, data: await run(input, { ...options, handled: true }) }
      } catch (caught) {
        return { ok: false, error: caught instanceof Error ? caught : new Error(String(caught)) }
      }
    },
    [run],
  )

  return { run, result, data, error, isPending }
}

/**
 * The realtime connection, for showing people whether they are actually live.
 * Reads 'idle' during SSR, which is honest: no socket exists on the server.
 */
export function useConnection(): RealtimeStatus {
  const client = usePraxemClient()
  const subscribe = useCallback(
    (onChange: () => void) => client.onStatus(() => onChange()),
    [client],
  )
  return useSyncExternalStore(
    subscribe,
    () => client.status,
    () => 'idle' as const,
  )
}

/**
 * `queued` is the one worth having: a turn accepted and waiting behind another.
 * Without it a client shows nothing and the sender assumes their message was
 * lost — which is what a twenty-second wait behind a long turn looked like.
 */
export type ThreadStatus = 'idle' | 'queued' | 'running' | 'error'

export interface UseThreadResult {
  messages: ReturnType<ThreadHandle['state']>['messages']
  status: ThreadStatus
  /** How many turns are waiting, including this client's. */
  queued: number
  error: Error | undefined
  send: (message: OutboundMessage) => void
  stop: () => void
}

/**
 * Live thread view: messages built from typed parts as work runs (brief §6).
 * An absent id means the thread does not exist yet — no topic is joined, and
 * send/stop are no-ops, so a detail page can render before its resource loads.
 */
export function useThread(input: { id: string | undefined }): UseThreadResult {
  const client = usePraxemClient()
  const handle = useMemo(() => (input.id ? client.thread(input.id) : undefined), [client, input.id])

  const subscribe = useCallback(
    (onChange: () => void) => (handle ? handle.subscribe(() => onChange()) : () => {}),
    [handle],
  )
  const state = useSyncExternalStore(
    subscribe,
    () => handle?.state() ?? emptyThreadState(),
    () => handle?.state() ?? emptyThreadState(),
  )

  const last = state.messages.at(-1)

  // Read from what the server said, not guessed from the last message. A thread
  // whose last message is complete looks idle while the server is mid-turn on
  // one this client has not been shown, and a message queued behind a long turn
  // is otherwise indistinguishable from one that was dropped.
  const status: ThreadStatus =
    last?.status === 'failed'
      ? 'error'
      : state.turn.running
        ? 'running'
        : state.turn.queued > 0
          ? 'queued'
          : 'idle'
  const error = last?.error ? new Error(last.error.message) : undefined

  const send = useCallback((message: OutboundMessage) => handle?.send(message), [handle])
  const stop = useCallback(() => handle?.stop(), [handle])

  return { messages: state.messages, status, queued: state.turn.queued, error, send, stop }
}

/**
 * Whether this caller may invoke an action: the server's guards' answer, for
 * deciding whether to show the control that calls it.
 *
 * `undefined` while asking, then `true` or `false`. Asked again after
 * `client.reset()`, since the answer belongs to the previous principal. If the
 * manifest cannot be read the answer is `false`: hiding a control is the safe
 * default, and the server refuses the call either way.
 */
export function useCan(actionId: string): boolean | undefined {
  const client = usePraxemClient()
  const [answer, setAnswer] = useState<{ key: string; can: boolean } | undefined>(undefined)
  const [generation, setGeneration] = useState(0)

  useEffect(() => client.onManifestChange(() => setGeneration((value) => value + 1)), [client])

  const key = `${generation}:${actionId}`
  useEffect(() => {
    let live = true
    client.manifest().then(
      (actions) => {
        if (live) setAnswer({ key, can: actions.some((action) => action.id === actionId) })
      },
      () => {
        if (live) setAnswer({ key, can: false })
      },
    )
    return () => {
      live = false
    }
  }, [client, actionId, key])

  // An answer for another action, or another principal, is no answer yet.
  return answer?.key === key ? answer.can : undefined
}
