import { useCallback, useRef, useSyncExternalStore } from 'react'

/** Whether two selections are the same, so the component need not render again. */
export type Equality<S> = (previous: S, next: S) => boolean

/**
 * Equal when both are the same value, or arrays or plain objects whose
 * members are each the same value. One level deep: enough for a selection
 * like `({ title, status })` or `items.filter(...)`, which build a fresh
 * container around members the cache already holds.
 */
export function shallowEqual(previous: unknown, next: unknown): boolean {
  if (Object.is(previous, next)) return true
  if (Array.isArray(previous) && Array.isArray(next)) {
    return previous.length === next.length && previous.every((item, i) => Object.is(item, next[i]))
  }
  if (!isPlainObject(previous) || !isPlainObject(next)) return false
  const keys = Object.keys(previous)
  if (keys.length !== Object.keys(next).length) return false
  return keys.every(
    (key) => Object.prototype.hasOwnProperty.call(next, key) && Object.is(previous[key], next[key]),
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * `useSyncExternalStore`, rendering only when the selected part changes.
 *
 * React compares snapshots with `Object.is`, so a selector that builds a new
 * object every time would render on every change to the store, or loop. This
 * keeps the last selection and hands it back whenever the new one is equal to
 * it, so the snapshot only changes identity when what the component reads did.
 */
export function useSelected<T, S>(
  subscribe: (onChange: () => void) => () => void,
  getSnapshot: () => T,
  select: (value: T) => S,
  equal: Equality<S>,
): S {
  const memo = useRef<{ source: T; select: (value: T) => S; selected: S } | undefined>(undefined)

  const selectSnapshot = useCallback((): S => {
    const source = getSnapshot()
    const last = memo.current
    // Same input, same function: nothing to work out again.
    if (last && Object.is(last.source, source) && last.select === select) return last.selected
    const selected = select(source)
    // Same answer: keep the old identity, so React sees nothing to render.
    if (last && equal(last.selected, selected)) {
      memo.current = { source, select, selected: last.selected }
      return last.selected
    }
    memo.current = { source, select, selected }
    return selected
  }, [getSnapshot, select, equal])

  return useSyncExternalStore(subscribe, selectSnapshot, selectSnapshot)
}
