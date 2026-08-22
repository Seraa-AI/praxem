'use client'

import type { CollectionSource, ThreadHandle } from '@noda/client'
import type { ActionInputOf, ActionOutputOf, App, ResourceEntity } from '@noda/core'
import type { OutboundMessage } from '@noda/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useNodaClient } from './provider'

type AppTypes<A> = A extends App<any> ? A['_types'] : never
type ActionsOf<A> = AppTypes<A>['actions']
type ResourcesOf<A> = AppTypes<A>['resources']

/**
 * One canonical entity, live. Because the cache is normalized by type + id,
 * every component watching the same resource updates together (brief §10).
 */
export function useResource<A extends App<any>, Type extends keyof ResourcesOf<A> & string>(
  type: Type,
  id: string | undefined,
): ResourceEntity<ResourcesOf<A>[Type]> | undefined {
  const client = useNodaClient<A>()
  const handle = useMemo(() => (id ? client.resource(type, id) : undefined), [client, type, id])

  const subscribe = useCallback(
    (onChange: () => void) => (handle ? handle.subscribe(() => onChange()) : () => {}),
    [handle],
  )

  return useSyncExternalStore(
    subscribe,
    () => handle?.get(),
    () => handle?.get(),
  )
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
 * membership changed. v1 does not attempt magical membership rewriting (§22).
 */
export function useCollection<T>(name: string, source: CollectionSource<T>): UseCollectionResult<T> {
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

  const subscribe = useCallback((onChange: () => void) => handle.subscribe(() => onChange()), [handle])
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
  // with a canonical read rather than guessing locally.
  useEffect(() => {
    if (isStale && !isLoading) void refetch()
  }, [isStale, isLoading, refetch])

  return { data, isStale, isLoading, error, refetch }
}

export interface UseActionResult<In, Out> {
  run: (input: In) => Promise<Out>
  data: Out | undefined
  error: Error | undefined
  isPending: boolean
}

/** Imperative action call over HTTP. Live work belongs in a thread. */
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
        const result = (await client.actions[actionId](input)) as Out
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

export interface UseThreadResult {
  messages: ReturnType<ThreadHandle['state']>['messages']
  send: (message: OutboundMessage) => void
  stop: () => void
}

/** Live thread view: messages built from typed parts as work runs (brief §6). */
export function useThread(threadId: string): UseThreadResult {
  const client = useNodaClient()
  const handle = useMemo(() => client.thread(threadId), [client, threadId])

  const subscribe = useCallback((onChange: () => void) => handle.subscribe(() => onChange()), [handle])
  const state = useSyncExternalStore(
    subscribe,
    () => handle.state(),
    () => handle.state(),
  )

  return { messages: state.messages, send: handle.send, stop: handle.stop }
}
