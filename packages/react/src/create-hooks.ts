'use client'

import type { CollectionSource, OptimisticView } from '@praxem/client'
import type {
  ActionInputOf,
  ActionOutputOf,
  App,
  ClientActionsOf,
  ResourceEntity,
} from '@praxem/core'
import {
  type Selection,
  type UseCollectionOptions,
  useAction as useActionBase,
  useCan as useCanBase,
  useCollectionSelection,
  useRead as useReadBase,
  useResourceSelection,
  useThread,
  useConnection,
  type UseActionResult,
  type UseCollectionResult,
  type UseReadOptions,
  type UseReadResult,
  type UseResourceInput,
  type UseResourceResult,
  type UseSelectedCollectionResult,
  type UseThreadResult,
} from './hooks'
import { usePraxemClient, type PraxemProviderProps } from './provider'

type AppTypes<A> = A extends App<any> ? A['_types'] : never
type ActionsOf<A> = ClientActionsOf<A>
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
 * // src/praxem/hooks.ts
 * export const { useAction, useResource } = createPraxemHooks<TodoApp>()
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
export function createPraxemHooks<A extends App<any>>() {
  type Entity<Type extends keyof ResourcesOf<A>> = ResourceEntity<ResourcesOf<A>[Type]>
  type Source<K extends CollectionActionsOf<A>> = Omit<
    CollectionSource<CollectionItem<A, K>>,
    'action' | 'input'
  > & {
    action: K
    input?: ActionInputOf<ActionsOf<A>[K]>
  }

  /**
   * One record, live. Pass `select` to read part of it and render only when
   * that part changes:
   *
   * ```ts
   * const title = useResource({ type: 'todo', id, select: (todo) => todo.title })
   * ```
   */
  function useResource<Type extends keyof ResourcesOf<A> & string>(
    input: UseResourceInput<A, Type>,
  ): Entity<Type> | undefined
  function useResource<Type extends keyof ResourcesOf<A> & string, S>(
    input: UseResourceInput<A, Type> & Selection<Entity<Type>, S>,
  ): S | undefined
  function useResource<Type extends keyof ResourcesOf<A> & string>(
    input: UseResourceInput<A, Type> & Partial<Selection<Entity<Type>, unknown>>,
  ): unknown {
    return useResourceSelection<A, Type>(input).data
  }

  /** `useResource`, with loading, missing and failed told apart. Takes `select` too. */
  function useResourceState<Type extends keyof ResourcesOf<A> & string>(
    input: UseResourceInput<A, Type>,
  ): UseResourceResult<Entity<Type>>
  function useResourceState<Type extends keyof ResourcesOf<A> & string, S>(
    input: UseResourceInput<A, Type> & Selection<Entity<Type>, S>,
  ): UseResourceResult<S>
  function useResourceState<Type extends keyof ResourcesOf<A> & string>(
    input: UseResourceInput<A, Type> & Partial<Selection<Entity<Type>, unknown>>,
  ): UseResourceResult<unknown> {
    return useResourceSelection<A, Type>(input)
  }

  /**
   * A collection read from one of this app's actions. The entry type comes from
   * the action — its output is `Item[]`, or `{ items: Item[] }` for a
   * paginated one — and `input` is checked against the action's input. Pass
   * `select` to render a derived view (a count, a filter, one entry) only when
   * that view changes.
   */
  function useCollection<K extends CollectionActionsOf<A>>(
    name: string,
    source: Source<K>,
    options?: UseCollectionOptions,
  ): UseCollectionResult<CollectionItem<A, K>>
  function useCollection<K extends CollectionActionsOf<A>, S>(
    name: string,
    source: Source<K>,
    options: UseCollectionOptions & Selection<CollectionItem<A, K>[], S>,
  ): UseSelectedCollectionResult<S>
  function useCollection<K extends CollectionActionsOf<A>>(
    name: string,
    source: Source<K>,
    options?: UseCollectionOptions & Partial<Selection<CollectionItem<A, K>[], unknown>>,
  ): UseSelectedCollectionResult<unknown> {
    return useCollectionSelection<CollectionItem<A, K>>(name, source, options)
  }

  return {
    /** The client itself, typed to this app. */
    usePraxemClient: () => usePraxemClient<A>(),

    useAction: <K extends keyof ActionsOf<A> & string>(
      actionId: K,
    ): UseActionResult<
      ActionInputOf<ActionsOf<A>[K]>,
      ActionOutputOf<ActionsOf<A>[K]>,
      OptimisticView<A>
    > => useActionBase<A, K>(actionId),

    useResource,
    useResourceState,
    useCollection,

    /**
     * A read action's result, read again whenever what it declared in
     * `dependsOn` changes. Input and output inferred, like `useAction`.
     */
    useRead: <K extends keyof ActionsOf<A> & string>(
      actionId: K,
      input: ActionInputOf<ActionsOf<A>[K]>,
      options?: UseReadOptions,
    ): UseReadResult<ActionOutputOf<ActionsOf<A>[K]>> =>
      useReadBase<A, K>(actionId, input, options),

    /**
     * Whether this caller may invoke the action, by the server's guards:
     * `undefined` while asking. For showing controls; the server still decides
     * every call.
     */
    useCan: (actionId: keyof ActionsOf<A> & string): boolean | undefined => useCanBase(actionId),

    useThread: (input: { id: string | undefined }): UseThreadResult => useThread(input),

    useConnection,
  }
}

export type PraxemHooks<A extends App<any>> = ReturnType<typeof createPraxemHooks<A>>
export type { PraxemProviderProps }
