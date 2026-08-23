'use client'

import type { Client, CollectionSource, RealtimeStatus, ThreadHandle } from '@noda/client'
import { emptyThreadState } from '@noda/client'
import type { ActionInputOf, ActionOutputOf, App, ResourceEntity } from '@noda/core'
import type { OutboundMessage } from '@noda/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useNodaClient } from './provider'

type AppTypes<A> = A extends App<any> ? A['_types'] : never
type ActionsOf<A> = AppTypes<A>['actions']
type ResourcesOf<A> = AppTypes<A>['resources']

/**
 * One canonical entity, live. Because the cache is normalized by type + id,
 * every component watching the same resource sees the same object (brief §10) —
 * a component can track a Todo without knowing a thread exists.
 */
export function useResource<A extends App<any>, Type extends keyof ResourcesOf<A> & string>(input: {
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
}): ResourceEntity<ResourcesOf<A>[Type]> | undefined {
  const client = useNodaClient<A>()
  const { type, id, load, resolve } = input
  const handle = useMemo(() => (id ? client.resource(type, id) : undefined), [client, type, id])

  const subscribe = useCallback(
    (onChange: () => void) => (handle ? handle.subscribe(() => onChange()) : () => {}),
    [handle],
  )

  const entity = useSyncExternalStore(
    subscribe,
    () => handle?.get(),
    () => handle?.get(),
  )

  const loadRef = useRef(load)
  loadRef.current = load
  const requested = useRef<string | undefined>(undefined)

  useEffect(() => {
    // Guarded by id, not by `entity`: re-running after a successful load would
    // fetch forever if the payload ever failed to land in the cache.
    if (!id || entity || requested.current === id) return
    const fetcher = loadRef.current
    if (!fetcher && !resolve) return

    requested.current = id
    const pending = fetcher
      ? fetcher(client).then((loaded) => client.normalize(type, loaded))
      : // Envelopes normalize on the way in, so nothing else is needed here.
        client.resources.resolve(type, [id]).then(() => undefined)

    void pending.catch(() => {
      requested.current = undefined
    })
  }, [client, type, id, entity, resolve])

  return entity
}

export interface UseCollectionResult<T> {
  data: T[] | undefined
  isStale: boolean
  isLoading: boolean
  error: Error | undefined
  refetch: () => Promise<void>
}

/**
 * A collection resolves over HTTP and refetches when the server says its
 * membership changed. No magical query dependency system in v1 (idea doc §38).
 */
export function useCollection<T>(
  name: string,
  source: CollectionSource<T>,
): UseCollectionResult<T> {
  const client = useNodaClient()
  const sourceRef = useRef(source)
  sourceRef.current = source

  const handle = useMemo(() => client.collection<T>(name, sourceRef.current), [client, name])
  const [error, setError] = useState<Error | undefined>(undefined)
  const [isLoading, setIsLoading] = useState(true)

  const refetch = useCallback(async () => {
    setIsLoading(true)
    try {
      await handle.refetch()
      setError(undefined)
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error(String(caught)))
    } finally {
      setIsLoading(false)
    }
  }, [handle])

  const subscribe = useCallback(
    (onChange: () => void) => handle.subscribe(() => onChange()),
    [handle],
  )
  const data = useSyncExternalStore(
    subscribe,
    () => handle.get(),
    () => handle.get(),
  )
  const isStale = useSyncExternalStore(
    subscribe,
    () => handle.isStale(),
    () => true,
  )

  useEffect(() => {
    void refetch()
  }, [refetch])

  // Invalidation is the server saying "membership may have changed" — answer it
  // with a canonical read rather than guessing locally (idea doc §14).
  // A failed read leaves the collection stale, so this must not retry on error:
  // that turns one broken endpoint into an unbounded request loop. The next
  // invalidation, or an explicit refetch(), tries again.
  useEffect(() => {
    if (isStale && !isLoading && !error) void refetch()
  }, [isStale, isLoading, error, refetch])

  return { data, isStale, isLoading, error, refetch }
}

export interface UseActionResult<In, Out> {
  run: (input: In) => Promise<Out>
  data: Out | undefined
  error: Error | undefined
  isPending: boolean
}

/** Imperative action call over HTTP. Work worth watching belongs in a thread. */
export function useAction<A extends App<any>, K extends keyof ActionsOf<A> & string>(
  actionId: K,
): UseActionResult<ActionInputOf<ActionsOf<A>[K]>, ActionOutputOf<ActionsOf<A>[K]>> {
  type In = ActionInputOf<ActionsOf<A>[K]>
  type Out = ActionOutputOf<ActionsOf<A>[K]>

  const client = useNodaClient<A>()
  const [data, setData] = useState<Out | undefined>(undefined)
  const [error, setError] = useState<Error | undefined>(undefined)
  const [isPending, setIsPending] = useState(false)

  const run = useCallback(
    async (input: In): Promise<Out> => {
      setIsPending(true)
      setError(undefined)
      try {
        const result = await client.actions[actionId](input)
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

  return { run, data, error, isPending }
}

/**
 * The realtime connection, for showing people whether they are actually live.
 * Reads 'idle' during SSR, which is honest: no socket exists on the server.
 */
export function useConnection(): RealtimeStatus {
  const client = useNodaClient()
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

export type ThreadStatus = 'idle' | 'running' | 'error'

export interface UseThreadResult {
  messages: ReturnType<ThreadHandle['state']>['messages']
  status: ThreadStatus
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
  const client = useNodaClient()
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
  const status: ThreadStatus =
    last?.status === 'streaming' ? 'running' : last?.status === 'failed' ? 'error' : 'idle'
  const error = last?.error ? new Error(last.error.message) : undefined

  const send = useCallback((message: OutboundMessage) => handle?.send(message), [handle])
  const stop = useCallback(() => handle?.stop(), [handle])

  return { messages: state.messages, status, error, send, stop }
}
