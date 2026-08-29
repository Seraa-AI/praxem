import type { Action, ActionFactory, ActionRecord } from './action'
import { createActionFactory } from './action'
import type { Part, PartRecord } from './part'
import { setPartName } from './part'
import type { Principal } from './context'
import type { TransactionHandle, TransactionRunner } from './transaction'
import type { Resource, ResourceFactory } from './resource'
import { createResourceFactory } from './resource'
import type { StoreRecord } from './store'
import type { Middleware } from './middleware'
import { scopedPlugins } from './middleware'
import type { TopicBuilder, TopicRecord } from './topics'
import type { LifecycleHooks } from './lifecycle'
import { defineThread } from './thread-definition'
import type { ThreadDefinition, ThreadFactory, ThreadRecord } from './thread-definition'

export type ResourceRecord = Record<string, Resource<any, any, any>>

/** Built per request/invocation so stores can close over the principal. */
export type StoreFactory<Stores extends StoreRecord> = (env: {
  principal: Principal
  /**
   * The current invocation's transaction, when the app supplied a runner.
   * Opaque to Noda — pass it to whatever the data layer wants so this
   * invocation's writes commit or roll back together.
   */
  tx?: TransactionHandle
}) => Stores

/**
 * The factory a plugin's actions are defined through. Its facilities start as
 * the plugin's own stores — persistence ownership is plugin-scoped and does not
 * vary per action, so it belongs in base context rather than being composed
 * back in by every action that touches its own data.
 *
 * Anything that DOES vary per action is composed: `action.with(thread)`.
 */
export type PluginActions<Stores extends StoreRecord> = ActionFactory<{ store: Stores }>

/** The factory a plugin's resources are defined through, store already bound. */
export type PluginResources<Stores extends StoreRecord> = ResourceFactory<{ store: Stores }>

export interface PluginDefinition<
  Id extends string,
  Stores extends StoreRecord,
  Resources extends ResourceRecord,
  Parts extends PartRecord,
  Topics extends TopicRecord,
  Actions extends ActionRecord,
  Threads extends ThreadRecord,
> extends LifecycleHooks {
  id: Id
  store?: StoreFactory<Stores>
  /**
   * Either a plain record, or a function given a factory that already knows
   * this plugin's stores — needed when a resource implements `list`/`resolve`.
   */
  resources?: Resources | ((resource: PluginResources<Stores>) => Resources)
  parts?: Parts
  /** Custom projection scopes. Resource identity topics are automatic (§8). */
  topics?: Topics
  /**
   * Either a plain record, or a function given a factory that already knows
   * this plugin's stores:
   *
   * ```ts
   * actions: (action) => ({
   *   create: action({ input, execute: (input, ctx) => ctx.store.todos.create(input) }),
   * })
   * ```
   */
  actions?: Actions | ((action: PluginActions<Stores>) => Actions)
  /**
   * The kinds of interactive work this plugin declares.
   *
   * A function, given a factory and the registries already built, so a
   * definition can hold typed references to this plugin's own parts and
   * actions:
   *
   * ```ts
   * threads: (thread, plugin) => ({
   *   conversation: thread({
   *     parts: [plugin.parts.progress],
   *     messages: { action: plugin.actions.reply },
   *     access: conversationAccess,
   *   }),
   * })
   * ```
   *
   * Built last on purpose — resources, then parts, then actions, then threads —
   * so the references are real objects rather than a circular initialisation.
   */
  threads?:
    | Threads
    | ((
        thread: ThreadFactory,
        plugin: PluginShape<Stores, Resources, Parts, Topics, Actions>,
      ) => Threads)
  /**
   * Middleware for everything this plugin exposes — every action and every
   * discovery read. Typed with the plugin's stores, so an ownership check can
   * load the record it is checking.
   */
  middleware?: readonly Middleware<{ store: Stores }>[]
}

/** What a thread definition may reach for: everything already registered. */
export interface PluginShape<
  Stores extends StoreRecord,
  Resources extends ResourceRecord,
  Parts extends PartRecord,
  Topics extends TopicRecord,
  Actions extends ActionRecord,
> {
  readonly id: string
  readonly resources: Resources
  readonly parts: Parts
  readonly topics: Topics
  readonly actions: Actions
  readonly _stores?: Stores
}

export interface Plugin<
  Id extends string = string,
  Stores extends StoreRecord = StoreRecord,
  Resources extends ResourceRecord = ResourceRecord,
  Parts extends PartRecord = PartRecord,
  Topics extends TopicRecord = TopicRecord,
  Actions extends ActionRecord = ActionRecord,
  Threads extends ThreadRecord = ThreadRecord,
> {
  readonly kind: 'plugin'
  readonly id: Id
  readonly store: StoreFactory<Stores> | undefined
  readonly resources: Resources
  readonly parts: Parts
  readonly topics: Topics
  readonly actions: Actions
  readonly threads: Threads
  readonly middleware: readonly Middleware<{ store: Stores }>[]
  readonly onStart: LifecycleHooks['onStart']
  readonly onStop: LifecycleHooks['onStop']
}

/**
 * Names are assigned here rather than repeated by the author: a resource's
 * `type`, a part's `name`, a topic's `name` and an action's `id` all come from
 * the key it was registered under.
 */
export function definePlugin<
  Id extends string,
  Stores extends StoreRecord = StoreRecord,
  Resources extends ResourceRecord = Record<never, never>,
  Parts extends PartRecord = Record<never, never>,
  Topics extends TopicRecord = Record<never, never>,
  Actions extends ActionRecord = Record<never, never>,
  Threads extends ThreadRecord = Record<never, never>,
>(
  definition: PluginDefinition<Id, Stores, Resources, Parts, Topics, Actions, Threads>,
): Plugin<Id, Stores, Resources, Parts, Topics, Actions, Threads> {
  const resources = (
    typeof definition.resources === 'function'
      ? definition.resources(createResourceFactory<{ store: Stores }>())
      : (definition.resources ?? {})
  ) as Resources
  const parts = (definition.parts ?? {}) as Parts
  const topics = (definition.topics ?? {}) as Topics
  // The factory injects nothing at runtime: `store` is placed on the context by
  // the runtime for any plugin that declared one. This only carries the type.
  const actions = (
    typeof definition.actions === 'function'
      ? definition.actions(createActionFactory<{ store: Stores }>())
      : (definition.actions ?? {})
  ) as Actions

  for (const [type, resource] of Object.entries(resources)) {
    assign(resource, 'type', type)
  }
  // Parts are namespaced like actions, so `todos.progress` and `docs.progress`
  // can coexist and renderers key off a globally unique name.
  for (const [name, part] of Object.entries(parts)) {
    setPartName(part, `${definition.id}.${name}`)
  }
  for (const [name, topic] of Object.entries(topics)) {
    assign(topic, 'name', name)
  }
  for (const [key, action] of Object.entries(actions)) {
    assign(action, 'id', `${definition.id}.${key}`)
  }

  // Last, so a definition can hold the actions and parts built above rather
  // than a reference to something still being constructed.
  const threads = (
    typeof definition.threads === 'function'
      ? definition.threads(defineThread, {
          id: definition.id,
          resources,
          parts,
          topics,
          actions,
        })
      : (definition.threads ?? {})
  ) as Threads

  for (const [key, thread] of Object.entries(threads)) {
    assign(thread, 'id', `${definition.id}.${key}`)
  }

  return {
    kind: 'plugin',
    id: definition.id,
    store: definition.store,
    middleware: definition.middleware ?? [],
    resources,
    parts,
    topics,
    actions,
    threads,
    onStart: definition.onStart,
    onStop: definition.onStop,
  }
}

function returnedTypes(declaration: Action<any, any, any, any>['returns']): string[] {
  if (!declaration) return []
  return typeof declaration === 'string' ? [declaration] : Object.values(declaration)
}

function assign(target: object, field: string, value: string): void {
  Object.defineProperty(target, field, { value, enumerable: true, writable: false })
}

export type AnyPlugin = Plugin<string, any, any, any, any, any, any>

// ---------------------------------------------------------------------------
// App — the type the client infers everything from (brief §18, §19)
// ---------------------------------------------------------------------------

export interface AppDefinition<Plugins extends readonly AnyPlugin[]> extends LifecycleHooks {
  plugins: Plugins
  /**
   * Middleware for every invocation in the app, running outside every plugin's.
   *
   * It belongs on the app graph rather than only on the runtime because it is a
   * property of the application — the same set of rules should apply whether
   * the app is served by a dev server, a worker, or a test harness. Host
   * middleware passed to `createRuntime` stays further out still, for concerns
   * that belong to the deployment rather than the application.
   */
  middleware?: readonly Middleware<any>[]
}

/** `${pluginId}.${actionKey}` -> action, flattened across every plugin. */
export type AppActions<Plugins extends readonly AnyPlugin[]> = UnionToIntersection<
  {
    [I in keyof Plugins]: {
      [
        K in keyof Plugins[I]['actions'] & string as `${Plugins[I]['id']}.${K}`
      ]: Plugins[I]['actions'][K]
    }
  }[number]
>

export type AppResources<Plugins extends readonly AnyPlugin[]> = UnionToIntersection<
  { [I in keyof Plugins]: Plugins[I]['resources'] }[number]
>

/** Keyed by the namespaced name a part actually carries: `todos.progress`. */
export type AppParts<Plugins extends readonly AnyPlugin[]> = UnionToIntersection<
  {
    [I in keyof Plugins]: {
      [
        K in keyof Plugins[I]['parts'] & string as `${Plugins[I]['id']}.${K}`
      ]: Plugins[I]['parts'][K]
    }
  }[number]
>

export type AppTopics<Plugins extends readonly AnyPlugin[]> = UnionToIntersection<
  { [I in keyof Plugins]: Plugins[I]['topics'] }[number]
>

/** `${pluginId}.${threadKey}` -> definition, flattened across every plugin. */
export type AppThreads<Plugins extends readonly AnyPlugin[]> = UnionToIntersection<
  {
    [I in keyof Plugins]: {
      [
        K in keyof Plugins[I]['threads'] & string as `${Plugins[I]['id']}.${K}`
      ]: Plugins[I]['threads'][K]
    }
  }[number]
>

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (
  arg: infer I,
) => void
  ? I
  : never

export interface App<Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[]> {
  readonly kind: 'app'
  readonly plugins: Plugins
  /** Flattened lookups, populated at construction. */
  readonly actions: Record<string, Action<any, any, any, any>>
  readonly resources: Record<string, Resource<any, any, any>>
  readonly parts: Record<string, Part<any, any>>
  readonly topics: Record<string, TopicBuilder<any, any>>
  readonly threads: Record<string, ThreadDefinition<any>>
  readonly pluginOf: Record<string, AnyPlugin>
  /** Which plugin declared each resource, so discovery can build its context. */
  readonly pluginOfResource: Record<string, AnyPlugin>
  /** Which plugin declared each thread definition. */
  readonly pluginOfThread: Record<string, AnyPlugin>
  readonly middleware: readonly Middleware<any>[]
  /**
   * Starts before every plugin's and stops after, the same nesting the app's
   * middleware already has: the outer thing opens first and closes last.
   */
  readonly onStart: LifecycleHooks['onStart']
  readonly onStop: LifecycleHooks['onStop']
  /**
   * How this app commits, discovered from its stores rather than declared.
   *
   * A store adapter knows what a transaction means for the data layer it wraps,
   * so it carries the runner and the app never wires one up. That is the
   * difference between the commit boundary being a property of the framework
   * and being a concept every developer has to hold.
   */
  readonly transactions: TransactionRunner | undefined
  readonly _types: {
    actions: AppActions<Plugins>
    resources: AppResources<Plugins>
    parts: AppParts<Plugins>
    topics: AppTopics<Plugins>
    threads: AppThreads<Plugins>
  }
}

export function defineApp<const Plugins extends readonly AnyPlugin[]>(
  definition: AppDefinition<Plugins>,
): App<Plugins> {
  const actions: Record<string, Action<any, any, any, any>> = {}
  const resources: Record<string, Resource<any, any, any>> = {}
  const parts: Record<string, Part<any, any>> = {}
  const topics: Record<string, TopicBuilder<any, any>> = {}
  const threads: Record<string, ThreadDefinition<any>> = {}
  const pluginOf: Record<string, AnyPlugin> = {}
  const pluginOfResource: Record<string, AnyPlugin> = {}
  const pluginOfThread: Record<string, AnyPlugin> = {}

  for (const plugin of definition.plugins) {
    for (const action of Object.values(plugin.actions) as Action<any, any, any, any>[]) {
      if (actions[action.id]) throw new Error(`Duplicate action id: ${action.id}`)
      actions[action.id] = action
      pluginOf[action.id] = plugin
    }
    for (const resource of Object.values(plugin.resources) as Resource<any, any, any>[]) {
      if (resources[resource.type]) throw new Error(`Duplicate resource type: ${resource.type}`)
      resources[resource.type] = resource
      pluginOfResource[resource.type] = plugin
    }
    for (const part of Object.values(plugin.parts) as Part<any, any>[]) {
      if (parts[part.name]) throw new Error(`Duplicate part name: ${part.name}`)
      parts[part.name] = part
    }
    for (const topic of Object.values(plugin.topics) as TopicBuilder<any, any>[]) {
      if (topics[topic.name]) throw new Error(`Duplicate topic name: ${topic.name}`)
      topics[topic.name] = topic
    }
    for (const thread of Object.values(plugin.threads) as ThreadDefinition<any>[]) {
      if (threads[thread.id]) throw new Error(`Duplicate thread definition id: ${thread.id}`)
      threads[thread.id] = thread
      pluginOfThread[thread.id] = plugin
    }
  }

  // A scope naming a plugin that is not installed covers nothing, silently.
  // Far more likely to be a rename or a removal than an intention.
  const installed = new Set(definition.plugins.map((plugin) => plugin.id))
  for (const layer of definition.middleware ?? []) {
    for (const id of scopedPlugins(layer)) {
      if (!installed.has(id)) {
        throw new Error(`Middleware is scoped to plugin "${id}", which is not in this app`)
      }
    }
  }

  // Resources are collected above, so this runs once everything is registered:
  // a `returns` naming a resource that does not exist is a typo, and the boot
  // is the last honest moment to say so.
  for (const action of Object.values(actions)) {
    for (const type of returnedTypes(action.returns)) {
      if (!resources[type]) {
        throw new Error(
          `Action "${action.id}" declares returns: "${type}", which is not a resource in this app`,
        )
      }
    }
  }

  // A definition routing messages to an action from another app would invoke
  // nothing, or worse, something that merely shares an id. The registry is the
  // only place that can tell, and boot is the last honest moment to say so.
  for (const thread of Object.values(threads)) {
    const handler = thread.messages?.action
    if (handler && actions[handler.id] !== handler) {
      throw new Error(
        `Thread "${thread.id}" routes messages to an action that is not registered in this app`,
      )
    }
  }

  return {
    kind: 'app',
    plugins: definition.plugins,
    actions,
    resources,
    parts,
    topics,
    threads,
    pluginOf,
    pluginOfResource,
    pluginOfThread,
    middleware: definition.middleware ?? [],
    onStart: definition.onStart,
    onStop: definition.onStop,
    transactions: transactionsOf(definition.plugins),
  } as App<Plugins>
}

/**
 * The one runner covering every plugin's stores.
 *
 * Two different data layers cannot commit atomically with each other, and
 * pretending otherwise would produce exactly the half-applied invocation the
 * boundary exists to prevent. So this refuses rather than picking one — an app
 * that genuinely spans two databases needs to say how they reconcile, and no
 * default is right.
 */
function transactionsOf(plugins: readonly AnyPlugin[]): TransactionRunner | undefined {
  const runners = new Set<TransactionRunner>()

  for (const plugin of plugins) {
    const carried = (plugin.store as { transactions?: TransactionRunner } | undefined)?.transactions
    if (carried) runners.add(carried)
  }

  if (runners.size > 1) {
    throw new Error(
      'Plugins declare stores from two different data layers, which cannot commit together. ' +
        'Pass one `transactions` runner to createRuntime that spans both, or keep them in ' +
        'separate apps.',
    )
  }

  return [...runners][0]
}
