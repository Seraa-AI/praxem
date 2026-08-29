import type { Action, ActionInputOf } from './action'
import type { Principal } from './context'
import type { Part } from './part'
import type { Thread } from './thread'

/**
 * A plugin-declared kind of interactive work.
 *
 * The distinction this draws is the one the runtime was missing: a
 * `ThreadDefinition` is a KIND of work, a `Thread` is one durable instance of
 * it. A Todo does not own a thread because work can happen on it — each
 * execution is its own instance, and a definition is what says what those
 * instances mean.
 *
 * A definition answers: what kind of work is this, which parts may appear, who
 * may take part, and what happens to a message that carries no command. It
 * deliberately does not answer which topic is used, how replay works, how ids
 * propagate, or which process runs the work — those are the runtime's.
 */

/**
 * The input a message handler is invoked with.
 *
 * A message with no command part is a request in words, and this is all the
 * runtime can honestly say about it. Anything richer — history, attachments,
 * the model to use — belongs to the capability the action reaches for, not to
 * the frame that carried the text.
 */
export interface ThreadMessageInput {
  text: string
}

/**
 * An action that can answer a message: one whose input is satisfied by `{ text }`.
 *
 * Written as a conditional rather than a loose `Action` so a handler declared
 * with a wider input — one requiring fields the runtime has no way to supply —
 * is a compile error at the declaration rather than a validation failure at
 * 3am in a worker.
 */
export type MessageAction<A> = ThreadMessageInput extends ActionInputOf<A> ? A : never

/** The thread facts a policy decides against. Deliberately not the whole log. */
export interface ThreadAccessContext {
  /**
   * For `create`, the thread as it WOULD be — nothing is persisted yet, and
   * nothing will be if this returns false.
   */
  thread: Thread
  principal: Principal
}

/**
 * A thread definition is a security boundary, so every definition declares one.
 *
 * The operations stay distinct because they are genuinely different questions:
 * being allowed to read a transcript is not being allowed to add to it, and
 * neither is being allowed to stop work someone else started. A policy that
 * cannot answer denies — there is no permissive default, because the failure
 * mode of forgetting one is silent exposure.
 */
export interface ThreadAccessPolicy {
  /** Read the transcript: snapshot, join, replay. */
  read(context: ThreadAccessContext): boolean | Promise<boolean>
  /** Add to it — send a message, or run a command in it. */
  participate(context: ThreadAccessContext): boolean | Promise<boolean>
  /** Cancel the work in flight. */
  stop(context: ThreadAccessContext): boolean | Promise<boolean>
  /**
   * Bring this thread into existence. Falls back to `participate`, which is
   * the right default: whoever may add to a thread may start one.
   *
   * Asked BEFORE the thread is persisted, against a prospective record — so a
   * refused caller cannot reserve an id, bind it to a definition and an org,
   * and leave the legitimate creator unable to make the thread they meant.
   */
  create?(context: ThreadAccessContext): boolean | Promise<boolean>
}

export interface ThreadDefinitionInput<Messages> {
  describe?: string
  /**
   * The parts this kind of work is expected to produce.
   *
   * Documentation and client preloading, not enforcement: a thread legitimately
   * contains built-in parts and parts written by child actions from other
   * plugins, so a strict allowlist would block composition that is meant to
   * work. Runtime validation stays what it already is — a part must be
   * registered in this app.
   */
  parts?: readonly Part<any, any>[]
  /**
   * What answers a message carrying no command.
   *
   * An action, never a handler function. A free-form callback here would be a
   * second execution path with no validation, no middleware, no commit
   * boundary and no idempotency — every guarantee an action already has, given
   * up for the one case that needs them most. Routing to a declared action
   * means a message answered by a model meets exactly the rules a button press
   * meets.
   */
  messages?: { action: MessageAction<Messages> }
  access: ThreadAccessPolicy
}

export interface ThreadDefinition<Messages = unknown> {
  readonly kind: 'thread-definition'
  /** Assigned by `definePlugin`: `${pluginId}.${key}`. */
  readonly id: string
  readonly describe: string | undefined
  readonly parts: readonly Part<any, any>[]
  readonly messages: { action: Action<any, any, any, any> } | undefined
  readonly access: ThreadAccessPolicy
}

export type ThreadRecord = Record<string, ThreadDefinition<any>>

/** The factory a plugin's thread definitions are declared through. */
export type ThreadFactory = <Messages = undefined>(
  definition: ThreadDefinitionInput<Messages>,
) => ThreadDefinition<Messages>

export const defineThread: ThreadFactory = (definition) => ({
  kind: 'thread-definition',
  id: '',
  describe: definition.describe,
  parts: definition.parts ?? [],
  messages: definition.messages as { action: Action<any, any, any, any> } | undefined,
  access: definition.access,
})
