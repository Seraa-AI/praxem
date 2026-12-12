import type { Action, ActionFactory, ActionRecord, ClientActions, IsAny } from './action'
import { createActionFactory } from './action'
import type { Part, PartRecord } from './part'
import { setPartName } from './part'
import type { ExecutionMeta, Principal, PrincipalResolver } from './context'
import type { TransactionHandle, TransactionRunner } from './transaction'
import type { Resource, ResourceFactory } from './resource'
import { createResourceFactory } from './resource'
import type { StoreRecord } from './store'
import type { Guard } from './guard'
import type { Middleware } from './middleware'
import { scopedPlugins } from './middleware'
import type { TopicBuilder, TopicRecord } from './topics'
import type { EventBuilder, EventRecord, EventSubscription } from './events'
import type { LifecycleHooks } from './lifecycle'
import type {
  AnyService,
  RequirementRecord,
  ServiceRecord,
  ServicesFor,
  ServiceValues,
} from './service'
import { isService, servicesToOpen } from './service'
import type { LogSink } from './logger'
import type { Runner } from './jobs'
import { defineThread } from './thread-definition'
import type { ExtensionAttachment } from './extension'
import { extensionSites, extensionsIn, registerExtensions } from './extension'
import type { ThreadDefinition, ThreadFactory, ThreadRecord } from './thread-definition'

export type ResourceRecord = Record<string, Resource<any, any, any>>

/** Built per request/invocation so stores can close over the principal. */
export type StoreFactory<Stores extends StoreRecord> = (env: {
  principal: Principal
  /**
   * Stable intent and attempt metadata for this invocation. A database adapter
   * can use `idempotencyKey` under a unique constraint in the same transaction
   * as its domain write. `attemptId` is diagnostic and must not replace it.
   */
  execution: ExecutionMeta
  /**
   * The current invocation's transaction, when the app supplied a runner.
   * Opaque to Praxem — pass it to whatever the data layer wants so this
   * invocation's writes commit or roll back together.
   */
  tx?: TransactionHandle
}) => Stores

/**
 * The factory a plugin's actions are defined through. Its facilities start as
 * the plugin's own stores and the services it `requires` — both are declared
 * once per plugin and do not vary per action, so they belong in base context
 * rather than being composed back in by every action that uses them.
 *
 * Anything that DOES vary per action is composed: `action.with(thread)`.
 */
export type PluginActions<
  Stores extends StoreRecord,
  Needs extends RequirementRecord = Record<never, never>,
> = ActionFactory<PluginFacilities<Stores, Needs>>

/** The factory a plugin's resources are defined through, stores and services already bound. */
export type PluginResources<
  Stores extends StoreRecord,
  Needs extends RequirementRecord = Record<never, never>,
> = ResourceFactory<PluginFacilities<Stores, Needs>>

/**
 * What every part of a plugin finds on its context besides the base: its own
 * stores, and the services it `requires`, opened. `services` is there only
 * when it requires something, as it is at runtime.
 */
export type PluginFacilities<
  Stores extends StoreRecord,
  Needs extends RequirementRecord = Record<never, never>,
> = { store: Stores } & ([keyof Needs] extends [never]
  ? Record<never, never>
  : { services: ServiceValues<Needs> })

export interface PluginDefinition<
  Id extends string,
  Stores extends StoreRecord,
  Resources extends ResourceRecord,
  Parts extends PartRecord,
  Topics extends TopicRecord,
  Actions extends ActionRecord,
  Threads extends ThreadRecord,
  StoreRequires extends object,
  ServerRequires extends object = Record<never, never>,
  Events extends EventRecord = Record<never, never>,
  Needs extends RequirementRecord = Record<never, never>,
> extends LifecycleHooks {
  id: Id
  /**
   * The version of this plugin's contract: its actions' inputs, its parts.
   * Defaults to 1. Raise it when a change means work recorded under the old
   * shape must not be read by the new code as if nothing had changed.
   *
   * Recorded on every job this plugin's actions are scheduled as. A process
   * running an older version refuses a job recorded by a newer one, as
   * retryable, instead of reading data it predates: during a rolling deploy,
   * or after a rollback, the job waits for a process that understands it.
   */
  version?: number
  /**
   * How this plugin reaches its data, given the services the application opened.
   *
   * A function of services rather than a factory built at module scope, because
   * a store that imports its own database client decides where the connection
   * comes from — and then two plugins can hold two pools the application never
   * declared and the runtime cannot close. Annotating the parameter is how a
   * plugin states what it needs:
   *
   * ```ts
   * store: (services: { db: Service<PrismaClient> }) => createTodoStore(services.db)
   * ```
   *
   * `defineApp` reads that annotation off every plugin and refuses an app whose
   * `services` cannot satisfy it, so a missing or wrong-typed dependency is a
   * compile error at the composition root rather than a crash on first use.
   *
   * A plugin needing nothing takes nothing: `store: () => createNoteStore`.
   */
  store?: (services: StoreRequires) => StoreFactory<Stores>
  /**
   * The services this plugin's actions, resources and middleware use, named by
   * the shape they need rather than the client that provides it:
   *
   * ```ts
   * requires: { analytics: service<Analytics>(), files: service<FileStore>() }
   * ```
   *
   * Read through `ctx.services.analytics`, already opened. The app provides
   * each under the same key, `defineApp({ services: { analytics: posthog } })`,
   * and an app missing one, or providing one that does not fit, does not
   * compile — unless `defineApp({ bind })` gives this plugin its own. Only
   * what is declared here is on `ctx.services`.
   */
  requires?: Needs
  /**
   * Either a plain record, or a function given a factory that already knows
   * this plugin's stores — needed when a resource implements `list`/`resolve`.
   */
  resources?: Resources | ((resource: PluginResources<Stores, Needs>) => Resources)
  parts?: Parts
  /** Custom projection scopes. Resource identity topics are automatic (§8). */
  topics?: Topics
  /**
   * What happens in this plugin that others may react to. Named
   * `${pluginId}.${key}`; see `defineEvent`.
   */
  events?: Events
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
  actions?: Actions | ((action: PluginActions<Stores, Needs>) => Actions)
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
        plugin: PluginShape<Stores, Resources, Parts, Topics, Actions, Events>,
      ) => Threads)
  /**
   * The actions this plugin runs when an event is emitted, in this plugin or
   * any other. A function, given the registries, so a subscription can name
   * this plugin's own actions and events:
   *
   * ```ts
   * on: (plugin) => [subscribe(todos.events.completed, plugin.actions.sendDigest)],
   * ```
   *
   * Each reaction runs as a job, so an app with subscriptions needs a runner.
   */
  on?:
    | readonly EventSubscription[]
    | ((
        plugin: PluginShape<Stores, Resources, Parts, Topics, Actions, Events>,
      ) => readonly EventSubscription[])
  /**
   * Middleware for everything this plugin exposes — every action and every
   * discovery read. Typed with the plugin's stores and services, so an
   * ownership check can load the record it is checking.
   */
  middleware?: readonly Middleware<PluginFacilities<Stores, Needs>>[]
  /**
   * Who may reach anything this plugin exposes — every action and every
   * discovery read — checked inside the app's guards and outside each action's.
   */
  guards?: readonly Guard[]
  /**
   * Typed metadata for the plugin as a whole, from extensions that support
   * `'plugin'`. Validated here, read back with the extension's own `get`.
   */
  extensions?: readonly ExtensionAttachment<'plugin', ServerRequires>[]
}

/** What a thread definition may reach for: everything already registered. */
export interface PluginShape<
  Stores extends StoreRecord,
  Resources extends ResourceRecord,
  Parts extends PartRecord,
  Topics extends TopicRecord,
  Actions extends ActionRecord,
  Events extends EventRecord = Record<never, never>,
> {
  readonly id: string
  readonly resources: Resources
  readonly parts: Parts
  readonly topics: Topics
  readonly actions: Actions
  readonly events: Events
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
  StoreRequires extends object = object,
  Events extends EventRecord = EventRecord,
  Needs extends RequirementRecord = RequirementRecord,
> {
  readonly kind: 'plugin'
  readonly id: Id
  /** See `PluginDefinition.version`. */
  readonly version: number
  readonly store: ((services: StoreRequires) => StoreFactory<Stores>) | undefined
  /**
   * See `PluginDefinition.requires`. Its keys drive the boot check and
   * `ctx.services`; its type is how `defineApp` reads `Needs` back. `Partial`
   * only so an omitted `requires` can default to `{}` without a cast.
   */
  readonly requires: Partial<Needs>
  readonly resources: Resources
  readonly parts: Parts
  readonly topics: Topics
  readonly actions: Actions
  readonly threads: Threads
  readonly events: Events
  /** See `PluginDefinition.on`. */
  readonly subscriptions: readonly EventSubscription[]
  readonly middleware: readonly Middleware<PluginFacilities<Stores, Needs>>[]
  readonly guards: readonly Guard[]
  readonly extensions: readonly ExtensionAttachment<'plugin', StoreRequires>[]
  readonly onStart: LifecycleHooks['onStart']
  readonly onStop: LifecycleHooks['onStop']
}

/**
 * Names are assigned here rather than repeated by the author: a resource's
 * `type`, a part's `name`, a topic's `name` and an action's `id` all come from
 * the key it was registered under.
 */
export function definePlugin<
  const Id extends string,
  Stores extends StoreRecord = StoreRecord,
  Resources extends ResourceRecord = Record<never, never>,
  Parts extends PartRecord = Record<never, never>,
  Topics extends TopicRecord = Record<never, never>,
  Actions extends ActionRecord = Record<never, never>,
  Threads extends ThreadRecord = Record<never, never>,
  StoreRequires extends object = Record<never, never>,
  // What the extensions' server halves need, read off their factories the way
  // `StoreRequires` is read off `store`, and required of the app alongside it.
  ServerRequires extends object = Record<never, never>,
  Events extends EventRecord = Record<never, never>,
  Needs extends RequirementRecord = Record<never, never>,
>(
  definition: PluginDefinition<
    Id,
    Stores,
    Resources,
    Parts,
    Topics,
    Actions,
    Threads,
    StoreRequires,
    ServerRequires,
    Events,
    Needs
  >,
): Plugin<
  Id,
  Stores,
  Resources,
  Parts,
  Topics,
  Actions,
  Threads,
  StoreRequires & ServerRequires,
  Events,
  Needs
> {
  const resources = (
    typeof definition.resources === 'function'
      ? definition.resources(createResourceFactory<PluginFacilities<Stores, Needs>>())
      : (definition.resources ?? {})
  ) as Resources
  // Asserted because `{}` is not assignable to a type parameter. Sound: each
  // record defaults to empty when its field is omitted, and only explicit type
  // arguments that name a record and then omit it could make these lie.
  const parts = (definition.parts ?? {}) as Parts
  const topics = (definition.topics ?? {}) as Topics
  const events = (definition.events ?? {}) as Events
  // The factory injects nothing at runtime: `store` and `services` are placed on
  // the context by the runtime. This only carries the type.
  const actions = (
    typeof definition.actions === 'function'
      ? definition.actions(createActionFactory<PluginFacilities<Stores, Needs>>())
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
  // Namespaced like actions: events cross plugins, so `completed` alone would
  // collide the first time two plugins had one.
  for (const [key, event] of Object.entries(events)) {
    assign(event, 'name', `${definition.id}.${key}`)
  }
  for (const [key, action] of Object.entries(actions)) {
    const id = `${definition.id}.${key}`
    // A contract names where its implementation lives; registered anywhere
    // else, every caller of the contract would reach nothing.
    if (action.ref && action.ref.id !== id) {
      throw new Error(
        `Plugin "${definition.id}" registers the implementation of "${action.ref.id}" as "${id}". ` +
          `Register it under the key "${action.ref.id.slice(definition.id.length + 1)}", or fix the contract's id.`,
      )
    }
    assign(action, 'id', id)
  }

  // Last, so a definition can hold the actions and parts built above rather
  // than a reference to something still being constructed.
  const shape = { id: definition.id, resources, parts, topics, actions, events }
  const threads = (
    typeof definition.threads === 'function'
      ? definition.threads(defineThread, shape)
      : (definition.threads ?? {})
  ) as Threads
  const subscriptions =
    typeof definition.on === 'function' ? definition.on(shape) : (definition.on ?? [])

  for (const [key, thread] of Object.entries(threads)) {
    assign(thread, 'id', `${definition.id}.${key}`)
  }

  const plugin: Plugin<
    Id,
    Stores,
    Resources,
    Parts,
    Topics,
    Actions,
    Threads,
    StoreRequires & ServerRequires,
    Events,
    Needs
  > = {
    kind: 'plugin',
    id: definition.id,
    version: versionOf(definition),
    store: definition.store,
    requires: definition.requires ?? {},
    middleware: definition.middleware ?? [],
    guards: definition.guards ?? [],
    extensions: definition.extensions ?? [],
    resources,
    parts,
    topics,
    actions,
    threads,
    events,
    subscriptions,
    onStart: definition.onStart,
    onStop: definition.onStop,
  }

  // After every identity is assigned, so a payload that fails its schema is
  // reported against the action or resource it was attached to.
  registerExtensions('plugin', plugin, `plugin "${plugin.id}"`, plugin.extensions)
  for (const action of Object.values(actions) as Action<any, any, any, any>[]) {
    registerExtensions('action', action, `action "${action.id}"`, action.extensions)
  }
  for (const resource of Object.values(resources) as Resource<any, any, any>[]) {
    registerExtensions('resource', resource, `resource "${resource.type}"`, resource.extensions)
  }

  return plugin
}

function returnedTypes(declaration: Action<any, any, any, any>['returns']): string[] {
  if (!declaration) return []
  return typeof declaration === 'string' ? [declaration] : Object.values(declaration)
}

function assign(target: object, field: string, value: string): void {
  Object.defineProperty(target, field, { value, enumerable: true, writable: false })
}

export type AnyPlugin = Plugin<string, any, any, any, any, any, any, any, EventRecord, any>

// ---------------------------------------------------------------------------
// App — the type the client infers everything from (brief §18, §19)
// ---------------------------------------------------------------------------

export interface AppDefinition<
  Plugins extends readonly AnyPlugin[],
  Services extends ServiceRecord = Record<never, never>,
  Bind extends ServiceBindings<Plugins> = Record<never, never>,
  Runners extends Record<string, Runner> = Record<string, Runner>,
> extends LifecycleHooks {
  plugins: Plugins
  /**
   * A service for one plugin in place of the app's, by plugin id and the key
   * the plugin `requires`:
   *
   * ```ts
   * services: { files: mediaBucket },
   * bind: { billing: { files: receiptsBucket } },
   * ```
   *
   * Billing's `ctx.services.files` is the receipts bucket; every other plugin
   * requiring `files` gets the media bucket. A bound service must fit the
   * plugin's interface, as a default must, and the runtime opens and closes it
   * with the app's own. When every plugin requiring a key is bound, the app
   * needs no default for it.
   *
   * Only for `requires`: a store's parameter still reads the app's `services`.
   */
  bind?: Bind
  /**
   * The long-lived things this application opens — a database client, a mail
   * transport, anything with a connection behind it.
   *
   * Explicit rather than discovered from the closures that use them. "What does
   * this application connect to?" should be answerable by reading the
   * composition root, and discovery would answer it only after the first
   * request that happened to touch a service.
   *
   * Started in declaration order after runtime storage and before any app or
   * plugin hook, so a hook always finds an open pool. Stopped in reverse.
   */
  services?: Services
  /**
   * How a request becomes the identity every rule in this app is written
   * against.
   *
   * On the app rather than only on the deployment because the app already
   * depends on its shape: `requireSession` reads `userId`, every thread access
   * policy takes a principal, every store scopes by `orgId`. Two deployments of
   * one application resolve it identically, so a resolver that lives only on
   * `createPraxem` is a property of the app declared somewhere it can be
   * forgotten — and forgetting it means every caller is the same tenant.
   *
   * `createPraxem({ principal })` still wins, the way host middleware wraps
   * application middleware: a test harness or an internal admin surface
   * substitutes one without rebuilding the app graph.
   */
  principal?: PrincipalResolver
  /**
   * Where this application's log records go.
   *
   * On the app because this is where a developer composes what their
   * application *is*, and its level policy travels with it — the same reason
   * `principal` is here. `createPraxem({ log })` still wins, because which
   * collector a given deployment ships to is the deployment's business: the
   * app decides it wants structured logs, the environment decides where they
   * land.
   *
   * With neither, a formatted console at `info`.
   */
  log?: LogSink
  /**
   * Where scheduled work goes, keyed by execution class.
   *
   * ```ts
   * runners: {
   *   background: bullmq,   // quick work, retried, at-least-once
   *   durable: temporal,    // long work that must survive a deploy
   * }
   * ```
   *
   * The key is the vocabulary a plugin schedules against —
   * `ctx.schedule(action, input, { runner: 'durable' })` — and it deliberately
   * names a *class of execution* rather than a product. A plugin that said
   * `{ runner: 'temporal' }` would have to be edited the day the application
   * changed engines, and a client that could say it would be choosing
   * infrastructure it has no business knowing about.
   *
   * On the app because `runJob` resolves an action id against the whole app: a
   * consumer takes any job and may execute any action, so a runner declared by
   * one plugin would be used from another.
   *
   * Nothing here says whether *this* process consumes — that is the entry
   * point's to choose.
   *
   * Each keeps its own type, so `praxem.runners.background` is the runner as
   * built: a BullMQ runner with its `queue(name)`, not a bare `Runner`.
   */
  runners?: Runners
  /**
   * Which runner carries work that did not ask for one.
   *
   * Required once there is more than one, and checked at `defineApp`. The
   * alternative — picking the first, or failing at the call site — turns a
   * composition mistake into a 3am one, and boot is the last honest moment to
   * say so. With a single runner it is that runner, and saying it again would
   * be ceremony.
   */
  defaultRunner?: string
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
  /**
   * Who may reach anything in this app, checked before every plugin's guards.
   *
   * Guards decide *whether* a caller may reach an action; middleware wraps the
   * work once they may. Exemptions are not offered here for the reason `scope`
   * gives — a rule that needs one belongs on the plugins it covers.
   */
  guards?: readonly Guard[]
}

/**
 * What the app must open: what the plugins' stores and extensions ask for,
 * plus every service the plugins `requires`, less what `bind` covers. `any` is
 * read as "nothing required".
 *
 * A plugin whose type has widened — passed through a helper, held in a loosely
 * typed variable — carries `any` in its `StoreRequires` slot, and `keyof any`
 * is not `never`. Without this guard every such app would be told to open
 * services no plugin actually asked for, which is a false positive on the
 * composition root and the fastest way to make people stop reading the error.
 */
export type RequiredServices<
  Plugins extends readonly AnyPlugin[],
  Bind = Record<never, never>,
> = (IsAny<ServicesRequiredBy<Plugins>> extends true
  ? Record<never, never>
  : ServicesRequiredBy<Plugins>) &
  UnboundServices<Plugins, Bind>

/**
 * What a plugin `requires`, read off the field rather than matched by type
 * parameter position.
 *
 * Nothing when its keys are not known: a widened plugin's `Partial<any>` is an
 * index signature, and so is a `requires` built from a `Record<string, …>`.
 * Asking the app for every string would be a false positive; the boot check
 * covers what the compiler cannot see.
 */
type NeedsOf<P extends AnyPlugin> = string extends keyof P['requires']
  ? Record<never, never>
  : Required<P['requires']>

/**
 * What `defineApp({ bind })` accepts: per plugin id, any of the services that
 * plugin requires, each fitting the plugin's interface.
 */
export type ServiceBindings<Plugins extends readonly AnyPlugin[]> = {
  [P in Plugins[number] as P['id']]?: Partial<ServicesFor<NeedsOf<P>>>
}

/**
 * The keys bound for plugin `Id`. A plugin whose id widened to `string` — made
 * by a helper without `const` — could be any of them, so every bound key
 * counts: like `any` in `RequiredServices`, a false positive here would teach
 * people to ignore the error, and the boot check still covers what is missed.
 */
/**
 * `bind` with every entry nothing would read turned into `never`: a plugin id
 * not installed, or a key that plugin does not require.
 *
 * Needed beside `ServiceBindings` because that is a constraint, and a
 * constraint is not checked for excess keys — a stray entry next to a valid
 * one would compile. Skipped when plugin ids widened to `string`, which could
 * name anything; `defineApp` refuses those at boot instead.
 */
export type ExactBindings<
  Plugins extends readonly AnyPlugin[],
  Bind,
> = string extends Plugins[number]['id']
  ? Bind
  : {
      [Id in keyof Bind]: Id extends Plugins[number]['id']
        ? {
            [K in keyof Bind[Id]]: K extends keyof NeedsOf<
              Extract<Plugins[number], { readonly id: Id }>
            >
              ? Bind[Id][K]
              : never
          }
        : never
    }

type BoundKeys<Bind, Id> = string extends Id
  ? { [P in keyof Bind]: keyof NonNullable<Bind[P]> }[keyof Bind]
  : Id extends keyof Bind
    ? keyof NonNullable<Bind[Id]>
    : never

/**
 * What the app's `services` must provide for the plugins' `requires`: every
 * key a plugin requires, less the ones bound for that plugin.
 */
export type UnboundServices<Plugins extends readonly AnyPlugin[], Bind> =
  UnionToIntersection<
    {
      [I in keyof Plugins]: Omit<
        ServicesFor<NeedsOf<Plugins[I]>>,
        BoundKeys<Bind, Plugins[I]['id']>
      >
    }[number]
  > extends infer Unbound
    ? // `unknown` for an app with no plugins, which `keyof` would misread.
      Unbound extends object
      ? Unbound
      : Record<never, never>
    : never

/**
 * What this app's plugins' stores and extensions ask for, as one shape. What
 * they `requires` is `UnboundServices`.
 *
 * Read off each plugin's `store` parameter annotation and each extension's
 * server factory, so a store states its dependency in the place it uses it.
 * `defineApp` intersects this with the app's own `services`, which makes a
 * missing or wrong-typed service an error at the composition root.
 *
 * Asked here rather than at `definePlugin` for the reason recorded in
 * `store-contract.test-d.ts`: there the two halves come from two different
 * properties and inference is not reliable about it. Here both are values whose
 * types are already resolved.
 */
export type ServicesRequiredBy<Plugins extends readonly AnyPlugin[]> = UnionToIntersection<
  {
    [I in keyof Plugins]: Plugins[I] extends Plugin<
      any,
      any,
      any,
      any,
      any,
      any,
      any,
      infer StoreRequires,
      any,
      any
    >
      ? StoreRequires
      : never
  }[number]
>

/** What a client of this app may call, keyed like `AppActions`. See `ClientActions`. */
export type ClientActionsOf<A> = A extends App ? ClientActions<A['_types']['actions']> : never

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

export interface App<
  Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
  Services extends ServiceRecord = ServiceRecord,
  Runners extends Record<string, Runner> = Record<string, Runner>,
> {
  readonly kind: 'app'
  readonly plugins: Plugins
  /** Declaration order is startup order, so this keeps insertion order. */
  readonly services: Services
  /** See `AppDefinition.bind`. By plugin id; empty when nothing is bound. */
  readonly bind: Readonly<Record<string, ServiceRecord>>
  /** Undefined when the deployment is expected to supply one. */
  readonly principal: PrincipalResolver | undefined
  /** Undefined when the deployment is expected to supply one. */
  readonly log: LogSink | undefined
  /** Empty when this app schedules nothing. */
  readonly runners: Runners
  /** Resolved at construction: the sole runner, or the declared default. */
  readonly defaultRunner: string | undefined
  /** Flattened lookups, populated at construction. */
  readonly actions: Record<string, Action<any, any, any, any>>
  readonly resources: Record<string, Resource<any, any, any>>
  readonly parts: Record<string, Part<any, any>>
  readonly topics: Record<string, TopicBuilder<any, any>>
  readonly threads: Record<string, ThreadDefinition<any>>
  /** By namespaced name: `todos.completed`. */
  readonly events: Record<string, EventBuilder>
  /** What each event runs, by its name, in plugin order. */
  readonly subscriptions: Record<string, readonly EventSubscription[]>
  readonly pluginOf: Record<string, AnyPlugin>
  /** Which plugin declared each resource, so discovery can build its context. */
  readonly pluginOfResource: Record<string, AnyPlugin>
  /** Which plugin declared each thread definition. */
  readonly pluginOfThread: Record<string, AnyPlugin>
  readonly middleware: readonly Middleware<any>[]
  readonly guards: readonly Guard[]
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

export function defineApp<
  const Plugins extends readonly AnyPlugin[],
  const Services extends ServiceRecord = Record<never, never>,
  const Bind extends ServiceBindings<Plugins> = Record<never, never>,
  const Runners extends Record<string, Runner> = Record<never, never>,
>(
  /**
   * Intersected with what the plugins need, so an app that installs a plugin
   * whose store wants a `db` must open one — and open one of the right kind.
   *
   * Required rather than optional once anything needs a service, because
   * `services?:` would let an app satisfy the constraint by omitting the
   * property entirely, which is exactly the app that crashes on first use.
   */
  definition: AppDefinition<Plugins, Services, Bind, Runners> & {
    bind?: ExactBindings<Plugins, Bind>
  } & ([keyof RequiredServices<Plugins, Bind>] extends [never]
      ? { services?: Services }
      : { services: Services & RequiredServices<Plugins, Bind> }),
): App<Plugins, Services, Runners> {
  const actions: Record<string, Action<any, any, any, any>> = {}
  const resources: Record<string, Resource<any, any, any>> = {}
  const parts: Record<string, Part<any, any>> = {}
  const topics: Record<string, TopicBuilder<any, any>> = {}
  const threads: Record<string, ThreadDefinition<any>> = {}
  const events: Record<string, EventBuilder> = {}
  const subscriptions: Record<string, readonly EventSubscription[]> = {}
  const pluginOf: Record<string, AnyPlugin> = {}
  const pluginOfResource: Record<string, AnyPlugin> = {}
  const pluginOfThread: Record<string, AnyPlugin> = {}
  const pluginIds = new Set<string>()

  for (const plugin of definition.plugins) {
    // Every other name in an app is checked for collision, and a plugin id was
    // the one that was not — latent only for as long as nothing is keyed by it.
    // Its namespaced actions and parts would collide and say so, but a plugin
    // whose actions happen not to overlap installs twice in silence, and the
    // second copy wins every lookup in `pluginOf`: its services, its middleware
    // scope, its thread definitions. Schema versioning keys a contract by
    // plugin id, which turns that into the wrong version of a plugin answering
    // for the right one.
    if (pluginIds.has(plugin.id)) throw new Error(`Duplicate plugin id: ${plugin.id}`)
    pluginIds.add(plugin.id)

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
    for (const event of Object.values(plugin.events)) {
      if (events[event.name]) throw new Error(`Duplicate event name: ${event.name}`)
      events[event.name] = event
    }
  }

  const bind = bindingsOf(definition.plugins, definition.bind ?? {})
  assertDistinctServices({
    ...servicesToOpen({ services: definition.services ?? {}, bind }),
    ...definition.runners,
  })
  assertRequiredServices(definition.plugins, definition.services ?? {}, bind)

  // Lookup is by extension id, so two definitions sharing one would each read
  // payloads validated against the other's schema.
  extensionsIn(extensionSites({ plugins: definition.plugins, actions, resources }))

  // A scope naming a plugin that is not installed covers nothing, silently.
  // Far more likely to be a rename or a removal than an intention.
  for (const layer of definition.middleware ?? []) {
    for (const id of scopedPlugins(layer)) {
      if (!pluginIds.has(id)) {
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

  // Checked once every plugin is in: a subscription may name an event or an
  // action of a plugin listed after its own.
  for (const plugin of definition.plugins) {
    for (const subscription of plugin.subscriptions) {
      const { event, action } = subscription
      // An event of a plugin not installed is never emitted, so the
      // subscription would wait forever, in silence.
      if (events[event.name] !== event) {
        throw new Error(
          `Plugin "${plugin.id}" subscribes to an event that is not in this app` +
            (event.name ? `: "${event.name}"` : ''),
        )
      }
      // The rules `invoke` applies to a call, applied once here: the instance
      // registered, or the contract it was implemented from. A contract
      // declared again with the same id would boot and refuse every emit.
      const registered = actions[action.id]
      if (
        !registered ||
        (action.kind === 'action' ? registered !== action : registered.ref !== action)
      ) {
        throw new Error(
          `Plugin "${plugin.id}" subscribes "${action.id || 'an action'}" to "${event.name}", ` +
            (registered
              ? 'but not as registered in this app. Import the action, or the contract it implements.'
              : 'but that action is not registered in this app'),
        )
      }
      const already = subscriptions[event.name] ?? []
      // Once per event: two would run the same action on the same payload,
      // and each reaction is keyed by its event and action.
      if (already.some((other) => other.action.id === action.id)) {
        throw new Error(`"${action.id}" is subscribed to "${event.name}" twice`)
      }
      subscriptions[event.name] = [...already, subscription]
    }
  }
  return {
    kind: 'app',
    plugins: definition.plugins,
    services: definition.services ?? {},
    bind,
    principal: definition.principal,
    log: definition.log,
    runners: definition.runners ?? {},
    defaultRunner: defaultRunnerOf(definition.runners, definition.defaultRunner),
    actions,
    resources,
    parts,
    topics,
    threads,
    events,
    subscriptions,
    pluginOf,
    pluginOfResource,
    pluginOfThread,
    middleware: definition.middleware ?? [],
    guards: definition.guards ?? [],
    onStart: definition.onStart,
    onStop: definition.onStop,
    transactions: transactionsOf(definition.plugins),
  } as App<Plugins, Services, Runners>
}

/**
 * Which runner a `schedule` with no class named lands on.
 *
 * One runner is its own default. Several without a declared default is a
 * composition that cannot answer the question, and the answer must not be
 * "whichever was written first" — an app that gained a Temporal runner would
 * silently keep sending everything to BullMQ, or silently stop.
 */
function defaultRunnerOf(
  runners: Record<string, Runner> | undefined,
  declared: string | undefined,
): string | undefined {
  const names = Object.keys(runners ?? {})

  if (declared !== undefined) {
    if (!names.includes(declared)) {
      throw new Error(
        `defaultRunner is "${declared}", which is not a runner in this app. ` +
          `Declared runners: ${names.length > 0 ? names.join(', ') : 'none'}.`,
      )
    }
    return declared
  }

  if (names.length > 1) {
    throw new Error(
      `This app declares ${names.length} runners (${names.join(', ')}) and no defaultRunner. ` +
        `Pass defaultRunner to defineApp, or schedule with an explicit ` +
        `{ runner } every time.`,
    )
  }

  return names[0]
}

/**
 * Every service a plugin `requires` is one the app opens.
 *
 * The compiler already refuses an app missing one. This is for the app it
 * cannot see: a plugin widened to `AnyPlugin`, or composed in JavaScript,
 * which would otherwise boot and fail at the first `ctx.services` read.
 */
function assertRequiredServices(
  plugins: readonly AnyPlugin[],
  services: ServiceRecord,
  bind: Readonly<Record<string, ServiceRecord>>,
): void {
  for (const plugin of plugins) {
    for (const key of Object.keys(plugin.requires)) {
      const bound = bind[plugin.id]
      if (!(bound && Object.hasOwn(bound, key)) && !Object.hasOwn(services, key)) {
        throw new Error(
          `Plugin "${plugin.id}" requires the service "${key}", which this app does not open. ` +
            `Add it to defineApp({ services: { ${key} } }), or bind one for this plugin.`,
        )
      }
    }
  }
}

/**
 * `bind`, checked against what is installed. A binding for a plugin the app
 * does not install, or for a key the plugin does not require, would be read
 * by nothing: far more likely a typo or a rename than an intention.
 */
function bindingsOf(
  plugins: readonly AnyPlugin[],
  bind: Readonly<Record<string, unknown>>,
): Readonly<Record<string, ServiceRecord>> {
  const bindings: Record<string, ServiceRecord> = {}
  for (const [pluginId, bound] of Object.entries(bind)) {
    if (bound === undefined) continue
    if (typeof bound !== 'object' || bound === null) {
      throw new Error(`bind for plugin "${pluginId}" must map service keys to services`)
    }
    const plugin = plugins.find((candidate) => candidate.id === pluginId)
    if (!plugin) {
      throw new Error(`bind names plugin "${pluginId}", which is not in this app`)
    }
    const services: ServiceRecord = {}
    for (const [key, service] of Object.entries(bound)) {
      if (!Object.hasOwn(plugin.requires, key)) {
        throw new Error(
          `bind gives plugin "${pluginId}" a "${key}" service, which it does not require`,
        )
      }
      if (service === undefined) continue
      if (!isService(service)) {
        throw new Error(`bind gives plugin "${pluginId}" a "${key}" that is not a defineService`)
      }
      services[key] = service
    }
    bindings[pluginId] = services
  }
  return bindings
}

/**
 * One service instance, listed once, under one name.
 *
 * Listing the same instance twice is not a second service — starts are counted,
 * so it would open once and close once, and the composition would read as two
 * connections where there is one. Two distinct services sharing a `name` is the
 * mirror image: harmless at runtime and unreadable in the lifecycle error that
 * eventually names one of them.
 */
function assertDistinctServices(services: Record<string, AnyService | Runner>): void {
  const instances = new Map<AnyService | Runner, string>()
  const names = new Map<string, string>()

  for (const [key, service] of Object.entries(services)) {
    if (service.name === undefined) continue
    const listedAs = instances.get(service)
    if (listedAs) {
      throw new Error(
        `Service "${service.name}" is listed twice, as "${listedAs}" and "${key}". ` +
          `One instance opens once; list it under a single name.`,
      )
    }
    instances.set(service, key)

    const named = names.get(service.name)
    if (named) {
      throw new Error(
        `Services "${named}" and "${key}" are both named "${service.name}". ` +
          `Give each defineService a distinct name so lifecycle errors identify one.`,
      )
    }
    names.set(service.name, key)
  }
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

function versionOf(definition: { id: string; version?: number }): number {
  const version = definition.version ?? 1
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(
      `Plugin "${definition.id}" declares version ${version}; a version is a whole number from 1`,
    )
  }
  return version
}
