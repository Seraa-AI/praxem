import { describe, expect, it } from 'vitest'
import { compareCursors, cursorAfter, cursorAtOrBefore } from './cursor'

describe('cursor ordering', () => {
  it('orders by sequence, not by string', () => {
    // The case string comparison gets wrong: 9 sorts after 10 lexically.
    expect(compareCursors('9', '10')).toBeLessThan(0)
    expect(cursorAtOrBefore('9', '10')).toBe(true)
    expect(cursorAfter('10', '9')).toBe(true)
  })

  it('reads zero-padded cursors as the same sequence', () => {
    expect(compareCursors('000000000007', '7')).toBe(0)
    expect(cursorAtOrBefore('000000000007', '7')).toBe(true)
  })

  it('refuses a cursor that is not a sequence token', () => {
    // A Redis Stream id reaching a comparison means a store leaked its native
    // ids. Failing loudly beats a resume that silently starts in the wrong place.
    expect(() => compareCursors('1712345678901-0', '5')).toThrow(/not a sequence token/)
  })
})
