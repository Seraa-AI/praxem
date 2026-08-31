import type { Runtime } from './runtime'
import type { Logger } from './logger'

/**
 * Starting and stopping the things a plugin owns.
 *
 * A host does not need hooks — it owns its own module and can run whatever it
 * likes around `start()` and `close()`. A plugin cannot: it is installed rather
 * than written in place, so a connection pool it opens has nowhere to be opened
 * and, worse, nowhere to be closed. That asymmetry is the whole reason this
 * exists.
 *
 * Deliberately two functions rather than a lifecycle object with phases. The
 * cases that actually arise are "open this" and "release it", and every phase
 * beyond those two is one more thing to order correctly.
 */
export interface LifecycleHooks {
  /**
   * Open what this plugin needs. Awaited, so the runtime is not reachable
   * until every plugin that declared one has finished.
   *
   * A plugin doing domain work here names the principal it runs as. Nothing
   * ambient is supplied, because an authorization rule is written against a
   * principal and a startup hook must not become the one path that has none.
   */
  onStart?: (context: LifecycleContext) => void | Promise<void>
  /**
   * Release it. Runs in reverse order of `onStart`, and runs for a plugin whose
   * `onStart` completed even when a later one failed.
   */
  onStop?: (context: LifecycleContext) => void | Promise<void>
}

export interface LifecycleContext {
  runtime: Runtime
  /**
   * The runtime's logger, so anything opening or closing can say so through the
   * one sink rather than reaching for a console of its own.
   */
  log: Logger
  /**
   * Aborted when the runtime is closing.
   *
   * What a hook that starts something long-lived watches — a poll loop, a
   * subscription, a consumer. Without it the only way to stop such a thing is
   * for `onStop` to remember a handle, which every implementation forgets once.
   */
  signal: AbortSignal
}

/** One thing that was started, and how to stop it. */
interface Started {
  name: string
  onStop: LifecycleHooks['onStop']
}

/**
 * Runs start hooks in order and stop hooks in reverse, and rolls back a failed
 * start.
 *
 * Rolling back matters more than it looks: a start that fails halfway leaves
 * some plugins holding connections with no runtime to reach them, and the host
 * has no way to release them because `close()` on a runtime that never started
 * is not something it should have to reason about. So a failed `start()` leaves
 * nothing running, and says which hook failed.
 */
export class Lifecycle {
  private readonly started: Started[] = []
  private controller = new AbortController()
  private phase: 'idle' | 'starting' | 'started' | 'stopping' = 'idle'
  private startPromise: Promise<void> | undefined
  private stopPromise: Promise<void> | undefined

  start(
    runtime: Runtime,
    hooks: ReadonlyArray<{ name: string } & LifecycleHooks>,
    onError?: (error: unknown, name: string) => void,
  ): Promise<void> {
    // Idempotent rather than an error: a host that starts twice — two entry
    // points importing the same module, a dev server reloading — meant one
    // running runtime, not a crash.
    if (this.phase === 'started') return Promise.resolve()
    if (this.startPromise) return this.startPromise
    if (this.stopPromise) return this.stopPromise.then(() => this.start(runtime, hooks, onError))

    this.phase = 'starting'
    this.controller = new AbortController()
    this.startPromise = this.runStart(runtime, hooks, onError).finally(() => {
      this.startPromise = undefined
    })
    return this.startPromise
  }

  private async runStart(
    runtime: Runtime,
    hooks: ReadonlyArray<{ name: string } & LifecycleHooks>,
    onError?: (error: unknown, name: string) => void,
  ): Promise<void> {
    const context: LifecycleContext = { runtime, log: runtime.log, signal: this.controller.signal }

    for (const hook of hooks) {
      try {
        await hook.onStart?.(context)
        this.started.push({ name: hook.name, onStop: hook.onStop })
        if (context.signal.aborted) throw context.signal.reason ?? new Error('Startup was stopped')
      } catch (error) {
        // Everything that did start is stopped before the failure is reported,
        // so a caught error leaves no half-open runtime behind.
        await this.stopStarted(runtime, onError)
        this.phase = 'idle'
        throw new Error(
          `Starting "${hook.name}" failed, so nothing is running: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error },
        )
      }
    }

    this.phase = 'started'
  }

  stop(runtime: Runtime, onError?: (error: unknown, name: string) => void): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    if (this.phase === 'idle' && !this.startPromise) return Promise.resolve()

    // Signalled before any hook runs, so anything watching it begins unwinding
    // while the hooks are still being awaited rather than after.
    this.controller.abort()
    this.stopPromise = (async () => {
      // A start hook may still be unwinding in response to the abort. It owns
      // the rollback until its promise settles; only then is shutdown complete.
      if (this.startPromise) {
        try {
          await this.startPromise
        } catch {
          return
        }
      }

      this.phase = 'stopping'
      await this.stopStarted(runtime, onError)
      this.phase = 'idle'
    })().finally(() => {
      this.stopPromise = undefined
    })
    return this.stopPromise
  }

  private async stopStarted(
    runtime: Runtime,
    onError?: (error: unknown, name: string) => void,
  ): Promise<void> {
    const context: LifecycleContext = { runtime, log: runtime.log, signal: this.controller.signal }

    // Reverse order: a plugin started after another may depend on it.
    for (const entry of [...this.started].reverse()) {
      try {
        await entry.onStop?.(context)
      } catch (error) {
        // One plugin failing to release must not strand the rest. Shutdown
        // reports and continues, because the alternative is a process that
        // will not exit.
        onError?.(error, entry.name)
      }
    }

    this.started.length = 0
  }

  get running(): boolean {
    return this.phase === 'started'
  }
}
