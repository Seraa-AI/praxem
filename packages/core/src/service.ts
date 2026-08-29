import type { LifecycleContext, LifecycleHooks } from './lifecycle'

/**
 * A long-lived application dependency: opened once, used many times, closed
 * once.
 *
 * The gap this fills is narrow and real. A plugin can open something in
 * `onStart`, and a host can open something around `start()`, but a store
 * factory — called per invocation, precisely so it can bind the principal — has
 * nowhere to put a connection pool. Opening one there is a pool per request;
 * opening one at module scope is a pool nothing closes.
 *
 * Deliberately NOT a plugin. A plugin is a unit of domain capability with a
 * stable id, actions, resources and policy; a pool has none of those. Modelling
 * infrastructure as a plugin would also turn array position into a dependency
 * declaration, which reads as ordering and enforces nothing.
 *
 * Callable at the point of use, so a store factory reads `db()` rather than
 * threading a getter through its options. That must not make the lifecycle
 * implicit: calling one that has not started throws and says what to do about
 * it, rather than returning `undefined` and failing later somewhere unrelated.
 */
export interface Service<Value> extends LifecycleHooks {
  /** Diagnostic only. Used in lifecycle errors and in the use-before-start message. */
  readonly name: string
  /** What sort of thing this is. See `ServiceKind`. */
  readonly kind: ServiceKind
  /** The opened value. Throws if this service has not started. */
  (): Value
}

/**
 * What sort of long-lived thing a service is.
 *
 * Open on purpose. Core gives special meaning to exactly one kind — `runner`,
 * which it knows how to consume from — and treats every other kind as something
 * to open and close on the application's behalf. A collaboration server, a
 * search index, a feature-flag client, a mail transport: if it has a start and
 * a stop, the runtime can manage it, and it does not need core to have heard of
 * it first.
 *
 * The named kinds are conventions rather than a closed set, so an application
 * can say `kind: 'documents'` and have the composition root, the lifecycle
 * errors and the traces all read in its own vocabulary.
 */
export type ServiceKind = 'service' | 'database' | 'runner' | (string & {})

export interface ServiceDefinition<Value> {
  name: string
  /**
   * What sort of thing this is. Defaults to `'service'`.
   *
   * Descriptive, not behavioural — with one exception, `runner`, which
   * `defineRunner` sets and which tells the runtime this is something a
   * consuming process can take work from.
   */
  kind?: ServiceKind
  start(context: LifecycleContext): Value | Promise<Value>
  stop?(value: Value, context: LifecycleContext): void | Promise<void>
}

/** Any service, for the places that hold a collection of them. */
export type AnyService = Service<any>

export type ServiceRecord = Record<string, AnyService>

/**
 * Declares a service. The application lists it under `defineApp({ services })`;
 * the runtime owns when it opens and closes.
 *
 * Starts are reference counted. A service is a module-level export, so two
 * runtimes in one process — which every test file that passes `singleton: false`
 * creates — share the same object. Counting means the second start finds the
 * open pool instead of opening a second one, and the first `close()` does not
 * release a pool the second runtime is still using. It is also what makes
 * "exactly-once start, including concurrent callers" true without a global
 * registry keyed by runtime.
 */
export function defineService<Value>(definition: ServiceDefinition<Value>): Service<Value> {
  let value: Value
  let opened = false
  let users = 0
  // Shared by concurrent starters so two callers await one `start`, and cleared
  // on failure so a later attempt is a real retry rather than the same rejection
  // handed out forever.
  let starting: Promise<void> | undefined

  const service = (() => {
    if (!opened) {
      throw new Error(
        `Service "${definition.name}" was used before it started. ` +
          `Add it to defineApp({ services }), and use it inside a request or a lifecycle ` +
          `hook rather than at module scope.`,
      )
    }
    return value
  }) as {
    (): Value
    name: string
    kind: ServiceKind
    onStart: LifecycleHooks['onStart']
    onStop: LifecycleHooks['onStop']
  }

  // A function already has a read-only `name` from its binding, which would
  // otherwise report the enclosing variable rather than the declared name.
  Object.defineProperty(service, 'name', {
    value: definition.name,
    enumerable: true,
    writable: false,
  })
  service.kind = definition.kind ?? 'service'

  service.onStart = async (context: LifecycleContext) => {
    if (opened) {
      users += 1
      return
    }
    if (starting) {
      await starting
      users += 1
      return
    }

    starting = (async () => {
      value = await definition.start(context)
      opened = true
    })().finally(() => {
      starting = undefined
    })

    await starting
    users += 1
  }

  service.onStop = async (context: LifecycleContext) => {
    // Only the last user closes.
    //
    // The zero case is a floor rather than a scenario: `Lifecycle` stops only
    // what it recorded as started, so this does not fire today. It keeps a
    // caller that stops twice from driving the count negative and then
    // releasing a pool another runtime is still holding.
    if (users === 0) return
    users -= 1
    if (users > 0) return

    const released = value
    opened = false
    value = undefined as Value
    await definition.stop?.(released, context)
  }

  return service as Service<Value>
}

/**
 * The services an app declared, in declaration order, as lifecycle entries.
 *
 * Declaration order rather than a dependency graph: a graph is the right answer
 * only once services depend on each other, and until one does it is a solver
 * standing where a list would do. The order is visible at the composition root,
 * which is the property that matters.
 */
export function serviceHooks(
  services: ServiceRecord | undefined,
): ReadonlyArray<{ name: string } & LifecycleHooks> {
  return Object.entries(services ?? {}).map(([key, service]) => ({
    // Keyed name, because that is what the reader of `services: { db }` sees.
    // The declared name still carries the diagnostic, and the two agreeing is
    // the common case.
    name: `${service.kind} ${key}`,
    // Wrapped rather than passed through: `LifecycleHooks` declares both
    // optional, and `defineService` always supplies them.
    onStart: (context) => service.onStart?.(context),
    onStop: (context) => service.onStop?.(context),
  }))
}
