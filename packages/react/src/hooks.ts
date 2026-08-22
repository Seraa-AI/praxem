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
 * every component watching the same resource sees the same object (brief §10) —
 * a component can track a Todo without knowing a thread exists.
 */
export function useResource<A extends App<any>, Type extends keyof ResourcesOf<A> & string>(input: {
  type: Type
  id: string | undefined
}): ResourceEntity<ResourcesOf<A>[Type]> | undefined {
  const client = useNodaClient<A>()
  const { type, id } = input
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

export type ThreadStatus = 'idle' | 'running' | 'error'

export interface UseThreadResult {
  messages: ReturnType<ThreadHandle['state']>['messages']
  status: ThreadStatus
  error: Error | undefined
  send: (message: OutboundMessage) => void
  stop: () => void
}

/** Live thread view: messages built from typed parts as work runs (brief §6). */
export function useThread(input: { id: string }): UseThreadResult {
  const client = useNodaClient()
  const handle = useMemo(() => client.thread(input.id), [client, input.id])

  const subscribe = useCallback(
    (onChange: () => void) => handle.subscribe(() => onChange()),
    [handle],
  )
  const state = useSyncExternalStore(
    subscribe,
    () => handle.state(),
    () => handle.state(),
  )

  const last = state.messages.at(-1)
  const status: ThreadStatus =
    last?.status === 'streaming' ? 'running' : last?.status === 'failed' ? 'error' : 'idle'
  const error = last?.error ? new Error(last.error.message) : undefined

  return { messages: state.messages, status, error, send: handle.send, stop: handle.stop }
}
