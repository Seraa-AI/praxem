import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { spreadIf } from './optional'
import type { Backplane } from './backplane'
import type { Principal } from './context'
import { createRouteHandlers } from './http'
import type { HttpHandlerOptions, RouteHandlers } from './http'
import { createMemoryIdempotencyStore } from './idempotency'
import type { IdempotencyStore } from './idempotency'
import type { EnqueueOptions, Job, JobQueue } from './jobs'
import { createMemoryOutbox } from './outbox'
import type { Outbox } from './outbox'
import type { AnyPlugin, App } from './plugin'
import { Lifecycle } from './lifecycle'
import type { LifecycleHooks } from './lifecycle'
import { createRuntime, Runtime } from './runtime'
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
   * Open connections this storage needs. Called by `Noda.start()`, before any
   * plugin hook, so a plugin that reaches for a store finds one that works.
   *
   * Where a storage that cannot be reached fails the boot rather than the first
   * request — which is the difference between a deploy that does not come up
   * and one that comes up broken.
   */
  start?(signal?: AbortSignal): Promise<void>
  /** Release connections this storage opened. Called by `Noda.close()`. */
  close?(): Promise<void>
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

export interface NodaOptions {
  app: App<any>
  /** Defaults to `memoryStorage()`, said out loud rather than discovered. */
  storage?: Storage
  /**
   * Where scheduled work goes.
   *
   * A function when the driver needs the runtime it dispatches into — which is
   * the usual case, and the cycle every host previously closed by hand with a
   * mutable reference and a non-null assertion. The runtime is fully
   * constructed before the factory is called.
   */
  jobs?: JobQueue | ((runtime: Runtime) => JobQueue)
  /**
   * Who is asking, resolved from the request.
   *
   * One resolver for every way in. Without it every caller is `orgId:
   * 'default'` — one tenant, no user — which is a fine default for a test and
   * a serious one everywhere else, so it warns.
   */
  principal?: (request: Request) => Principal | Promise<Principal>
  /** Path prefix the HTTP surface is mounted under. Defaults to `/api`. */
  prefix?: string
  onError?: HttpHandlerOptions['onError']
  onWarning?: RuntimeOptions['onWarning']
  middleware?: RuntimeOptions['middleware']
  topics?: RuntimeOptions['topics']
  projection?: RuntimeOptions['projection']
  newId?: RuntimeOptions['newId']
  invocationLeaseMs?: RuntimeOptions['invocationLeaseMs']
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
}

/**
 * An assembled runtime: the pieces a host mounts, and nothing about how.
 *
 * `routes` and `handler` are `Request` in, `Response` out, so mounting is a
 * one-line route file in whatever framework the host uses. Sockets are not
 * here because an upgrade is negotiated on a server object rather than a
 * request — `@noda/node-ws` takes this object and does that part.
 */
export interface Noda {
  readonly runtime: Runtime
  readonly threads: ThreadRuntime
  readonly routes: RouteHandlers
  readonly handler: (request: Request) => Promise<Response>
  /** The one principal resolver, for hosts that need it themselves. */
  principal(request: Request): Promise<Principal>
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
   */
  start(hooks?: LifecycleHooks): Promise<void>
  /**
   * Start, then stay running until something asks the process to stop.
   *
   * What a worker's entry point is, and the reason it exists here rather than
   * in every host: the twelve lines it replaces are the same twelve lines every
   * time, and they are easy to get subtly wrong — exiting before `close()` has
   * finished, closing twice because two signals arrived, or leaving a shutdown
   * failure as an unhandled rejection.
   *
   *     import { noda } from './runtime'
   *     await noda.run()
   *
   * Resolves once shutdown is complete, so the process can exit on its own
   * rather than being killed while still releasing things.
   */
  run(options?: RunOptions & LifecycleHooks): Promise<void>
  /** Stop everything `start()` opened, then release the runtime's own ports. */
  close(): Promise<void>
  /** Whether `start()` has completed. */
  readonly running: boolean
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
}

const REGISTRY = '__noda_runtimes__'

export function createNoda(options: NodaOptions): Noda {
  const key = options.singleton ?? 'default'
  const cache = cacheFor()

  if (key !== false) {
    const existing = cache.get(key)
    if (existing) return existing
  }

  const warn = options.onWarning ?? defaultWarning
  const storage = options.storage ?? memoryStorage()

  if (!options.storage) {
    warn(
      'No storage: threads, projections and idempotency are in memory, so nothing survives a ' +
        'restart and nothing reaches a second process. Pass `storage` to createNoda.',
      {},
    )
  }
  if (!options.principal) {
    warn(
      'No principal resolver: every caller is treated as orgId "default" with no user, so every ' +
        'authorization rule sees the same identity. Pass `principal` to createNoda.',
      {},
    )
  }

  // The queue and the runtime each need the other. Rather than a mutable
  // reference and a non-null assertion in every host, the runtime is given a
  // queue that forwards to the real one, which is resolved the moment
  // construction returns — before anything can enqueue, since enqueueing takes
  // an invocation and there are none yet.
  let queue: JobQueue | undefined
  const deferred: JobQueue | undefined = options.jobs
    ? {
        enqueue: (job: Job, enqueueOptions: EnqueueOptions) => {
          if (!queue) throw new Error('The job queue was used before it finished being built.')
          return queue.enqueue(job, enqueueOptions)
        },
      }
    : undefined

  const runtime = createRuntime({
    app: options.app,
    backplane: storage.backplane,
    threads: storage.threads,
    outbox: storage.outbox,
    idempotency: storage.idempotency,
    ...spreadIf('transactions', storage.transactions),
    ...spreadIf('jobs', deferred),
    ...spreadIf('onWarning', options.onWarning),
    ...spreadIf('middleware', options.middleware),
    ...spreadIf('topics', options.topics),
    ...spreadIf('projection', options.projection),
    ...spreadIf('newId', options.newId),
    ...spreadIf('invocationLeaseMs', options.invocationLeaseMs),
  })

  const resolvePrincipal = options.principal ?? (() => ({ orgId: 'default' }))

  const routes = createRouteHandlers(runtime, {
    principal: resolvePrincipal,
    prefix: options.prefix ?? '/api',
    ...spreadIf('onError', options.onError),
  })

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
  let closePromise: Promise<void> | undefined
  const storageStartup = new AbortController()

  // The app's hooks wrap every plugin's, the same nesting its middleware
  // already has: the outer thing opens first and closes last.
  const appHooks = [
    { name: `app`, onStart: options.app.onStart, onStop: options.app.onStop },
    ...options.app.plugins.map((plugin: AnyPlugin) => ({
      name: plugin.id,
      onStart: plugin.onStart,
      onStop: plugin.onStop,
    })),
  ]

  const noda: Noda = {
    runtime,
    threads: createThreadRuntime(runtime, {
      ...spreadIf('maxQueuedTurns', options.maxQueuedTurns),
      ...spreadIf('cancellationPollMs', options.cancellationPollMs),
      ...spreadIf('turnLeaseMs', options.turnLeaseMs),
      ...spreadIf('turnWaitMs', options.turnWaitMs),
    }),
    routes,
    handler: routes.handler,
    principal: async (request) => resolvePrincipal(request),
    get running() {
      return lifecycle.running
    },
    async run(runOptions: RunOptions & LifecycleHooks = {}) {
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
          'Noda.run() has no way to be stopped: this runtime has no `process` to take signals ' +
            'from, and no `signal` was passed. Pass `run({ signal })`, or call `start()` and ' +
            '`close()` yourself.',
        )
      }

      const stop = () => requestShutdown()

      // Installed BEFORE starting. A signal arriving while Redis connects or a
      // plugin opens a pool would otherwise meet Node's default handler and
      // kill the process outright — no rollback, no close, and the grace period
      // an orchestrator granted for exactly this spent on nothing.
      for (const name of listening) host.process?.on?.call(host.process, name, stop)
      if (runOptions.signal?.aborted) stop()
      else runOptions.signal?.addEventListener('abort', stop, { once: true })

      try {
        const started = noda.start(runOptions)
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
          await noda.close()
        } finally {
          for (const name of listening) host.process?.off?.call(host.process, name, stop)
          runOptions.signal?.removeEventListener('abort', stop)
        }
      }
    },
    start(hooks: LifecycleHooks = {}) {
      if (closing || closed)
        return Promise.reject(new Error('Cannot start a Noda runtime after close() has begun.'))
      if (startPromise) return startPromise

      startPromise = (async () => {
        try {
          // Framework ports first: a plugin's hook may use a store, and a store
          // that is not connected yet would fail it for no reason it can see.
          storageStartPromise ??= Promise.resolve(storage.start?.(storageStartup.signal))
          await storageStartPromise
          if (closing) throw new Error('Startup was stopped while storage was opening.')

          // These own workers and timers, so construction must not start them:
          // importing an application is not a lifecycle event. Storage comes
          // first because either facility may use it.
          queue ??= typeof options.jobs === 'function' ? options.jobs(runtime) : options.jobs
          if (options.projectionRetryMs !== 0)
            runtime.startProjectionRetries(options.projectionRetryMs)

          // The host's own hooks run outside the app's, the same nesting host
          // middleware already has: whatever this process is — a worker
          // consuming a queue, a metrics endpoint, a cron — opens first and
          // closes last, around an application that does not know which
          // process it is running in.
          await lifecycle.start(runtime, [{ name: 'host', ...hooks }, ...appHooks], (error, name) =>
            warn(
              `Rolling back "${name}" failed: ${error instanceof Error ? error.message : String(error)}`,
              {},
            ),
          )
        } catch (error) {
          // Queue workers and projection retries are owned by Noda rather than a
          // plugin hook. A failed boot is terminal and must release those too.
          await noda
            .close()
            .catch((closeError) =>
              warn(
                `Cleanup after failed startup also failed: ${closeError instanceof Error ? closeError.message : String(closeError)}`,
                {},
              ),
            )
          throw error
        }
      })()
      return startPromise
    },
    close() {
      if (closePromise) return closePromise
      // Announced before anything is released, so a `run()` waiting elsewhere
      // stops waiting rather than hanging with its listeners still attached.
      requestShutdown()
      closing = true
      storageStartup.abort(new Error('Noda is closing'))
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
          warn(
            `Stopping "${name}" failed: ${error instanceof Error ? error.message : String(error)}`,
            {},
          ),
        )

        // Every owned resource gets its chance to close. A queue failure must
        // not strand storage connections, just as one failed plugin stop does
        // not prevent the remaining plugins from stopping.
        const errors: unknown[] = []
        for (const release of [
          () => runtime.close(),
          () => closeIfPossible(queue),
          async () => storage.close?.(),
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
          throw new AggregateError(errors, 'One or more Noda resources failed to close')
      })()
      return closePromise
    },
  }

  if (key !== false) cache.set(key, noda)
  return noda
}

/**
 * `globalThis` rather than a module-level map, because a dev server reloads the
 * module and a module-level map would be reloaded with it — which is the exact
 * failure this exists to prevent.
 */
function cacheFor(): Map<string, Noda> {
  const host = globalThis as typeof globalThis & { [REGISTRY]?: Map<string, Noda> }
  return (host[REGISTRY] ??= new Map())
}

async function closeIfPossible(candidate: unknown): Promise<void> {
  if (typeof candidate !== 'object' || candidate === null || !('close' in candidate)) return
  const close = (candidate as { close?: unknown }).close
  if (typeof close === 'function') await close.call(candidate)
}

function defaultWarning(message: string): void {
  console.warn(`[noda] ${message}`)
}
