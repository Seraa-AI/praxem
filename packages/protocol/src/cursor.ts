import type { Cursor } from './frames'

/**
 * A cursor is a monotonic sequence token, and this is the only place that knows
 * how to order one.
 *
 * The comparison used to be `<=` wherever a cursor was compared, which held
 * only because the in-memory store happened to emit zero-padded decimals. A
 * store with native ids of its own — Redis Streams hands out `1712345678901-0`
 * — orders differently under string comparison as soon as the millisecond
 * component changes width, and the failure is silent: a resume starts from the
 * wrong place and the client is told it is caught up.
 *
 * So a store keeps its native ids to itself and issues sequence tokens. That is
 * a real constraint on a store implementation, not a convention: whatever a
 * `ThreadStore` returns from `append` must be orderable by this function, and
 * mapping a sequence back to a native id is the store's own business.
 */

/** Negative if `a` is older, zero if equal, positive if `a` is newer. */
export function compareCursors(a: Cursor, b: Cursor): number {
  const left = Number(a)
  const right = Number(b)

  // A non-numeric cursor is a store that broke the contract. Falling back to
  // string comparison would hide that until a resume silently skipped events,
  // which is the failure this function exists to prevent.
  if (!Number.isFinite(left) || !Number.isFinite(right)) {
    throw new Error(
      `Cursor "${!Number.isFinite(left) ? a : b}" is not a sequence token. A ThreadStore must ` +
        'issue monotonic sequence cursors and keep its native ids internal.',
    )
  }

  return left - right
}

/** Whether `cursor` names a position the reader has already applied. */
export function cursorAtOrBefore(cursor: Cursor, applied: Cursor): boolean {
  return compareCursors(cursor, applied) <= 0
}

/** Whether `cursor` names a position after `applied` — the resume filter. */
export function cursorAfter(cursor: Cursor, applied: Cursor): boolean {
  return compareCursors(cursor, applied) > 0
}
