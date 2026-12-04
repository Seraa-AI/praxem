import type { ActionEffect } from './action'
import type { ActionContext } from './context'
import type { Surface } from './guard'

/**
 * What is being invoked, for middleware that decides whether it may proceed.
 *
 * `kind` separates an action call from a discovery read: both are access paths
 * that authorization has to cover, and a check that only guards actions leaves
 * `list` and `resolve` open — reading someone else's records is a breach even
 * when nothing is written.
 */
export interface InvocationMeta {
  kind: 'action' | 'discovery'
  /** `todos.create`, or `todo.list` for discovery. */
  id: string
  pluginId: string
  effect: ActionEffect
  describe: string | undefined
  /** A person through an interface, or a model through a tool call. */
  surface: Surface
}

/**
 * Middleware wraps an invocation. It runs before the work, may call it, and
 * sees what came back.
 *
 * Wrapping rather than vetoing is deliberate. A predicate that only returns
 * true or false cannot time a call, attach a trace, log what an action decided,
 * release a lock in a `finally`, or replace a result with a cached one — and
 * every one of those turns up shortly after authorization does.
 *
 * Whether a caller may reach an action at all is a `Guard`'s question instead:
 * guards run before input validation, and answer `can`, `tools` and
 * `manifest` too, which a wrapper around the work cannot. Middleware remains
 * the place for a rule that needs the parsed input.
 *
 * ```ts
 * const requireUser: Middleware = async (ctx, next) => {
 *   if (!ctx.principal.userId) throw new RuntimeError('unauthorized', 'Sign in required')
 *   return next()
 * }
 * ```
 *
 * Denying is a throw, not a return value: an action that must not run must not
 * be able to continue by accident, and a thrown `RuntimeError` already carries
 * the code the transports map to a status.
 */
export type Middleware<Facilities extends object = Record<never, never>> = (
  ctx: MiddlewareContext<Facilities>,
  next: () => Promise<unknown>,
) => Promise<unknown>

export type MiddlewareContext<Facilities extends object = Record<never, never>> =
  ActionContext<Facilities> & {
    invocation: InvocationMeta
    /** Validated input, exactly as the action will receive it. */
    input: unknown
  }

/**
 * Compose a chain into a single call, outermost first.
 *
 * Order is app, then plugin, then action — broad policy on the outside, so a
 * plugin cannot escape an app-wide rule by ordering its own middleware first.
 */
export function chainMiddleware<Facilities extends object>(
  middleware: readonly Middleware<Facilities>[],
  ctx: MiddlewareContext<Facilities>,
  run: () => Promise<unknown>,
): () => Promise<unknown> {
  return middleware.reduceRight<() => Promise<unknown>>(
    (next, layer) => () => layer(ctx, next),
    run,
  )
}

/**
 * Apply middleware only to invocations matching a predicate.
 *
 * The escape hatch, for rules that key off something other than which plugin is
 * being called — an effect, a discovery read, an action id pattern. For the
 * common case of "everywhere except these plugins", use `scope`, which names
 * plugins by reference rather than by string.
 */
export function when<Facilities extends object>(
  matches: (invocation: InvocationMeta) => boolean,
  ...middleware: readonly Middleware<Facilities>[]
): Middleware<Facilities> {
  return (ctx, next) =>
    matches(ctx.invocation) ? chainMiddleware(middleware, ctx, next)() : next()
}

/** `when`, inverted: run everywhere except where this matches. */
export function unless<Facilities extends object>(
  matches: (invocation: InvocationMeta) => boolean,
  ...middleware: readonly Middleware<Facilities>[]
): Middleware<Facilities> {
  return when((invocation) => !matches(invocation), ...middleware)
}

/** Attached to a scoped middleware so `defineApp` can check the names resolve. */
export const SCOPED_PLUGINS = Symbol.for('praxem.scopedPlugins')

export interface ScopeOptions {
  /** Only these plugins. */
  only?: readonly { id: string }[]
  /** Everything except these. */
  except?: readonly { id: string }[]
}

export interface ScopedMiddleware<Facilities extends object> extends Middleware<Facilities> {
  readonly [SCOPED_PLUGINS]: readonly string[]
}

/**
 * Apply middleware to some plugins, naming them by reference.
 *
 * ```ts
 * defineApp({
 *   plugins: [sessionPlugin, todosPlugin, billingPlugin],
 *   middleware: [audit, scope(requireSession, { except: [sessionPlugin] })],
 * })
 * ```
 *
 * Three properties, each of which a predicate on a plugin id string gives up:
 *
 *  - **Refactor-safe.** The plugin is a value. Rename its id and this follows;
 *    delete the plugin and this stops compiling.
 *  - **Checked at boot.** `defineApp` rejects a scope naming a plugin that is
 *    not installed, so an exemption left behind after a plugin was removed is a
 *    startup error rather than a rule that silently covers nothing.
 *  - **Reads in one direction.** "requireSession, except sessionPlugin" —
 *    rather than a predicate the reader has to invert in their head.
 *
 * The default stays the safe one either way: with `except`, a plugin added next
 * month arrives covered, and the exemption list is the answer to "what is
 * reachable without a session?"
 *
 * Exemptions belong here, where the app is assembled, rather than on the plugin.
 * A plugin that could declare itself exempt would be a plugin granting itself
 * permission.
 */
export function scope<Facilities extends object>(
  middleware: Middleware<Facilities>,
  options: ScopeOptions,
): ScopedMiddleware<Facilities> {
  const only = options.only?.map((plugin) => plugin.id)
  const except = options.except?.map((plugin) => plugin.id) ?? []

  const scoped: Middleware<Facilities> = (ctx, next) => {
    const { pluginId } = ctx.invocation
    if (except.includes(pluginId)) return next()
    if (only && !only.includes(pluginId)) return next()
    return middleware(ctx, next)
  }

  return Object.defineProperty(scoped, SCOPED_PLUGINS, {
    value: [...(only ?? []), ...except],
    enumerable: false,
  }) as ScopedMiddleware<Facilities>
}

/** The plugin ids a middleware was scoped to, if any. Used by `defineApp`. */
export function scopedPlugins(middleware: Middleware<any>): readonly string[] {
  const scoped = middleware as Partial<ScopedMiddleware<any>>
  return scoped[SCOPED_PLUGINS] ?? []
}
