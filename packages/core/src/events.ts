import type { Action, ActionInputOf, ActionRef, RefInputOf } from './action'
import type { Principal } from './context'
import type { EnqueueOptions } from './jobs'
import type { InferIn, StandardSchemaV1 } from './schema'

/**
 * Something that happened, said by the plugin it happened in, for plugins that
 * want to react to it.
 *
 * An event is a fact, not a request: `todos.completed`, not `notify.sendDigest`.
 * The plugin emitting it does not know who listens, which is the point — a
 * plugin that invoked each reaction itself would have to import every plugin
 * that reacts, and installing a new one would mean editing the old.
 *
 * Reactions are actions, and each runs as a job once the emitting action
 * commits. So an event inherits what a job already has: an action that rolls
 * back emits nothing, the work runs as the principal that caused it, a retried
 * request with a request key emits the same jobs, and a reaction meets the
 * same validation, middleware and guards a click does.
 */
export interface EventBuilder<
  S extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined,
> {
  readonly kind: 'event'
  /** Assigned by `definePlugin`: `${pluginId}.${key}`. */
  readonly name: string
  /** What the event carries; `undefined` for an event that is only its name. */
  readonly payload: S
  readonly describe: string | undefined
}

export type EventRecord = Record<string, EventBuilder>

/**
 * What `emit` takes for an event. Distributed over the payload, so an event
 * typed only as `EventBuilder`, as `App.events` holds them, takes `unknown`
 * and leaves the check to its schema at run time.
 */
export type EventInputOf<E extends EventBuilder> = E['payload'] extends infer Payload
  ? Payload extends StandardSchemaV1
    ? InferIn<Payload>
    : undefined
  : never

/**
 * Declare an event a plugin emits:
 *
 * ```ts
 * events: {
 *   completed: defineEvent({ payload: z.object({ todoId: z.string() }) }),
 *   cleared: defineEvent(),
 * }
 * ```
 *
 * Named by `definePlugin` from its key and the plugin's id, `todos.completed`,
 * so two plugins can each have a `completed`.
 */
export function defineEvent<S extends StandardSchemaV1>(definition: {
  payload: S
  describe?: string
}): EventBuilder<S>
export function defineEvent(definition?: { describe?: string }): EventBuilder<undefined>
export function defineEvent(
  definition: { payload?: StandardSchemaV1; describe?: string } = {},
): EventBuilder {
  return {
    kind: 'event',
    name: '',
    payload: definition.payload,
    describe: definition.describe,
  }
}

/**
 * An event that can deliver `Input`: one whose payload schema produces it, or,
 * when `Input` accepts `undefined`, one that carries nothing.
 */
type Delivering<Input> = EventBuilder<
  StandardSchemaV1<unknown, Input> | (undefined extends Input ? undefined : never)
>

/**
 * How each reaction is scheduled: what `ctx.schedule` takes, a runner and its
 * own options included, less what `emit` decides. The key names the emit and
 * the reaction, so a retry emits the same jobs; a thread is the reaction's own
 * to open, as a scheduled job's is.
 */
export type SubscribeOptions = EnqueueOptions extends infer Options
  ? Options extends unknown
    ? Omit<Options, 'key' | 'replace' | 'threadId'>
    : never
  : never

/** One action that runs when an event is emitted. */
export interface EventSubscription {
  readonly kind: 'subscription'
  readonly event: EventBuilder
  readonly action: Action | ActionRef<StandardSchemaV1 | undefined, StandardSchemaV1 | undefined>
  readonly options: SubscribeOptions
}

/**
 * Run `action` whenever `event` is emitted, with the event's payload as its
 * input. Listed on a plugin's `on`:
 *
 * ```ts
 * on: (plugin) => [subscribe(todos.events.completed, plugin.actions.sendDigest)],
 * ```
 *
 * The payload must satisfy the action's input, checked here: an event whose
 * payload a subscriber cannot take is a compile error, not a job failing in a
 * worker nobody is watching. The action is an Action object, or a contract for
 * one in a plugin this one cannot import.
 */
export function subscribe<A extends Action, E extends Delivering<ActionInputOf<A>>>(
  event: E,
  action: A,
  options?: SubscribeOptions,
): EventSubscription
export function subscribe<
  R extends ActionRef<StandardSchemaV1 | undefined, StandardSchemaV1 | undefined>,
  E extends Delivering<RefInputOf<R>>,
>(event: E, action: R, options?: SubscribeOptions): EventSubscription
export function subscribe(
  event: EventBuilder,
  action: EventSubscription['action'],
  options: SubscribeOptions = {},
): EventSubscription {
  return { kind: 'subscription', event, action, options }
}

/** What `runtime.emit` needs that an action's context already has. */
export interface EmitOptions {
  /** Who the reactions run as: for a webhook, whoever its sender acts for. */
  principal: Principal
  /**
   * Names this emit, so a retry of it queues each reaction once: the webhook's
   * own delivery id, say. Each reaction is queued under
   * `${key}:event:${eventName}:${actionId}`, so one delivery may emit several
   * events under its id; emitting one event twice needs a key for each.
   * Without one, a retry queues the reactions again.
   */
  key?: string
}

/**
 * Say that something happened. Every action subscribed to the event is
 * scheduled with its payload, held until this invocation commits, like
 * `ctx.schedule`. Resolves once the payload is checked and the reactions are
 * held; it does not wait for them to run.
 *
 *     await ctx.event.emit(plugin.events.completed, { todoId: todo.id })
 *
 * Nothing subscribed is not an error: the payload is still checked, so a bad
 * one is found before the first subscriber arrives.
 */
export interface EventFacility {
  emit<E extends EventBuilder>(
    event: E,
    // Optional when the event's payload may be nothing.
    ...payload: undefined extends EventInputOf<E>
      ? [payload?: EventInputOf<E>]
      : [payload: EventInputOf<E>]
  ): Promise<void>
}
