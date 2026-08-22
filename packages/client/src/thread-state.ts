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

/** Pure reducer: same events in any order of delivery converge to the same view. */
export function applyThreadEvent(
  state: ThreadState,
  event: ThreadEvent,
  cursor: Cursor,
): ThreadState {
  // Events at or before the current cursor were already applied.
  if (state.cursor && cursor <= state.cursor) return state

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

  return { messages, cursor }
}

function upsertPart(parts: MessagePartWire[], part: MessagePartWire): MessagePartWire[] {
  const index = parts.findIndex((existing) => existing.id === part.id)
  if (index === -1) return [...parts, part]
  const next = [...parts]
  next[index] = part
  return next
}
