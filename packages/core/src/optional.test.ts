import { describe, expect, it } from 'vitest'
import { definedEntries, spreadIf } from './optional'

describe('spreadIf', () => {
  it('includes a property that has a value', () => {
    expect({ a: 1, ...spreadIf('b', 2) }).toEqual({ a: 1, b: 2 })
  })

  it('omits the key entirely when there is nothing to say', () => {
    const built = { a: 1, ...spreadIf('b', undefined) }

    // Absent, not present-and-undefined. `exactOptionalPropertyTypes` treats
    // those as different things, and a store that persists the second writes a
    // null nobody asked for.
    expect('b' in built).toBe(false)
    expect(Object.keys(built)).toEqual(['a'])
  })

  it('treats null as absent too', () => {
    // Arrives from JSON and from stores with no way to express "missing".
    expect('b' in { ...spreadIf('b', null) }).toBe(false)
  })

  it('keeps values that are falsy but real', () => {
    // The bug the ternary form invites: `value ? {...} : {}` drops 0, '' and
    // false, which are answers rather than absences.
    expect(spreadIf('n', 0)).toEqual({ n: 0 })
    expect(spreadIf('s', '')).toEqual({ s: '' })
    expect(spreadIf('b', false)).toEqual({ b: false })
  })
})

describe('definedEntries', () => {
  it('keeps what has a value and drops what does not', () => {
    const built = definedEntries({ a: 1, b: undefined, c: null, d: false })

    expect(built).toEqual({ a: 1, d: false })
    expect('b' in built).toBe(false)
    expect('c' in built).toBe(false)
  })
})
