import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { spreadIf } from './optional'
import type { Backplane } from './backplane'
import type { Principal, PrincipalResolver } from './context'
import {
  assertExtensionHosts,
  extensionSites,
  orderedExtensionHosts,
  pendingExtensionValidation,
} from './extension'
import type { ExtensionHost } from './extension'
import { callerFor } from './caller'
import type { Caller } from './caller'
import { createRouteHandlers, hostRoute } from './http'
import type { HttpHandlerOptions, RouteHandlers, RouteInput } from './http'
import { createMemoryIdempotencyStore } from './idempotency'
import type { IdempotencyStore } from './idempotency'
import type { JobConsumer, Runner } from './jobs'
import type { AllowedOrigins } from './origin'
import { createMemoryOutbox } from './outbox'
import type { Outbox } from './outbox'
import type { AnyPlugin, App } from './plugin'
import { Lifecycle } from './lifecycle'
import type { LifecycleHooks } from './lifecycle'
import { createRuntime, Runtime } from './runtime'
import { serviceHooks } from './service'
import { consoleSink, createLogger } from './logger'
import type { LogSink } from './logger'
import type { Logger } from './logger'
import type { RuntimeOptions } from './runtime'
import type { ThreadStore } from './thread'
import { createThreadRuntime, ThreadRuntime } from './thread-runtime'
import type { ThreadRuntimeOptions } from './thread-runtime'
import type { TransactionRunner } from './transaction'

/**
 * The durable side of the runtime, as one thing a host swaps.
 *
 * Four ports rather than one because they are genuinely different jobs, and
 * one name because there is no sane application that makes half of them
 * durable: a Redis thread log with an in-memory outbox loses exactly the
 * deliveries the outbox exists to survive. Grouping them means the choice is
 * made once, in the one place that can be reviewed.
 */
export interface Storage {
  backplane: Backplane
  threads: ThreadStore
  outbox: Outbox
  idempotency: IdempotencyStore
  /**
   * How this storage commits, when it knows. Left undefined lets the app's
   * stores answer, which is where a database-backed runner already lives.
   */
  transactions?: TransactionRunner
  /**
   * Open connections this storage needs. Called by `Praxem.start()`, before any
   * plugin hook, so a plugin that reaches for a store finds one that works.
   *
   * Where a storage that cannot be reached fails the boot rather than the first
   * request — which is the difference between a deploy that does not come up
   * and one that comes up broken.
   */
  start?(context: StorageLifecycleContext): Promise<void>
  /** Release connections this storage opened. Called by `Praxem.close()`. */
  close?(): Promise<void>
}

export interface StorageLifecycleContext {
  /** Aborted when shutdown races an in-progress connection attempt. */
  signal: AbortSignal
  /** The same logger used by lifecycle hooks, Actions, and entry points. */
  log: Logger
}

/**
 * Everything in memory: enough to develop and test against, and honest about
 * being neither durable nor shared. Nothing survives a restart and nothing
 * reaches a second process.
 */
export function memoryStorage(): Storage {
  return {
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    outbox: createMemoryOutbox(),
    idempotency: createMemoryIdempotencyStore(),
  }
}

export interface PraxemOptions<A extends App<any> = App<any>> {
  app: A
  /** Defaults to `memoryStorage()`, said out loud rather than discovered. */
  storage?: Storage
  /**
   * Who is asking, for this deployment only.
   *
   * The app declares the resolver, because its rules are written against what
   * that resolver produces. This overrides it — a test harness, an internal
   * admin surface — without rebuilding the app graph. With neither, every
   * caller is `orgId: 'default'` with no user, which is a fine default for a
   * test and a serious one everywhere else, so it warns.
   */
  principal?: PrincipalResolver
  /** Path prefix the HTTP surface is mounted under. Defaults to `/api`. */
  prefix?: string
  onError?: HttpHandlerOptions['onError']
  /** HTTP requests worked on at once before refusing with 503. See `HttpHandlerOptions.maxInFlight`. */
  maxInFlight?: number
  /**
   * Browser origins allowed to run actions and open sockets as their cookies'
   * user. Defaults to the page's own origin; list others, such as a separate
   * app domain or a dev server on another port. See `originAllowed`.
   */
  allowedOrigins?: AllowedOrigins
  /** The largest HTTP request body read. See `HttpHandlerOptions.maxBodyBytes`. */
  maxBodyBytes?: number
  /**
   * Where log records go, for this deployment only.
   *
   * The app declares its own on `defineApp`; this overrides it, the way
   * `principal` does — a test that wants silence, or an environment shipping to
   * a collector the app knows nothing about.
   */
  log?: RuntimeOptions['log']
  middleware?: RuntimeOptions['middleware']
  topics?: RuntimeOptions['topics']
  projection?: RuntimeOptions['projection']
  newId?: RuntimeOptions['newId']
  newTraceId?: RuntimeOptions['newTraceId']
  invocationLeaseMs?: RuntimeOptions['invocationLeaseMs']
  maxInvokeDepth?: RuntimeOptions['maxInvokeDepth']
  maxQueuedTurns?: ThreadRuntimeOptions['maxQueuedTurns']
  /** Durable cancellation reconciliation interval. Defaults to one second. */
  cancellationPollMs?: ThreadRuntimeOptions['cancellationPollMs']
  /** How long a turn lease survives without renewal. Defaults to fifteen seconds. */
  turnLeaseMs?: ThreadRuntimeOptions['turnLeaseMs']
  /** How long a turn waits for another process to release its lease. Defaults to 30s. */
  turnWaitMs?: ThreadRuntimeOptions['turnWaitMs']
  /**
   * How often to retry projections a delivery failure left pending. Set `0` to
   * drain only at invocation boundaries.
   */
  projectionRetryMs?: number
  /**
   * Key this runtime is cached under on `globalThis`, so a dev server's module
   * reload does not orphan the in-memory backplane and thread log — leaving
   * browsers subscribed to a runtime nothing publishes to any more.
   *
   * `false` builds a fresh one every call, which is what a test wants. Note
   * that two live runtimes in one process share `memoryStore`'s module-level
   * tables, so `false` is for isolation in tests rather than for running two
   * applications side by side.
   */
  singleton?: string | false
  /**
   * The extensions this process can honour. An app attaching an extension
   * declared `requiresHost` fails construction unless a host for it is listed
   * here — before any route exists, rather than serving requests with the rule
   * that extension carries silently absent.
   */
  extensionHosts?: readonly ExtensionHost[]
  /**
   * This process's MCP server, from `@praxem/mcp`'s `mcp()`, served at
   * `<prefix>/mcp` by `handler` — so wherever Praxem is mounted, MCP is too.
   *
   * Required when an action lists `'mcp'` in its `surfaces`: construction fails
   * without it, rather than serving an app whose MCP actions nothing can reach.
   * A process that does not serve HTTP, such as a worker, says so with `false`.
   */
  mcp?: McpServerFactory | false
}

/** Builds the MCP server for a runtime. `@praxem/mcp`'s `mcp()` returns one. */
export type McpServerFactory = (runtime: Runtime) => McpEndpoint

/** An MCP server, as `handler` serves it. */
export interface McpEndpoint {
  /** Answers a request to `<prefix>/mcp`. */
  fetch: (request: Request) => Promise<Response>
  /**
   * Where the server's RFC 9728 metadata is served, when it has any. Absolute,
   * so `handler` answers it only when mounted at the root; a host mounted under
   * the prefix routes this path to `metadata` itself.
   */
  metadataPath: string | undefined
  metadata: () => Response
  close: () => Promise<void>
}

/**
 * An assembled runtime: the pieces a host mounts, and nothing about how.
 *
 * `routes` and `handler` are `Request` in, `Response` out, so mounting is a
 * one-line route file in whatever framework the host uses. Sockets are not
 * here because an upgrade is negotiated on a server object rather than a
 * request — `@praxem/node-ws` takes this object and does that part.
 */
export interface Praxem<A extends App<any> = App<any>> {
  readonly runtime: Runtime<A>
  readonly threads: ThreadRuntime
  readonly routes: RouteHandlers
  readonly handler: (request: Request) => Promise<Response>
  /** The one principal resolver, for hosts that need it themselves. */
  principal(request: Request): Promise<Principal>
  /** The deployment's `allowedOrigins`, for hosts that check a socket upgrade themselves. */
  readonly allowedOrigins: AllowedOrigins | undefined
  /** The MCP server `handler` serves, when `mcp` was passed. */
  readonly mcp: McpEndpoint | undefined
  /**
   * A route of the host's own, such as one that takes an upload. A write from
   * another site is refused, the body is cut off past `maxBodyBytes` (counted
   * as it's read), the handler gets a `caller` acting as the request's
   * principal, and anything it throws reaches `onError` and is answered the
   * way Praxem answers it (see `errorResponse`).
   *
   * ```ts
   * export const POST = praxem.route(async (request, caller) => {
   *   const stored = await storeUpload(request) // the bytes go to your storage
   *   const record = await caller.actions.files.register({ key: stored.key, size: stored.size })
   *   return Response.json(record, { status: 201 })
   * }, { maxBodyBytes: 10 * 1024 * 1024 })
   * ```
   *
   * `maxBodyBytes` defaults to the deployment's, which is sized for JSON input.
   */
  route(
    handler: (request: Request, caller: Caller<A>) => Response | Promise<Response>,
    options?: { maxBodyBytes?: number },
  ): (input: RouteInput) => Promise<Response>
  /**
   * This runtime's logger, for the entry point that opened it.
   *
   * The same sink every action writes through, so a worker announcing itself
   * and an action four frames deep produce one stream in one format. An entry
   * point reaches for this rather than importing a logger of its own — two
   * loggers is two formats and two places to change the level.
   */
  readonly log: Logger
  /**
   * Open Praxem alongside an embedded HTTP host and return that host unchanged.
   *
   * Framework server entries use this instead of reproducing lifecycle and
   * signal wiring. Local runners are consumed by default, matching the normal
   * one-process application shape.
   */
  mount<Host>(host: Host, options?: MountOptions & LifecycleHooks): Promise<Host>
  /**
   * Run every `onStart` — the app's, then each plugin's — and open what they
   * open.
   *
   * Separate from construction because a hook can be async and a constructor
   * cannot: a plugin opening a pool needs somewhere to await, and a host needs
   * somewhere to find out that it failed. Idempotent, so two entry points
   * importing the same module get one running runtime.
   *
   * A failed start leaves nothing running: whatever had already started is
   * stopped before the error is thrown.
   *
   * Role `server`: this process does not consume jobs. It is the half of a
   * split deployment that mounts the handler and enqueues, and it is what a
   * test wants — lifecycle without a consumer racing the assertions. A single
   * process that should also run its own work wants `run()`.
   */
  start(hooks?: LifecycleHooks): Promise<void>
  /**
   * Open the application and start its local runners without taking ownership
   * of the process loop.
   *
   * Embedded full-stack hosts use this: Vite, TanStack Start, Next, and similar
   * servers already decide how long the process lives, but the application
   * should still run its own background work until it is deliberately split.
   */
  startCombined(options?: ConsumerOptions & LifecycleHooks): Promise<void>
  /**
   * Serve and consume: open everything, take jobs off the queue, and stay
   * running until something asks the process to stop.
   *
   * Role `combined`, and the day-one default. One process that answers requests
   * and runs its own scheduled work is where every application starts, and
   * getting there should not require a worker file or a flag.
   *
   *     import { praxem } from './runtime'
   *     await praxem.run()
   *
   * The twelve lines this replaces are the same twelve lines every time, and
   * easy to get subtly wrong — exiting before `close()` has finished, closing
   * twice because two signals arrived, or leaving a shutdown failure as an
   * unhandled rejection. Resolves once shutdown is complete, so the process can
   * exit on its own rather than being killed while still releasing things.
   */
  run(options?: RunOptions & LifecycleHooks): Promise<void>
  /**
   * Consume, and expect no HTTP surface. Role `worker`.
   *
   * The entire content of a worker entry point:
   *
   *     import { praxem } from './runtime'
   *     await praxem.work()
   *
   * Mechanically this is `run()` — Praxem never served the HTTP itself, so there
   * is nothing for it to switch off. The name is the point: it says what this
   * process is, so the fact is in the entry point where a reader looks for it
   * rather than in a boolean threaded through application composition. It is
   * also what `role` reports, and where a worker-specific drain policy will go
   * when there is one.
   */
  work(options?: RunOptions & LifecycleHooks): Promise<void>
  /** Stop everything `start()` opened, then release the runtime's own ports. */
  close(): Promise<void>
  /** Whether `start()` has completed. */
  readonly running: boolean
  /**
   * Which entry point opened this runtime, or `undefined` before one has.
   *
   * The one place a process's role is legible at runtime — for a log line, a
   * health response, or a warning that wants to say "this process does not
   * consume" rather than leaving it to be inferred from jobs not moving.
   */
  readonly role: ProcessRole | undefined
}

/**
 * Signals worth stopping on: the one a container sends, the one a keyboard
 * sends, the one a terminal sends when it goes away, and Windows' equivalent.
 *
 * A union rather than `string[]` so a typo is a compile error, and so nobody
 * asks to be notified of `SIGKILL`, which cannot be caught, or `beforeExit`,
 * which is not a shutdown request.
 */
export type ShutdownSignal = 'SIGTERM' | 'SIGINT' | 'SIGHUP' | 'SIGBREAK'

/**
 * What this process was started to do.
 *
 * Chosen by the entry point and nowhere else, which is the whole invariant: an
 * environment variable may select which entry point a deployment runs, but
 * importing the application must not mean something different in a worker.
 *
 * Recorded rather than merely acted on, so the runtime can say which role it is
 * in — in a log line, a warning, or a health response — instead of every
 * deployment inferring it from whether jobs seem to be moving.
 *
 * - `server`  — `start()`. Opens everything, consumes nothing. The half of a
 *               split deployment that mounts the HTTP handler and enqueues.
 * - `worker`  — `work()`. Consumes, and expects no HTTP surface.
 * - `combined` — `run()`. Serves and consumes: one process, which is where
 *               every application starts and where most should stay.
 */
export type ProcessRole = 'server' | 'worker' | 'combined'

const DEFAULT_SIGNALS: readonly ShutdownSignal[] = ['SIGTERM', 'SIGINT']

export interface RunOptions {
  /**
   * Stop when this aborts, in addition to the process signals.
   *
   * For a host that already has its own shutdown signal — a test, a supervisor,
   * a parent runtime — and wants this one to follow it.
   */
  signal?: AbortSignal
  /**
   * Process signals to stop on. Defaults to `SIGTERM` and `SIGINT`: the one a
   * container sends and the one a keyboard sends.
   *
   * Pass an empty array to stop only on `signal`.
   */
  signals?: readonly ShutdownSignal[]
  /** Runner classes this process consumes. Omit to consume every local runner. */
  runners?: readonly string[]
}

export interface ConsumerOptions {
  /** Runner classes this process consumes. Omit to consume every local runner. */
  runners?: readonly string[]
}

export interface MountOptions extends ConsumerOptions {
  /** Process signals that close the mounted runtime. Defaults to SIGTERM and SIGINT. */
  signals?: readonly ShutdownSignal[]
  /**
   * What this process is, when a framework owns the loop.
   *
   * `combined` — the default and the day-one shape — serves and runs its own
   * scheduled work. `server` serves and consumes nothing, which is what the web
   * half of a split deployment wants.
   *
   * Without this an embedded host could only ever be combined, which is the
   * same hole `startCombined()` filled for `start()`: a framework entry in a
   * split deployment had no way to say it does not consume, and pairing it with
   * a `start()` elsewhere in the same process is a role conflict the runtime
   * refuses.
   */
  role?: Extract<ProcessRole, 'combined' | 'server'>
}

const REGISTRY = '__praxem_runtimes__'

export function createPraxem<A extends App<any>>(options: PraxemOptions<A>): Praxem<A> {
  const key = options.singleton ?? 'default'
  const cache = cacheFor()

  if (key !== false) {
    const existing = cache.get(key)
    if (existing) {
      warnIfStale(existing, options.app)
      return existing
    }
  }

  // The deployment's, then the application's, then a console — the same
  // precedence `principal` has, and for the same reason.
  const configured = options.log ?? options.app.log ?? consoleSink()

  /**
   * Which process wrote this, stamped on every record.
   *
   * `instance` is fixed for the life of the runtime; `role` is read at write
   * time because the entry point does not choose it until `open()`, and a role
   * captured at construction would be a lie on every line written before then.
   *
   * Both exist for the same reason the invocation id does. Two workers taking
   * turns at one invocation produce interleaved lines, and without these there
   * is no way to tell which of them was still running when the other took over.
   */
  const instance = newInstanceId()
  // Declared here rather than with the other start state because the sink below
  // closes over it, and records are written during construction — before an
  // entry point has chosen a role.
  let role: ProcessRole | undefined
  const sink: LogSink = (record) => {
    configured({
      ...record,
      // Process identity is runtime-owned. Application fields cannot spoof the
      // worker or runtime instance that actually emitted a record.
      fields: { ...record.fields, instance, ...(role ? { role } : {}) },
    })
  }
  const log = createLogger(sink)
  assertExtensionHosts(extensionSites(options.app), options.extensionHosts ?? [])
  const hosts = orderedExtensionHosts(options.extensionHosts ?? [])
  const storage = options.storage ?? memoryStorage()

  if (!options.storage) {
    log.warn(
      'storage.in-memory',
      'No storage: threads, projections and idempotency are in memory, so nothing survives a ' +
        'restart and nothing reaches a second process. Pass `storage` to createPraxem.',
    )
  }
  // The app's, unless this deployment overrides it — the same nesting host
  // middleware has over application middleware. Neither is the case that
  // matters: it means every rule in the app is deciding about one identity.
  const resolvePrincipal = options.principal ?? options.app.principal
  if (!resolvePrincipal) {
    log.warn(
      'principal.absent',
      'No principal resolver: every caller is treated as orgId "default" with no user, so every ' +
        'authorization rule sees the same identity. Pass `principal` to defineApp.',
    )
  }

  // No deferred shim and no mutable reference: a driver receives the callback
  // into Praxem when this process starts consuming, so it never needed the
  // runtime at construction and the cycle that forced one is gone.
  const runners = Object.entries(options.app.runners)

  const runtime = createRuntime({
    ...spreadIf('turnLeaseMs', options.turnLeaseMs),
    ...spreadIf('turnWaitMs', options.turnWaitMs),
    app: options.app,
    backplane: storage.backplane,
    threads: storage.threads,
    // Storage with nothing to connect is open from the start; one that
    // connects is open once `start()` has awaited it.
    storageOpen: () => storage.start === undefined || storageOpened,
    outbox: storage.outbox,
    idempotency: storage.idempotency,
    ...spreadIf('transactions', storage.transactions),
    runners: options.app.runners,
    ...spreadIf('defaultRunner', options.app.defaultRunner),
    log: sink,
    // The deployment's own middleware stays outermost; adapters bind inside it
    // and outside the application, the way a deployment wraps what it hosts.
    middleware: [...(options.middleware ?? []), ...hosts.flatMap((host) => host.middleware ?? [])],
    guards: hosts.flatMap((host) => host.guards ?? []),
    ...spreadIf('topics', options.topics),
    ...spreadIf('projection', options.projection),
    ...spreadIf('newId', options.newId),
    ...spreadIf('newTraceId', options.newTraceId),
    ...spreadIf('invocationLeaseMs', options.invocationLeaseMs),
    ...spreadIf('maxInvokeDepth', options.maxInvokeDepth),
  })

  const principal = resolvePrincipal ?? (() => ({ orgId: 'default' }))

  const mcp = mcpEndpoint(runtime, options.mcp, log)
  const endpoints = new Map<string, (request: Request) => Promise<Response>>()
  if (mcp) {
    endpoints.set('/mcp', mcp.fetch)
    if (mcp.metadataPath) endpoints.set(mcp.metadataPath, async () => mcp.metadata())
  }

  const http: HttpHandlerOptions = {
    principal,
    prefix: options.prefix ?? '/api',
    endpoints,
    ...spreadIf('onError', options.onError),
    ...spreadIf('maxInFlight', options.maxInFlight),
    ...spreadIf('allowedOrigins', options.allowedOrigins),
    ...spreadIf('maxBodyBytes', options.maxBodyBytes),
  }
  const routes = createRouteHandlers(runtime, http)

  const lifecycle = new Lifecycle()

  // Every way of stopping resolves this: a signal, a caller's AbortSignal, or
  // `close()` invoked from somewhere else entirely. `run()` waits on it rather
  // than on any one source, so a shutdown started by an HTTP server or a test
  // harness ends the worker's wait too.
  let requestShutdown!: () => void
  const shutdownRequested = new Promise<void>((resolve) => {
    requestShutdown = resolve
  })

  let closing = false
  let closed = false
  let startPromise: Promise<void> | undefined
  let storageStartPromise: Promise<void> | undefined
  let storageOpened = false
  let closePromise: Promise<void> | undefined
  let detachMountedSignals: (() => void) | undefined
  const storageStartup = new AbortController()

  // The app's hooks wrap every plugin's, the same nesting its middleware
  // already has: the outer thing opens first and closes last.
  //
  // Services come first within the application, so an `onStart` on the app or
  // on any plugin finds every pool open. They are inside the host's hooks
  // rather than outside because a service is something the application
  // declared: the deployment still wraps it, the way host middleware wraps
  // application middleware.
  //
  // Runners sit with the services, for the same reason and because they are
  // one: a runner is a service that also has somewhere to put work and
  // somewhere to take it from. A plugin hook that schedules must find it open.
  const appHooks = [
    ...serviceHooks(options.app.services),
    ...runners.map(([className, runner]) => ({
      name: `runner ${className}`,
      ...hooksOf(runner),
    })),
    { name: `app`, onStart: options.app.onStart, onStop: options.app.onStop },
    ...options.app.plugins.map((plugin: AnyPlugin) => ({
      name: plugin.id,
      onStart: plugin.onStart,
      onStop: plugin.onStop,
    })),
  ]

  /**
   * Extension adapters' hooks, inside the app's and outside the consumers.
   *
   * Inside the plugins because an adapter binds what the app declared: a
   * watcher started before the services it watches through would fail, and one
   * stopped after them would act on a closed pool. Outside the consumers so a
   * job never runs against an adapter that has not started.
   */
  function hostHooksFor(processRole: ProcessRole) {
    return hosts
      .filter((host) => !host.roles || host.roles.includes(processRole))
      .map((host) => ({
        name: `extension ${host.extension.id}`,
        onStart: host.onStart,
        onStop: host.onStop,
      }))
  }

  /**
   * Taking work off the queue, as the innermost lifecycle resource.
   *
   * Innermost in both directions, and both matter. It starts last, so a job
   * picked up in the first millisecond meets an application whose services,
   * hooks and plugins are all open. It stops first, so this process stops
   * accepting work before anything that work might need is released — the
   * alternative is a job that begins against a pool already closing.
   *
   * Only present for a consuming role. That is the single difference between
   * `start()` and `work()`, and it lives here rather than anywhere the
   * application can see it.
   */
  const consumers = new Map<string, JobConsumer>()
  function consumerHooksFor(selected: readonly string[] | undefined) {
    const requested = selected ? new Set(selected) : undefined

    if (requested) {
      for (const className of requested) {
        const runner = options.app.runners[className]
        if (!runner) {
          throw new Error(
            `Cannot consume runner "${className}": this app declares ` +
              `${runners.length > 0 ? runners.map(([name]) => name).join(', ') : 'no runners'}.`,
          )
        }
        if (!runner.consume) {
          throw new Error(
            `Cannot consume runner "${className}": it is enqueue-only and has no consumer.`,
          )
        }
      }
    }

    return runners
      .filter(([className, runner]) => runner.consume && (!requested || requested.has(className)))
      .map(([className, runner]) => ({
        name: `consumer ${className}`,
        onStart: async () => {
          const consumer = await runner.consume?.((job, jobId) =>
            runtime.runJob(job, { jobId }).then(() => undefined),
          )
          if (consumer) consumers.set(className, consumer)
        },
        onStop: async () => {
          await consumers.get(className)?.close()
          consumers.delete(className)
        },
      }))
  }

  /**
   * Open everything this role needs. One implementation, three entry points.
   *
   * Idempotent, so two entry points importing the same module get one running
   * runtime — and the first caller's role is the one that stands, because the
   * second is not starting anything to have a role about.
   */
  let openedAs: { role: ProcessRole; runners: readonly string[] } | undefined

  function open(
    processRole: ProcessRole,
    hooks: LifecycleHooks,
    selectedRunners?: readonly string[],
  ): Promise<void> {
    if (closing || closed)
      return Promise.reject(new Error('Cannot start a Praxem runtime after close() has begun.'))

    const runnerNames =
      processRole === 'server'
        ? []
        : (selectedRunners ?? runners.filter(([, runner]) => runner.consume).map(([name]) => name))
    if (startPromise) {
      const sameRole = openedAs?.role === processRole
      const sameRunners =
        openedAs?.runners.length === runnerNames.length &&
        openedAs.runners.every((name, index) => name === runnerNames[index])
      if (sameRole && sameRunners) return startPromise
      return Promise.reject(
        new Error(
          `This Praxem runtime already started as ${openedAs?.role ?? 'another role'} ` +
            `with runners [${openedAs?.runners.join(', ') ?? ''}]; it cannot also start as ` +
            `${processRole} with runners [${runnerNames.join(', ')}]. Create a separate process ` +
            `for a separate role.`,
        ),
      )
    }

    role = processRole
    openedAs = { role: processRole, runners: runnerNames }

    startPromise = (async () => {
      try {
        // Before anything opens: an extension payload whose schema is async
        // could not be checked at definePlugin, and must be before the first
        // request can read it. Only awaited when there is something to await,
        // so storage still starts in the same turn as `start()`.
        const validating = pendingExtensionValidation(options.app)
        if (validating) await validating

        // Framework ports first: a plugin's hook may use a store, and a store
        // that is not connected yet would fail it for no reason it can see.
        storageStartPromise ??= Promise.resolve(
          storage.start?.({ signal: storageStartup.signal, log }),
        )
        await storageStartPromise
        storageOpened = true
        if (closing) throw new Error('Startup was stopped while storage was opening.')

        // Owns timers, so construction must not start them: importing an
        // application is not a lifecycle event.
        if (options.projectionRetryMs !== 0)
          runtime.startProjectionRetries(options.projectionRetryMs)

        // The host's own hooks run outside the app's, the same nesting host
        // middleware already has: whatever this process is — a worker
        // consuming a queue, a metrics endpoint, a cron — opens first and
        // closes last, around an application that does not know which
        // process it is running in.
        // A consuming role appends the consumer, and that is the whole of
        // what a role changes. Nothing above this line differs between a web
        // process and a worker — same app, same services, same queue.
        await lifecycle.start(
          runtime,
          [
            { name: 'host', ...hooks },
            ...appHooks,
            ...hostHooksFor(processRole),
            ...(processRole === 'server' ? [] : consumerHooksFor(selectedRunners)),
          ],
          (error, name) =>
            log.error('lifecycle.rollback-failed', `Rolling back "${name}" failed.`, {
              error,
              resource: name,
            }),
        )
      } catch (error) {
        // Queue workers and projection retries are owned by Praxem rather than a
        // plugin hook. A failed boot is terminal and must release those too.
        await praxem.close().catch((closeError) =>
          log.error('lifecycle.cleanup-failed', 'Cleanup after a failed startup also failed.', {
            error: closeError,
          }),
        )
        throw error
      }
    })()
    return startPromise
  }

  /**
   * Start in this role, then wait until something asks the process to stop.
   *
   * Shared by `run()` and `work()`, which differ only in the role they name.
   */
  async function stayRunning(
    processRole: ProcessRole,
    runOptions: RunOptions & LifecycleHooks,
  ): Promise<void> {
    // Structural rather than `NodeJS.Process`: this package has no Node types
    // and should not acquire them for two method signatures.
    const host = globalThis as {
      process?: {
        on?: (signal: string, handler: () => void) => unknown
        off?: (signal: string, handler: () => void) => unknown
      }
    }

    const signals = runOptions.signals ?? DEFAULT_SIGNALS
    const listening = host.process?.on ? signals : []

    // A run with nothing that can stop it is a configuration mistake, and
    // feature detection turns it into an invisible hang: the process sits
    // there having started everything, waiting for an event that cannot
    // arrive. Better to say so than to look like it is working.
    if (listening.length === 0 && !runOptions.signal) {
      throw new Error(
        `Praxem.${processRole === 'worker' ? 'work' : 'run'}() has no way to be stopped: this ` +
          'runtime has no `process` to take signals from, and no `signal` was passed. Pass ' +
          '`{ signal }`, or call `start()` and `close()` yourself.',
      )
    }

    const stop = () => requestShutdown()

    // A pending promise does not keep Node alive. A worker with an inline
    // runner and no scheduled jobs otherwise exits immediately with an
    // unsettled top-level await, before it can ever receive SIGTERM. The
    // long-running entry point owns this handle and releases it with its signal
    // listeners; embedded `start` and `mount` calls never create one.
    const keepAlive = listening.length > 0 ? setInterval(() => {}, 2_147_483_647) : undefined

    // Installed BEFORE starting. A signal arriving while Redis connects or a
    // plugin opens a pool would otherwise meet Node's default handler and
    // kill the process outright — no rollback, no close, and the grace period
    // an orchestrator granted for exactly this spent on nothing.
    for (const name of listening) host.process?.on?.call(host.process, name, stop)
    if (runOptions.signal?.aborted) stop()
    else runOptions.signal?.addEventListener('abort', stop, { once: true })

    try {
      const started = open(processRole, runOptions, runOptions.runners)
      // A shutdown during startup resolves the race, and `close()` below is
      // what unwinds the half-started runtime. Without this the failure would
      // also surface as an unhandled rejection nobody is waiting for.
      started.catch(() => {})

      await Promise.race([started, shutdownRequested])
      // Startup won the race, so now wait to be told to stop.
      await shutdownRequested
    } finally {
      // The listeners stay attached through the whole of this. Removing them
      // when the first signal arrives hands the second one back to Node's
      // default handler, which terminates immediately — killing the cleanup
      // that the first signal started.
      try {
        await praxem.close()
      } finally {
        for (const name of listening) host.process?.off?.call(host.process, name, stop)
        runOptions.signal?.removeEventListener('abort', stop)
        if (keepAlive) clearInterval(keepAlive)
      }
    }
  }

  const praxem: Praxem<A> = {
    runtime,
    threads: createThreadRuntime(runtime, {
      ...spreadIf('maxQueuedTurns', options.maxQueuedTurns),
      ...spreadIf('cancellationPollMs', options.cancellationPollMs),
      ...spreadIf('turnLeaseMs', options.turnLeaseMs),
      ...spreadIf('turnWaitMs', options.turnWaitMs),
    }),
    routes,
    handler: routes.handler,
    principal: async (request) => principal(request),
    allowedOrigins: options.allowedOrigins,
    mcp,
    route: (handler, routeOptions = {}) =>
      hostRoute(
        runtime,
        { ...http, ...spreadIf('maxBodyBytes', routeOptions.maxBodyBytes) },
        (request, principal) => handler(request, callerFor(runtime, principal)),
      ),
    log,
    async mount(host, mountOptions = {}) {
      const processHost = globalThis as {
        process?: {
          on?: (signal: string, handler: () => void) => unknown
          off?: (signal: string, handler: () => void) => unknown
        }
      }
      const signals = processHost.process?.on ? (mountOptions.signals ?? DEFAULT_SIGNALS) : []
      const stop = () => {
        void praxem.close().catch((error: unknown) => {
          log.error('shutdown.failed', 'A mounted runtime failed to close.', { error })
        })
      }

      for (const signal of signals) processHost.process?.on?.call(processHost.process, signal, stop)
      detachMountedSignals = () => {
        for (const signal of signals)
          processHost.process?.off?.call(processHost.process, signal, stop)
      }

      try {
        await (mountOptions.role === 'server'
          ? praxem.start(mountOptions)
          : praxem.startCombined(mountOptions))
        return host
      } catch (error) {
        // A failed start has already run close(), which detached these.
        detachMountedSignals?.()
        detachMountedSignals = undefined
        throw error
      }
    },
    get running() {
      return lifecycle.running
    },
    get role() {
      return role
    },
    run: (runOptions = {}) => stayRunning('combined', runOptions),
    work: (runOptions = {}) => stayRunning('worker', runOptions),
    startCombined(startOptions = {}) {
      return open('combined', startOptions, startOptions.runners)
    },
    start(hooks: LifecycleHooks = {}) {
      return open('server', hooks)
    },
    close() {
      if (closePromise) return closePromise
      // Announced before anything is released, so a `run()` waiting elsewhere
      // stops waiting rather than hanging with its listeners still attached.
      requestShutdown()
      closing = true
      storageStartup.abort(new Error('Praxem is closing'))
      if (key !== false) cacheFor().delete(key)

      closePromise = (async () => {
        // Storage startup is outside plugin hooks because plugins depend on it.
        // If close races it, wait for that acquisition to settle before trying
        // to release the connection, and never let startup continue into hooks.
        if (storageStartPromise) {
          try {
            await storageStartPromise
          } catch {
            // A failed acquisition is still followed by close: a Redis start
            // may have opened one of its two connections before the other failed.
          }
        }

        // Plugins release what they hold before the ports they hold it through
        // are closed, or a hook's last write goes to a connection already gone.
        await lifecycle.stop(runtime, (error, name) =>
          log.error('lifecycle.stop-failed', `Stopping "${name}" failed.`, {
            error,
            resource: name,
          }),
        )

        // Every owned resource gets its chance to close. A queue failure must
        // not strand storage connections, just as one failed plugin stop does
        // not prevent the remaining plugins from stopping.
        const errors: unknown[] = []
        for (const release of [
          () => runtime.close(),
          async () => storage.close?.(),
          async () => mcp?.close(),
        ]) {
          try {
            await release()
          } catch (error) {
            errors.push(error)
          }
        }

        closed = true
        closing = false
        if (errors.length > 0)
          throw new AggregateError(errors, 'One or more Praxem resources failed to close')
      })().finally(() => {
        detachMountedSignals?.()
        detachMountedSignals = undefined
      })
      return closePromise
    },
  }

  if (key !== false) cache.set(key, praxem)
  return praxem
}

/**
 * `globalThis` rather than a module-level map, because a dev server reloads the
 * module and a module-level map would be reloaded with it — which is the exact
 * failure this exists to prevent.
 */
/**
 * Say so when the cached runtime predates the app now asking for it.
 *
 * In development the module creating the runtime is evaluated again after an
 * edit, and the singleton hands back the runtime built from the code before
 * it. An action added since then is unknown to that runtime, which otherwise
 * surfaces as a bare 500 from whichever route called it.
 */
function warnIfStale(existing: Praxem, app: App<any>): void {
  const missing = Object.keys(app.actions).filter((id) => !(id in existing.runtime.app.actions))
  if (missing.length === 0) return
  existing.log.warn(
    'runtime.stale-app',
    `The running runtime was built from an earlier version of the app and has no ${missing.join(', ')}. ` +
      'Restart the dev server to serve the current code.',
    { missing },
  )
}

// Holds runtimes built from different apps, so its values can't name one.
function cacheFor(): Map<string, Praxem<any>> {
  const host = globalThis as typeof globalThis & { [REGISTRY]?: Map<string, Praxem<any>> }
  return (host[REGISTRY] ??= new Map())
}

/**
 * A runner's lifecycle hooks, as the lifecycle wants them.
 *
 * Present-and-undefined is not the same as absent under
 * `exactOptionalPropertyTypes`, and a driver that declares neither hook — a
 * plain `{ enqueue }` in a test — must not arrive as two undefined properties.
 */
/**
 * A short id for this process's runtime.
 *
 * Random rather than counter-based on purpose: the runtime's own `newId` seeds
 * from a millisecond clock and a per-module counter, so two processes started
 * in the same millisecond — which is exactly what restarting a killed worker
 * looks like — would take the same id and make their lines indistinguishable.
 */
function newInstanceId(): string {
  return `proc_${Math.random().toString(36).slice(2, 8)}`
}

function hooksOf(runner: Runner): LifecycleHooks {
  return {
    ...spreadIf('onStart', runner.onStart),
    ...spreadIf('onStop', runner.onStop),
  }
}

/**
 * The MCP server this process serves, checked against the app: an action
 * offered to `'mcp'` with no server to reach it through is a mistake to fail
 * on at construction, not one to find when a client cannot see the tool.
 */
function mcpEndpoint(
  runtime: Runtime,
  factory: McpServerFactory | false | undefined,
  log: Logger,
): McpEndpoint | undefined {
  const offered = Object.values(runtime.app.actions)
    .filter((action) => action.surfaces?.includes('mcp'))
    .map((action) => action.id)
  if (factory === undefined && offered.length > 0) {
    throw new Error(
      `Offered to 'mcp' in surfaces: ${offered.join(', ')}. createPraxem has no \`mcp\`, so ` +
        'no MCP client could reach them. Pass `mcp: mcp({ ... })` from @praxem/mcp, or ' +
        '`mcp: false` in a process that serves no HTTP, such as a worker.',
    )
  }
  if (!factory) return undefined
  if (offered.length === 0) {
    log.warn(
      'mcp.empty',
      "An MCP server is configured, but no action lists 'mcp' in its surfaces, so it offers " +
        "nothing. Add 'mcp' to the surfaces of the actions outside agents may use.",
    )
  }
  return factory(runtime)
}
