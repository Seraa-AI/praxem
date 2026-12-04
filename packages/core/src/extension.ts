import type { Action } from './action'
import type { Guard } from './guard'
import type { LifecycleHooks } from './lifecycle'
import type { Middleware } from './middleware'
import type { ProcessRole } from './praxem'
import type { AnyPlugin } from './plugin'
import type { Resource } from './resource'
import type { InferIn, InferOut, StandardSchemaV1 } from './schema'

/**
 * Typed metadata an application attaches to the things Praxem already declares.
 *
 * Core gives an extension a place to live, a validation step and a typed way
 * back out. It never interprets one: what `seraa.integration` means is Seraa's
 * business, and an extension nobody consumes is carried without changing how
 * anything executes. → `docs/ideas/praxem-plugin-extensions.md`
 */
export type ExtensionTarget = 'plugin' | 'action' | 'resource'

/** The declaration each target kind is looked up on. */
export type ExtensionTargetOf<T extends ExtensionTarget> = T extends 'plugin'
  ? AnyPlugin
  : T extends 'action'
    ? Action<any, any, any, any>
    : T extends 'resource'
      ? Resource<any, any, any, any>
      : never

/** A JSON value: what a public projection is allowed to produce. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined }

export interface ExtensionDefinition<
  Id extends string,
  S extends StandardSchemaV1,
  T extends ExtensionTarget,
  Public extends JsonValue,
  Server = never,
> {
  /**
   * Namespaced and stable — `seraa.integration`, never `integration`.
   *
   * The id is the extension's identity, not the object returned here. Two
   * copies of the package defining it read each other's attachments, because a
   * lookup goes by id; installing both copies in one app is refused, because
   * nothing would say which schema stands.
   */
  id: Id
  /** Validates every payload before the app serves a request. */
  schema: S
  /** What this extension may be attached to. Defaults to `['plugin']`. */
  targets?: readonly T[]
  /**
   * The fields a caller outside the server may see, as JSON.
   *
   * Absent means none: a schema-valid payload is not thereby safe to send to a
   * browser, so publication is something an extension opts into field by field
   * rather than something core infers by stripping what looks unsafe.
   */
  public?: (value: InferOut<S>) => Public
  /**
   * Whether correctness depends on a host acting on this extension.
   *
   * A metadata-only extension is carried whether or not anything reads it. One
   * that, say, decides authorization must not be: an app attaching it to a
   * process that cannot honour it fails at construction, naming it, instead of
   * serving requests with the rule silently absent.
   */
  requiresHost?: boolean
  /**
   * The server-only half each attachment may carry, as a `serverBinding<T>()`.
   *
   * For behaviour that differs per plugin and must never reach a browser — an
   * OAuth driver, a watcher, a webhook decoder. Kept apart from the payload:
   * it is not validated, frozen or projected, and it is built from the app's
   * services rather than imported, so a plugin cannot open a connection the
   * application never declared. Plugin-level only.
   */
  server?: ServerBinding<Server>
}

/**
 * What a payload's server half is built from: the app's services, typed by the
 * parameter annotation exactly as a plugin's `store` is, so `defineApp` refuses
 * an app that does not open what the binding needs.
 */
export interface ServerAttachment<Server, Requires extends object> {
  server: (services: Requires) => Server
}

/** Only an extension that declares a server half, attached to plugins, takes one. */
type ServerArgs<Server, T extends ExtensionTarget, Requires extends object> = [Server] extends [
  never,
]
  ? []
  : [Exclude<T, 'plugin'>] extends [never]
    ? [server?: ServerAttachment<Server, Requires>]
    : []

/** One plugin's server half, held until something first asks for it. */
interface Binder<Server> {
  // Method syntax on purpose: the factory was typed by its own `Requires`, and
  // what calls it holds only the app's services as a whole.
  build(services: object): Server
}

/** Anything holding the app a binding is resolved against: a `Runtime`. */
export interface ServicesSource {
  readonly app: { readonly services: object }
}

/**
 * The type of an extension's server half, and the only way to read it.
 *
 * ```ts
 * export const integrationServer = serverBinding<IntegrationServer>()
 * export const integration = definePluginExtension({ id, schema, server: integrationServer })
 *
 * // in a host adapter, holding the runtime:
 * integrationServer.of(plugin, runtime)?.watcher
 * ```
 *
 * A value of its own rather than a method on the extension, so an extension
 * can still be held as "some extension" without its server type in the way.
 */
export interface ServerBinding<Server> {
  readonly kind: 'server-binding'
  /**
   * The plugin's server half, built from this runtime's services on first
   * read and kept for as long as those services are. `undefined` when the
   * plugin attached the extension without one.
   *
   * Read it from a lifecycle hook or a request, not at module scope: building
   * may touch a service that only opens at `start()`.
   */
  of(plugin: AnyPlugin, source: ServicesSource): Server | undefined
  /** Records an attachment's factory. Called by the extension, not by applications. */
  hold(attachment: object, binder: Binder<Server>): void
  /** Associates a held attachment with the plugin it was registered on. */
  register(attachment: object, plugin: object): void
}

export function serverBinding<Server>(): ServerBinding<Server> {
  const held = new WeakMap<object, Binder<Server>>()
  const onPlugin = new WeakMap<object, Binder<Server>>()
  // Keyed by the services object, so two runtimes over one app share a binding
  // and two apps with different services never do.
  const built = new WeakMap<object, WeakMap<object, Server>>()

  return {
    kind: 'server-binding',
    hold: (attachment, binder) => void held.set(attachment, binder),
    register: (attachment, plugin) => {
      const binder = held.get(attachment)
      if (binder) onPlugin.set(plugin, binder)
    },
    of: (plugin, source) => {
      const binder = onPlugin.get(plugin)
      if (!binder) return undefined
      const services = source.app.services
      let forServices = built.get(services)
      if (!forServices) {
        forServices = new WeakMap()
        built.set(services, forServices)
      }
      if (forServices.has(plugin)) return forServices.get(plugin)
      const server = binder.build(services)
      forServices.set(plugin, server)
      return server
    },
  }
}

export interface Extension<
  Id extends string = string,
  S extends StandardSchemaV1 = StandardSchemaV1,
  T extends ExtensionTarget = ExtensionTarget,
  Public extends JsonValue = JsonValue,
  Server = never,
> {
  /**
   * Attaches a payload, and its server half when the extension declares one.
   * Validated in `definePlugin`, or at start when the schema is async.
   */
  <Requires extends object = Record<never, never>>(
    payload: InferIn<S>,
    ...server: ServerArgs<Server, T, Requires>
  ): ExtensionAttachment<T, Requires>
  readonly kind: 'extension'
  readonly id: Id
  readonly schema: S
  readonly targets: readonly T[]
  readonly requiresHost: boolean
  readonly public: ((value: InferOut<S>) => Public) | undefined
  /** The validated payload, or `undefined` when this target has none. */
  get(target: ExtensionTargetOf<T>): InferOut<S> | undefined
  /** The validated payload, or an error naming the extension and the target. */
  require(target: ExtensionTargetOf<T>): InferOut<S>
}

export type AnyExtension = Extension<string, StandardSchemaV1, any, any>

/** A server half is refused, in the types, on an extension that targets more than plugins. */
type ServerOnPlugins<T extends ExtensionTarget, Server> = [Server] extends [never]
  ? unknown
  : [Exclude<T, 'plugin'>] extends [never]
    ? unknown
    : { server: never }

/** An extension payload waiting to be attached to a plugin, action or resource. */
export interface ExtensionAttachment<
  T extends ExtensionTarget = ExtensionTarget,
  Requires extends object = Record<never, never>,
> {
  readonly kind: 'extension-attachment'
  readonly extension: AnyExtension
  readonly payload: unknown
  /** Hands the server half, if any, to the plugin it is registered on. */
  readonly register?: (plugin: object) => void
  /**
   * Phantom and contravariant: the services this attachment's server half was
   * typed against. A plugin's attachments combine into an intersection, which
   * `defineApp` requires the app to open. Never populated.
   */
  readonly _requires?: (services: Requires) => void
  /**
   * Phantom and contravariant, so an attachment fits a slot only if its
   * extension supports that target: an `'action'`-only extension in a plugin's
   * `extensions` is a compile error, while one supporting both fits either.
   * Never populated.
   */
  readonly _target?: (target: T) => void
}

/**
 * What a process does about an extension: the adapter that binds it to existing
 * runtime hooks.
 *
 * Every contribution goes through a mechanism Praxem already has — guards,
 * middleware, lifecycle hooks — rather than a parallel engine, so an
 * extension's behaviour meets the same ordering, rollback and authorization as
 * anything written by hand. An adapter reads its extension's payloads with the
 * extension's own `get`: a guard receives the action and plugin, and anything
 * else can close over the app it was built for.
 *
 * Hosts are applied in extension-id order, never in the order they were
 * listed, so reordering `extensionHosts` cannot change which middleware wraps
 * which. Guards from every host must all admit a call, which makes their order
 * irrelevant to the answer: an adapter can refuse, and can never grant what an
 * app or plugin guard refused.
 */
export interface ExtensionHost extends LifecycleHooks {
  readonly extension: AnyExtension
  /** Checked on every invocation and discovery read, before the app's guards. */
  readonly guards?: readonly Guard[]
  /**
   * Wraps every invocation and discovery read, inside the deployment's
   * middleware and outside the app's.
   */
  readonly middleware?: readonly Middleware[]
  /**
   * The process roles whose lifecycle runs this host's `onStart` and `onStop`.
   * Every role when absent.
   *
   * A watcher or poller wants `['worker', 'combined']`: run in every role, it
   * runs once per web replica as well, and each copy acts on the same events.
   * Guards and middleware ignore this — a call is authorized the same way
   * whichever process receives it.
   *
   * Hooks start after every plugin's and stop before them, so a watcher finds
   * the app's services open and is gone before they close.
   */
  readonly roles?: readonly ProcessRole[]
}

/** Hosts in the one order they are applied in. */
export function orderedExtensionHosts(hosts: readonly ExtensionHost[]): ExtensionHost[] {
  return [...hosts].sort((a, b) =>
    a.extension.id < b.extension.id ? -1 : a.extension.id > b.extension.id ? 1 : 0,
  )
}

/** A payload that failed its schema, or an attachment that cannot stand. */
export class ExtensionError extends Error {
  readonly extensionId: string
  readonly target: string
  readonly issues: readonly StandardSchemaV1.Issue[]

  constructor(
    extensionId: string,
    target: string,
    message: string,
    issues: readonly StandardSchemaV1.Issue[] = [],
  ) {
    super(`Extension "${extensionId}" on ${target}: ${message}`)
    this.name = 'ExtensionError'
    this.extensionId = extensionId
    this.target = target
    this.issues = issues
  }
}

const NAMESPACED = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/
const TARGETS: readonly ExtensionTarget[] = ['plugin', 'action', 'resource']

export function definePluginExtension<
  const Id extends string,
  S extends StandardSchemaV1,
  T extends ExtensionTarget = 'plugin',
  Public extends JsonValue = never,
  Server = never,
>(
  definition: ExtensionDefinition<Id, S, T, Public, Server> & ServerOnPlugins<T, Server>,
): Extension<Id, S, T, Public, Server> {
  if (!NAMESPACED.test(definition.id)) {
    throw new Error(
      `Extension id "${definition.id}" must be namespaced, like "acme.${definition.id}", ` +
        'so two packages cannot claim the same name by accident.',
    )
  }
  const targets = (definition.targets ?? ['plugin']) as readonly T[]
  if (targets.length === 0) throw new Error(`Extension "${definition.id}" declares no targets.`)
  for (const target of targets) {
    if (!TARGETS.includes(target)) {
      throw new Error(`Extension "${definition.id}" declares unknown target "${String(target)}".`)
    }
  }

  const binding = definition.server
  if (binding && targets.some((target) => target !== 'plugin')) {
    throw new Error(
      `Extension "${definition.id}" declares a server half, which only a plugin can carry; ` +
        'its targets must be ["plugin"].',
    )
  }

  const extension = ((payload: unknown, server?: ServerAttachment<Server, object>) => {
    const attachment = {
      kind: 'extension-attachment',
      extension,
      payload,
      ...(binding && server
        ? { register: (plugin: object) => binding.register(attachment, plugin) }
        : {}),
    }
    if (binding && server) binding.hold(attachment, { build: server.server })
    return attachment
  }) as unknown as Extension<Id, S, T, Public, Server>

  const lookup = (target: object): Entry | undefined => entriesOf(target)?.get(definition.id)

  Object.assign(extension, {
    kind: 'extension',
    id: definition.id,
    schema: definition.schema,
    targets: Object.freeze([...targets]),
    requiresHost: definition.requiresHost ?? false,
    public: definition.public,
    get: (target: object) => {
      const entry = lookup(target)
      return entry ? settled(entry, definition.id, target) : undefined
    },
    require: (target: object) => {
      const entry = lookup(target)
      if (!entry) {
        throw new ExtensionError(definition.id, describeTarget(target), 'not attached')
      }
      return settled(entry, definition.id, target)
    },
  })
  // Identity fields are read-only: an extension whose schema could be swapped
  // after attachments were validated against it would make validation a lie.
  for (const field of ['kind', 'id', 'schema', 'targets', 'requiresHost', 'public'] as const) {
    Object.defineProperty(extension, field, { writable: false })
  }
  return extension
}

// ---------------------------------------------------------------------------
// Registration — called by definePlugin once identities are assigned
// ---------------------------------------------------------------------------

type Entry =
  | { readonly status: 'valid'; readonly extension: AnyExtension; readonly value: unknown }
  | { readonly status: 'pending'; readonly extension: AnyExtension; readonly done: Promise<void> }
  | { readonly status: 'invalid'; readonly extension: AnyExtension; readonly error: ExtensionError }

/**
 * Where validated payloads live: on the declaration itself, under a registered
 * symbol, so a second copy of core reads what the first wrote. Non-enumerable,
 * so it never appears in a spread, a manifest or a serialized declaration.
 */
const ENTRIES = Symbol.for('praxem.extensions')

function entriesOf(target: object): Map<string, Entry> | undefined {
  return (target as { [ENTRIES]?: Map<string, Entry> })[ENTRIES]
}

/**
 * Validate and store every attachment on one declaration.
 *
 * Synchronous schemas settle here, so a bad payload throws from `definePlugin`
 * with the declaration named. An async schema cannot, and leaves a pending
 * entry for `validateExtensions` to await before the app serves anything.
 */
export function registerExtensions<T extends ExtensionTarget, Requires extends object>(
  kind: ExtensionTarget,
  target: object,
  identity: string,
  attachments: readonly ExtensionAttachment<T, Requires>[] | undefined,
): void {
  if (!attachments || attachments.length === 0) return
  if (entriesOf(target)) {
    throw new Error(`${identity} is already registered; a declaration belongs to one plugin.`)
  }

  const entries = new Map<string, Entry>()
  Object.defineProperty(target, ENTRIES, { value: entries, enumerable: false })

  for (const attachment of attachments) {
    if (attachment?.kind !== 'extension-attachment') {
      throw new Error(
        `${identity} lists something in "extensions" that is not an extension payload.`,
      )
    }
    const { extension, payload } = attachment
    if (!extension.targets.includes(kind)) {
      throw new ExtensionError(
        extension.id,
        identity,
        `cannot be attached to a ${kind}; it supports ${extension.targets.join(', ')}`,
      )
    }
    // No merge semantics in the first version: two payloads for one extension
    // on one declaration is a mistake far more often than an intention, and any
    // rule for combining them would be a policy core has no business choosing.
    if (entries.has(extension.id)) {
      throw new ExtensionError(extension.id, identity, 'is attached more than once')
    }
    // Server halves are held by the extension's binding, not in `entries`, so
    // nothing that reads payloads — `get`, a projection — can reach one.
    if (kind === 'plugin') attachment.register?.(target)

    const result = extension.schema['~standard'].validate(payload)
    if (result instanceof Promise) {
      const done = result.then(
        (settledResult) => {
          entries.set(extension.id, settle(extension, identity, settledResult))
        },
        (cause: unknown) => {
          const error = new ExtensionError(extension.id, identity, `schema threw: ${String(cause)}`)
          entries.set(extension.id, { status: 'invalid', extension, error })
        },
      )
      entries.set(extension.id, { status: 'pending', extension, done })
    } else {
      const entry = settle(extension, identity, result)
      if (entry.status === 'invalid') throw entry.error
      entries.set(extension.id, entry)
    }
  }
}

function settle(
  extension: AnyExtension,
  identity: string,
  result: StandardSchemaV1.Result<unknown>,
): Entry {
  if (result.issues) {
    const detail = result.issues.map(formatIssue).join('; ') || 'invalid payload'
    return {
      status: 'invalid',
      extension,
      error: new ExtensionError(extension.id, identity, detail, result.issues),
    }
  }
  return { status: 'valid', extension, value: deepFreeze(result.value) }
}

function settled(entry: Entry, extensionId: string, target: object): unknown {
  switch (entry.status) {
    case 'valid':
      return entry.value
    case 'invalid':
      throw entry.error
    case 'pending':
      throw new ExtensionError(
        extensionId,
        describeTarget(target),
        'has an asynchronous schema and has not been validated yet. ' +
          'Start the runtime (praxem.start()) or await validateExtensions(app) first.',
      )
  }
}

/** Every attachment in an app, with the declaration it is on. */
export interface ExtensionSite {
  readonly target: ExtensionTarget
  /** Plugin id, action id or resource type. */
  readonly id: string
  readonly declaration: object
}

/** The parts of an app extensions are read from. */
export interface ExtensionApp {
  plugins: readonly AnyPlugin[]
  actions: Record<string, Action<any, any, any, any>>
  resources: Record<string, Resource<any, any, any, any>>
}

export function extensionSites(app: ExtensionApp): ExtensionSite[] {
  return [
    ...app.plugins.map((plugin) => ({
      target: 'plugin' as const,
      id: plugin.id,
      declaration: plugin,
    })),
    ...Object.entries(app.actions).map(([id, action]) => ({
      target: 'action' as const,
      id,
      declaration: action,
    })),
    ...Object.entries(app.resources).map(([id, resource]) => ({
      target: 'resource' as const,
      id,
      declaration: resource,
    })),
  ]
}

/** The distinct extensions an app's declarations carry, keyed by id. */
export function extensionsIn(sites: readonly ExtensionSite[]): Map<string, AnyExtension> {
  const found = new Map<string, AnyExtension>()
  for (const site of sites) {
    for (const entry of entriesOf(site.declaration)?.values() ?? []) {
      const existing = found.get(entry.extension.id)
      if (existing && existing !== entry.extension) {
        throw new Error(
          `Two different definitions of extension "${entry.extension.id}" are installed in this ` +
            'app. This usually means two copies of the package that defines it; deduplicate it ' +
            'so one schema stands.',
        )
      }
      found.set(entry.extension.id, entry.extension)
    }
  }
  return found
}

/**
 * Await every asynchronous payload validation in the app, then throw the first
 * failure. `praxem.start()` does this before anything opens; call it yourself
 * when driving `createRuntime` directly with async schemas.
 */
export async function validateExtensions(app: ExtensionApp): Promise<void> {
  await pendingExtensionValidation(app)
}

/**
 * The same, without a tick when nothing is pending: `undefined` if every
 * payload is settled, so a start whose schemas are all synchronous opens its
 * storage in the same turn it always has. Throws if a settled payload failed.
 */
export function pendingExtensionValidation(app: ExtensionApp): Promise<void> | undefined {
  const sites = extensionSites(app)
  const pending: Promise<void>[] = []
  for (const site of sites) {
    for (const entry of entriesOf(site.declaration)?.values() ?? []) {
      if (entry.status === 'pending') pending.push(entry.done)
      if (entry.status === 'invalid') throw entry.error
    }
  }
  if (pending.length === 0) return undefined
  return Promise.all(pending).then(() => pendingExtensionValidation(app))
}

/**
 * Refuse a process that cannot honour an extension the app depends on.
 * Called by `createPraxem` before any route exists.
 */
export function assertExtensionHosts(
  sites: readonly ExtensionSite[],
  hosts: readonly ExtensionHost[],
): void {
  const hosted = new Set<string>()
  for (const host of hosts) {
    if (hosted.has(host.extension.id)) {
      throw new Error(
        `Extension "${host.extension.id}" has two hosts. Which one applies cannot depend on ` +
          'the order they were listed in; register one.',
      )
    }
    hosted.add(host.extension.id)
  }

  const missing = [...extensionsIn(sites).values()]
    .filter((extension) => extension.requiresHost && !hosted.has(extension.id))
    .map((extension) => extension.id)
  if (missing.length > 0) {
    throw new Error(
      `This app attaches extension(s) that require host support this process does not ` +
        `provide: ${missing.join(', ')}. Pass a host for each in createPraxem({ extensionHosts }).`,
    )
  }
}

// ---------------------------------------------------------------------------
// Public projection
// ---------------------------------------------------------------------------

/** What an app publishes about its extensions, keyed by target then extension id. */
export interface ExtensionProjection {
  plugins: Record<string, Record<string, JsonValue>>
  actions: Record<string, Record<string, JsonValue>>
  resources: Record<string, Record<string, JsonValue>>
}

export interface ProjectExtensionsOptions {
  /**
   * Which entries this caller may see. Projection publishes only what an
   * extension selected; whether *this* caller may see it is still the host's
   * policy, and leaving this out publishes every public entry.
   */
  include?: (entry: { target: ExtensionTarget; id: string; extensionId: string }) => boolean
}

/**
 * The public face of every extension in an app, for a host to serve as a
 * catalogue. Opt-in at both ends: only extensions with a `public` selector
 * appear, and the host decides where and to whom this is served. The existing
 * action manifest is unchanged.
 */
export function projectExtensions(
  app: ExtensionApp,
  options: ProjectExtensionsOptions = {},
): ExtensionProjection {
  const projection: ExtensionProjection = { plugins: {}, actions: {}, resources: {} }

  for (const site of extensionSites(app)) {
    for (const entry of entriesOf(site.declaration)?.values() ?? []) {
      const select = entry.extension.public
      if (!select) continue
      if (
        options.include &&
        !options.include({ target: site.target, id: site.id, extensionId: entry.extension.id })
      ) {
        continue
      }
      const value = settled(entry, entry.extension.id, site.declaration)
      const identity = `${site.target} "${site.id}"`
      const projected = select(value) as unknown
      assertJson(projected, entry.extension.id, identity, '')
      const bucket = (projection[`${site.target}s`][site.id] ??= {})
      bucket[entry.extension.id] = projected as JsonValue
    }
  }
  return projection
}

/**
 * A projection crosses the wire, so it must survive JSON unchanged. Checked
 * rather than coerced: a function or class instance in a public selector is a
 * bug in that selector, and stripping it would hide the bug and keep shipping
 * whatever else that object happened to hold.
 */
function assertJson(value: unknown, extensionId: string, identity: string, path: string): void {
  const fail = (what: string) => {
    throw new ExtensionError(
      extensionId,
      identity,
      `public projection is not JSON-safe at "${path || '(root)'}": ${what}`,
    )
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(`non-finite number ${value}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJson(item, extensionId, identity, `${path}[${index}]`))
    return
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null)
      fail(`${proto?.constructor?.name ?? 'object'} instance`)
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      assertJson(item, extensionId, identity, path ? `${path}.${key}` : key)
    }
    return
  }
  fail(typeof value)
}

// ---------------------------------------------------------------------------

function describeTarget(target: object): string {
  const declaration = target as { kind?: string; id?: string; type?: string }
  switch (declaration.kind) {
    case 'plugin':
      return `plugin "${declaration.id}"`
    case 'action':
      return `action "${declaration.id}"`
    case 'resource':
      return `resource "${declaration.type}"`
    default:
      return 'an unknown declaration'
  }
}

function deepFreeze<V>(value: V): V {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const item of Object.values(value)) deepFreeze(item)
  }
  return value
}

function formatIssue(issue: StandardSchemaV1.Issue): string {
  const path = issue.path
    ?.map((segment) => (typeof segment === 'object' ? String(segment.key) : String(segment)))
    .join('.')
  return path ? `${path}: ${issue.message}` : issue.message
}
