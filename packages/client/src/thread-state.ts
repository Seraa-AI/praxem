import { spreadIf } from '@praxem/core'
import { cursorAtOrBefore } from '@praxem/protocol'
import type {
  Cursor,
  MessagePartWire,
  ThreadEvent,
  ThreadRole,
  ThreadStatusWire,
} from '@praxem/protocol'

/**
 * Live view of one thread. Parts are keyed by id, so a progress part that
 * updates in place replaces rather than appends — and replaying an event the
 * client already saw is idempotent (brief §24).
 */
export interface ThreadMessageState {
  id: string
  role: ThreadRole
  status: 'streaming' | 'completed' | 'failed'
  parts: MessagePartWire[]
  error?: { code: string; message: string }
  /**
   * Present while this message exists only on this client. It is rendered like
   * any other, and replaced the moment the server's durable copy arrives.
   */
  pending?: true
  /** Its parts are this client's guess, waiting for the server's first one. */
  localParts?: true
  /**
   * Parts that were streamed but never logged.
   *
   * Held so they can be retired when the message completes: a transient part is
   * live-only by definition, and a completed message *is* the transcript. Left
   * on screen, a status line outlives the work it described — "Done 100%"
   * sitting under a finished answer forever.
   */
  transientParts?: readonly string[]
}

export interface ThreadState {
  messages: ThreadMessageState[]
  cursor: Cursor | undefined
  /**
   * What the server says the thread is doing.
   *
   * Told rather than inferred. A thread whose last message is complete looks
   * idle from the client's side even while the server is mid-turn on a message
   * this client has not been shown — and a message queued behind a long turn is
   * indistinguishable from one that was dropped.
   */
  turn: ThreadTurnState
}

export interface ThreadTurnState {
  running: boolean
  activeMessageId?: string
  /** Turns accepted and waiting their go, including this client's. */
  queued: number
}

/**
 * Show a message before the server has acknowledged it.
 *
 * The alternative is an input that clears into silence for a round trip, which
 * reads as a dropped message. The local copy carries the `clientId` the send
 * used, which is how it is recognised and retired rather than duplicated.
 */
export function addPendingMessage(
  state: ThreadState,
  clientId: string,
  parts: MessagePartWire[],
): ThreadState {
  return {
    ...state,
    messages: [
      ...state.messages,
      { id: clientId, role: 'user', status: 'completed', parts, pending: true },
    ],
  }
}

/**
 * Shared instance: `useSyncExternalStore` compares snapshots by identity, so a
 * thread with no events yet must return the SAME empty state every read.
 */
const EMPTY_THREAD_STATE: ThreadState = {
  messages: [],
  cursor: undefined,
  turn: { running: false, queued: 0 },
}

export function emptyThreadState(): ThreadState {
  return EMPTY_THREAD_STATE
}

/** Replace the turn state with what the server just reported. */
export function applyThreadStatus(state: ThreadState, status: ThreadStatusWire): ThreadState {
  return {
    ...state,
    turn: {
      running: status.running,
      ...spreadIf('activeMessageId', status.activeMessageId),
      queued: status.queued,
    },
  }
}

/**
 * Pure reducer over the thread log.
 *
 * `cursor` is absent for a transient event, which is streamed but never
 * appended: it applies to what is on screen now and must not move the cursor,
 * or a later reconnect would resume past durable events it never saw.
 */
export function applyThreadEvent(
  state: ThreadState,
  event: ThreadEvent,
  cursor?: Cursor,
): ThreadState {
  // Events at or before the current cursor were already applied.
  if (cursor !== undefined && state.cursor && cursorAtOrBefore(cursor, state.cursor)) return state

  const messages = [...state.messages]
  const indexOf = (messageId: string) => messages.findIndex((message) => message.id === messageId)

  switch (event.type) {
    case 'message.started': {
      // The durable copy of a message this client already showed: replace it in
      // place, keeping its position, so nothing jumps and nothing doubles.
      const pendingIndex = event.clientId
        ? messages.findIndex((message) => message.pending && message.id === event.clientId)
        : -1

      if (pendingIndex !== -1) {
        // `pending` is dropped rather than set to undefined: the flag's absence
        // is what marks the message as the server's.
        const { pending, ...local } = messages[pendingIndex]!
        void pending
        messages[pendingIndex] = {
          ...local,
          id: event.messageId,
          role: event.role,
          status: 'streaming',
          // The local parts stay on screen until the server's first one
          // arrives, which avoids a flash of an empty message. The flag is what
          // tells the next part to replace them rather than append to them.
          localParts: true,
        }
        break
      }

      if (indexOf(event.messageId) === -1) {
        messages.push({ id: event.messageId, role: event.role, status: 'streaming', parts: [] })
      }
      break
    }
    case 'message.part': {
      const index = indexOf(event.messageId)
      // No cursor means the event holds no position in the log — which is
      // exactly what makes it transient. The same signal, read twice.
      const transient = cursor === undefined
      // A message that replaced a local one still holds the parts this client
      // guessed at. The server's are canonical, so the first durable part
      // clears them rather than landing beside them.
      if (index !== -1 && messages[index]!.localParts) {
        const { localParts, ...replaced } = messages[index]!
        void localParts
        messages[index] = { ...replaced, parts: [] }
      }

      const message =
        index === -1
          ? {
              id: event.messageId,
              role: 'assistant' as ThreadRole,
              status: 'streaming' as const,
              parts: [],
            }
          : messages[index]!
      messages[index === -1 ? messages.length : index] = {
        ...message,
        parts: upsertPart(message.parts, event.part),
        ...(transient
          ? { transientParts: [...new Set([...(message.transientParts ?? []), event.part.id])] }
          : {}),
      }
      break
    }
    case 'message.part.delta': {
      const index = indexOf(event.messageId)
      if (index === -1) return state

      const message = messages[index]!
      const partIndex = message.parts.findIndex((part) => part.id === event.partId)

      // A delta for a part that has not opened yet creates it. Text is the only
      // thing that streams this way, so the name is not in doubt.
      const existing =
        partIndex === -1
          ? { id: event.partId, name: 'text', data: { text: '' } }
          : message.parts[partIndex]!

      const previous = (existing.data as { text?: string }).text ?? ''
      const updated = {
        ...existing,
        data: { ...(existing.data as object), text: previous + event.delta },
      }

      const parts = [...message.parts]
      if (partIndex === -1) parts.push(updated)
      else parts[partIndex] = updated

      messages[index] = { ...message, parts }
      break
    }
    case 'message.completed': {
      const index = indexOf(event.messageId)
      if (index === -1) break

      // Retire the live-only parts: what remains is what a reader coming back
      // tomorrow would see, which is what they should see now.
      const { transientParts, ...message } = messages[index]!
      messages[index] = {
        ...message,
        status: 'completed',
        parts: transientParts?.length
          ? message.parts.filter((part) => !transientParts.includes(part.id))
          : message.parts,
      }
      break
    }
    case 'message.failed': {
      const index = indexOf(event.messageId)
      if (index !== -1)
        messages[index] = { ...messages[index]!, status: 'failed', error: event.error }
      break
    }
  }

  // A transient event leaves the cursor where it was: it holds no position in
  // the log, and claiming one would make a reconnect skip real events.
  return { ...state, messages, cursor: cursor ?? state.cursor }
}

function upsertPart(parts: MessagePartWire[], part: MessagePartWire): MessagePartWire[] {
  const index = parts.findIndex((existing) => existing.id === part.id)
  if (index === -1) return [...parts, part]
  const next = [...parts]
  next[index] = part
  return next
}
