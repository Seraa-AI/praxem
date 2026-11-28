'use client'

import type { CollectionSource, OptimisticView } from '@noda/client'
import type { ActionInputOf, ActionOutputOf, App, ResourceEntity } from '@noda/core'
import {
  type UseCollectionOptions,
  useAction as useActionBase,
  useCollection as useCollectionBase,
  useResource as useResourceBase,
  useResourceState as useResourceStateBase,
  useThread,
  useConnection,
  type UseActionResult,
  type UseCollectionResult,
  type UseResourceInput,
  type UseResourceResult,
  type UseThreadResult,
} from './hooks'
import { useNodaClient, type NodaProviderProps } from './provider'

type AppTypes<A> = A extends App<any> ? A['_types'] : never
type ActionsOf<A> = AppTypes<A>['actions']
type ResourcesOf<A> = AppTypes<A>['resources']

/** What one entry of a collection is, read off the action that resolves it. */
export type CollectionItemOf<Output> = Output extends readonly (infer Item)[]
  ? Item
  : Output extends { items: readonly (infer Item)[] }
    ? Item
    : never

/** The actions whose output is a list or a page, which is what a collection can be read from. */
export type CollectionActionsOf<A> = {
  [K in keyof ActionsOf<A>]: [CollectionItemOf<ActionOutputOf<ActionsOf<A>[K]>>] extends [never]
    ? never
    : K
}[keyof ActionsOf<A>] &
  string

type CollectionItem<A, K extends keyof ActionsOf<A>> = CollectionItemOf<
  ActionOutputOf<ActionsOf<A>[K]>
>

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
    ): UseActionResult<
      ActionInputOf<ActionsOf<A>[K]>,
      ActionOutputOf<ActionsOf<A>[K]>,
      OptimisticView<A>
    > => useActionBase<A, K>(actionId),

    useResource: <Type extends keyof ResourcesOf<A> & string>(input: {
      type: Type
      id: string | undefined
      load?: (
        client: ReturnType<typeof useNodaClient<A>>,
      ) => Promise<ResourceEntity<ResourcesOf<A>[Type]>>
      /** Hydrate through discovery when the cache has never seen this record. */
      resolve?: boolean
    }): ResourceEntity<ResourcesOf<A>[Type]> | undefined => useResourceBase<A, Type>(input),

    /** `useResource`, with loading, missing and failed told apart. */
    useResourceState: <Type extends keyof ResourcesOf<A> & string>(
      input: UseResourceInput<A, Type>,
    ): UseResourceResult<ResourceEntity<ResourcesOf<A>[Type]>> =>
      useResourceStateBase<A, Type>(input),

    /**
     * A collection read from one of this app's actions. The entry type comes from
     * the action — its output is `Item[]`, or `{ items: Item[] }` for a
     * paginated one — and `input` is checked against the action's input.
     */
    useCollection: <K extends CollectionActionsOf<A>>(
      name: string,
      source: Omit<CollectionSource<CollectionItem<A, K>>, 'action' | 'input'> & {
        action: K
        input?: ActionInputOf<ActionsOf<A>[K]>
      },
      options?: UseCollectionOptions,
    ): UseCollectionResult<CollectionItem<A, K>> =>
      useCollectionBase<CollectionItem<A, K>>(name, source, options),

    useThread: (input: { id: string | undefined }): UseThreadResult => useThread(input),

    useConnection,
  }
}

export type NodaHooks<A extends App<any>> = ReturnType<typeof createNodaHooks<A>>
export type { NodaProviderProps }
