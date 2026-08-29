/**
 * Never let a poll loop or a pending job hold the process open.
 *
 * A capability check rather than a platform assumption: `setInterval` returns a
 * number under DOM typings and a `Timeout` under Node, and core is written to
 * run under both.
 */
export function unrefIfPossible(timer: unknown): void {
  if (typeof timer !== 'object' || timer === null || !('unref' in timer)) return
  const unref = (timer as { unref?: unknown }).unref
  if (typeof unref === 'function') unref.call(timer)
}
