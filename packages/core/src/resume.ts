import type { Cursor } from '@praxem/protocol'

/**
 * What kind of replay a client is about to receive.
 *
 * The client has to be told, not left to infer. It cannot render honestly
 * otherwise: `offset` means append to what is on screen, `full-replay` means
 * discard and rebuild, `expired` means stop pretending and reload from history.
 * A client that guesses either duplicates content or spins.
 */
export type ResumeMode =
  /** Events after the client's cursor. Append them. */
  | 'offset'
  /** The whole thread from the beginning. Replace what is on screen. */
  | 'full-replay'
  /** Nothing live and nothing to replay — the thread is empty or complete. */
  | 'none'
  /** The cursor is gone from the log. Reload from canonical history. */
  | 'expired'

export interface ResumeRequest {
  /** What the client last applied, if anything. */
  cursor?: Cursor | undefined
  /** Whether that cursor is still findable in the log. */
  cursorFound: boolean
  /** Whether the log holds anything at all. */
  hasEvents: boolean
}

export interface ResumeResolution {
  mode: ResumeMode
  /** Where the replay should start. Absent means from the beginning. */
  after?: Cursor | undefined
}

/**
 * Decide what to send, given what the client claims to have.
 *
 * A pure function on purpose. The production system this is modelled on
 * extracted the same decision out of its stream service so all four modes and
 * their edges could be tested without Redis — and the edges are where this goes
 * wrong: honouring an offset whose cursor the server can no longer locate sends
 * the client a stream starting from the wrong place, which is worse than
 * re-sending everything.
 */
export function selectResume(request: ResumeRequest): ResumeResolution {
  if (!request.hasEvents) return { mode: 'none' }

  // A first-time join: nothing to resume from, so everything is new.
  if (request.cursor === undefined) return { mode: 'full-replay' }

  // The client holds a position the log no longer contains. Trimmed, expired,
  // or from a thread that was rebuilt. Never guess a starting point.
  if (!request.cursorFound) return { mode: 'expired' }

  return { mode: 'offset', after: request.cursor }
}
