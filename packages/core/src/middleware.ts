import type { ActionEffect } from './action'
import type { ActionContext } from './context'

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
}

/**
 * Middleware wraps an invocation. It runs before the work, may call it, and
 * sees what came back.
 *
 * Wrapping rather than vetoing is deliberate. A guard that only returns
 * true or false cannot time a call, attach a trace, log what an action decided,
 * release a lock in a `finally`, or replace a result with a cached one — and
 * every one of those turns up shortly after authorization does.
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
 * Apply middleware only to invocations that match.
 *
 * The case that forces this is authentication: a rule like "every call needs a
 * session" belongs to the whole app, but the plugin that *creates* sessions
 * cannot be behind it, and neither can a health check. Registering the rule
 * per plugin instead would invert the default — every new plugin would arrive
 * unprotected until someone remembered it — which is the wrong way round for a
 * security rule.
 *
 * ```ts
 * defineApp({
 *   plugins: [sessionPlugin, todosPlugin, billingPlugin],
 *   middleware: [
 *     audit,
 *     unless(({ pluginId }) => pluginId === 'session', requireSession),
 *   ],
 * })
 * ```
 *
 * Exemptions live where the app is assembled, deliberately. A plugin that could
 * declare itself exempt would be a plugin granting itself permission, and the
 * list would no longer answer "what is reachable without a session?" — which is
 * a question somebody eventually has to answer precisely.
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
