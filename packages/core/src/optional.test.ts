import { describe, expect, it } from 'vitest'
import { definedEntries, spreadIf, suppliedEntries } from './optional'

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

describe('suppliedEntries', () => {
  it('keeps a null, because a null is an answer', () => {
    // The distinction from `definedEntries`, and the reason both exist. An ORM
    // reads a present null as "set this column to NULL" and an absent key as
    // "do not touch it", so dropping the null turns "clear the parent" into
    // "leave the parent alone" — a patch that silently does nothing.
    const built = suppliedEntries({ parentId: null, title: 'kept', summary: undefined })

    expect(built).toEqual({ parentId: null, title: 'kept' })
    expect('summary' in built).toBe(false)
    expect(definedEntries({ parentId: null }).parentId).toBeUndefined()
  })

  it('keeps values that are falsy but real', () => {
    expect(suppliedEntries({ n: 0, s: '', b: false })).toEqual({ n: 0, s: '', b: false })
  })
})
