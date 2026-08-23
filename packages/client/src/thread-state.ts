import type { Cursor, MessagePartWire, ThreadEvent, ThreadRole } from '@noda/protocol'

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
}

export interface ThreadState {
  messages: ThreadMessageState[]
  cursor: Cursor | undefined
}

/**
 * Shared instance: `useSyncExternalStore` compares snapshots by identity, so a
 * thread with no events yet must return the SAME empty state every read.
 */
const EMPTY_THREAD_STATE: ThreadState = { messages: [], cursor: undefined }

export function emptyThreadState(): ThreadState {
  return EMPTY_THREAD_STATE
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
  if (cursor !== undefined && state.cursor && cursor <= state.cursor) return state

  const messages = [...state.messages]
  const indexOf = (messageId: string) => messages.findIndex((message) => message.id === messageId)

  switch (event.type) {
    case 'message.started': {
      if (indexOf(event.messageId) === -1) {
        messages.push({ id: event.messageId, role: event.role, status: 'streaming', parts: [] })
      }
      break
    }
    case 'message.part': {
      const index = indexOf(event.messageId)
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
      if (index !== -1) messages[index] = { ...messages[index]!, status: 'completed' }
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
  return { messages, cursor: cursor ?? state.cursor }
}

function upsertPart(parts: MessagePartWire[], part: MessagePartWire): MessagePartWire[] {
  const index = parts.findIndex((existing) => existing.id === part.id)
  if (index === -1) return [...parts, part]
  const next = [...parts]
  next[index] = part
  return next
}
