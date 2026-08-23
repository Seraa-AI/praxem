'use client'

import type { CollectionSource } from '@noda/client'
import type { ActionInputOf, ActionOutputOf, App, ResourceEntity } from '@noda/core'
import {
  useAction as useActionBase,
  useCollection as useCollectionBase,
  useResource as useResourceBase,
  useThread,
  useConnection,
  type UseActionResult,
  type UseCollectionResult,
  type UseThreadResult,
} from './hooks'
import { useNodaClient, type NodaProviderProps } from './provider'

type AppTypes<A> = A extends App<any> ? A['_types'] : never
type ActionsOf<A> = AppTypes<A>['actions']
type ResourcesOf<A> = AppTypes<A>['resources']

/**
 * Binds the app type once, so call sites stop repeating it:
 *
 * ```ts
 * // src/noda/hooks.ts
 * export const { useAction, useResource } = createNodaHooks<TodoApp>()
 *
 * // anywhere
 * const remove = useAction('todos.delete')     // input and output inferred
 * ```
 *
 * Without this, every call site names the app *and* the action — `useAction<TodoApp,
 * 'todos.delete'>('todos.delete')` — which says the same thing three times and
 * gets out of step the moment one of them is edited.
 *
 * A factory rather than module augmentation: an app can hold two clients (two
 * tenants, an admin surface, a test harness) and a global registration cannot.
 */
export function createNodaHooks<A extends App<any>>() {
  return {
    /** The client itself, typed to this app. */
    useNodaClient: () => useNodaClient<A>(),

    useAction: <K extends keyof ActionsOf<A> & string>(
      actionId: K,
    ): UseActionResult<ActionInputOf<ActionsOf<A>[K]>, ActionOutputOf<ActionsOf<A>[K]>> =>
      useActionBase<A, K>(actionId),

    useResource: <Type extends keyof ResourcesOf<A> & string>(input: {
      type: Type
      id: string | undefined
      load?: (
        client: ReturnType<typeof useNodaClient<A>>,
      ) => Promise<ResourceEntity<ResourcesOf<A>[Type]>>
      /** Hydrate through discovery when the cache has never seen this record. */
      resolve?: boolean
    }): ResourceEntity<ResourcesOf<A>[Type]> | undefined => useResourceBase<A, Type>(input),

    useCollection: <T>(name: string, source: CollectionSource<T>): UseCollectionResult<T> =>
      useCollectionBase<T>(name, source),

    useThread: (input: { id: string | undefined }): UseThreadResult => useThread(input),

    useConnection,
  }
}

export type NodaHooks<A extends App<any>> = ReturnType<typeof createNodaHooks<A>>
export type { NodaProviderProps }
