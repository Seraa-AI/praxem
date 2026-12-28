import { describe, expect, it } from 'vitest'
import { rejectedValues, sameValue, supportedValues } from './testing'
import { SerializationError, assertValue, canonicalize, valueCodec } from './value'

/** The fingerprint Praxem used before the codec, verbatim. Stored claims hold these. */
function legacyFingerprint(input: unknown): string {
  return JSON.stringify(input ?? null, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )
  })
}

const roundTrip = (value: unknown) => valueCodec.decode(valueCodec.encode(value))

function serializationError(run: () => unknown): SerializationError {
  try {
    run()
  } catch (error) {
    if (error instanceof SerializationError) return error
    throw error
  }
  throw new Error('expected a SerializationError')
}

describe('the value model', () => {
  it.each(supportedValues)('round-trips $name', ({ value }) => {
    expect(sameValue(roundTrip(value()), value())).toBe(true)
  })

  it.each(supportedValues)('accepts $name in process', ({ value }) => {
    expect(() => assertValue(value())).not.toThrow()
  })

  it.each(rejectedValues)('refuses $name with its path, everywhere', ({ value, path, problem }) => {
    for (const run of [assertValue, valueCodec.encode, canonicalize]) {
      const error = serializationError(() => run(value()))
      expect(error.path).toBe(path)
      expect(error.message).toBe(`Unsupported value at ${path}: ${problem}`)
    }
  })

  it('tells the difference sameValue exists for', () => {
    expect(sameValue({ a: undefined }, {})).toBe(false)
    expect(sameValue(new Date(1), '1970-01-01T00:00:00.001Z')).toBe(false)
    expect(sameValue(1n, 1)).toBe(false)
    expect(sameValue([undefined], [null])).toBe(false)
  })
})

describe('encode', () => {
  it('writes readable JSON, with the tags beside it', () => {
    const text = valueCodec.encode({
      id: 42n,
      createdAt: new Date('2026-12-21T10:00:00Z'),
      deletedAt: undefined,
    })
    expect(JSON.parse(text)).toEqual({
      json: { id: '42', createdAt: '2026-12-21T10:00:00.000Z', deletedAt: null },
      meta: {
        values: [
          [['id'], 'bigint'],
          [['createdAt'], 'Date'],
          [['deletedAt'], 'undefined'],
        ],
      },
    })
  })

  it('leaves meta out when nothing is tagged', () => {
    expect(valueCodec.encode({ a: [1, 'b', null] })).toBe('{"json":{"a":[1,"b",null]}}')
  })
})

describe('decode', () => {
  const malformed: Array<[string, string]> = [
    ['not JSON', '{'],
    ['no "json"', '{"meta":{"values":[]}}'],
    ['an extra key', '{"json":1,"extra":2}'],
    ['meta without values', '{"json":1,"meta":{}}'],
    ['an extra meta key', '{"json":1,"meta":{"values":[],"x":1}}'],
    ['an entry that is not a pair', '{"json":"x","meta":{"values":[[[]]]}}'],
    ['an unknown tag', '{"json":"x","meta":{"values":[[[],"Decimal"]]}}'],
    ['a fractional index', '{"json":["x"],"meta":{"values":[[[0.5],"bigint"]]}}'],
    ['a path missing from json', '{"json":{},"meta":{"values":[[["a"],"bigint"]]}}'],
    ['an index on an object', '{"json":{"0":"1"},"meta":{"values":[[[0],"bigint"]]}}'],
    ['a key on an array', '{"json":["1"],"meta":{"values":[[["0"],"bigint"]]}}'],
    ['an index past the end', '{"json":["1"],"meta":{"values":[[[1],"bigint"]]}}'],
    [
      'a path tagged twice',
      '{"json":{"a":"1"},"meta":{"values":[[["a"],"bigint"],[["a"],"bigint"]]}}',
    ],
    [
      'a tagged root with other tags',
      '{"json":"1","meta":{"values":[[[],"bigint"],[["a"],"bigint"]]}}',
    ],
    [
      'a path through a tagged leaf',
      '{"json":{"a":"1"},"meta":{"values":[[["a"],"bigint"],[["a","b"],"bigint"]]}}',
    ],
    ['a date that is not ISO', '{"json":"2026-12-21","meta":{"values":[[[],"Date"]]}}'],
    ['a date that is not a string', '{"json":0,"meta":{"values":[[[],"Date"]]}}'],
    ['a bigint with a leading zero', '{"json":"01","meta":{"values":[[[],"bigint"]]}}'],
    ['a negative zero bigint', '{"json":"-0","meta":{"values":[[[],"bigint"]]}}'],
    ['a bigint that is a number', '{"json":1,"meta":{"values":[[[],"bigint"]]}}'],
    ['undefined that is not null', '{"json":0,"meta":{"values":[[[],"undefined"]]}}'],
  ]

  it.each(malformed)('refuses %s', (_name, text) => {
    expect(serializationError(() => valueCodec.decode(text)).message).toMatch(/^Malformed value: /)
  })

  it('never walks into a prototype', () => {
    const text =
      '{"json":{"__proto__":{"polluted":"1"}},"meta":{"values":[[["__proto__","polluted"],"bigint"]]}}'
    expect(serializationError(() => valueCodec.decode(text)).message).toMatch(/__proto__/)
    expect(Reflect.get({}, 'polluted')).toBeUndefined()
  })

  // What reaches the app must already be safe to deep-merge, tagged or not.
  const hostile: Array<[string, string, RegExp]> = [
    [
      'a "__proto__" key with no tags',
      '{"json":{"a":[{"__proto__":{"admin":true}}]}}',
      /"__proto__" key at a\[0\]\.__proto__/,
    ],
    [
      'a "constructor" holding a "prototype"',
      '{"json":{"constructor":{"prototype":{}}}}',
      /"constructor" holding a "prototype"/,
    ],
    [
      'nesting past the depth limit',
      `{"json":${'['.repeat(129)}${']'.repeat(129)}}`,
      /nested deeper than 128/,
    ],
    [
      'a path past the depth limit',
      `{"json":1,"meta":{"values":[[${JSON.stringify(Array(129).fill('a'))},"bigint"]]}}`,
      /a path deeper than 128/,
    ],
    [
      'a bigint past the digit limit',
      `{"json":"${'9'.repeat(1001)}","meta":{"values":[[[],"bigint"]]}}`,
      /at most 1000 digits/,
    ],
    [
      'a long date string',
      `{"json":"2026-12-21T10:00:00.000Z${' '.repeat(10_000)}","meta":{"values":[[[],"Date"]]}}`,
      /ISO date string/,
    ],
  ]

  it.each(hostile)('refuses %s', (_name, text, message) => {
    expect(serializationError(() => valueCodec.decode(text)).message).toMatch(message)
  })

  it('refuses very deep nesting cleanly, not with a stack overflow', () => {
    const text = `{"json":${'['.repeat(200_000)}${']'.repeat(200_000)}}`
    expect(serializationError(() => valueCodec.decode(text)).message).toMatch(/nested deeper/)
  })

  it('refuses a huge bigint before parsing it', () => {
    const text = `{"json":"${'9'.repeat(1_000_000)}","meta":{"values":[[[],"bigint"]]}}`
    const started = performance.now()
    expect(serializationError(() => valueCodec.decode(text)).message).toMatch(/at most 1000 digits/)
    // Parsing it would take over 100ms; refusing it is a length check.
    expect(performance.now() - started).toBeLessThan(50)
  })

  it('keeps text from the other side out of messages, or quoted and short', () => {
    const forged = 'x\n[INFO] user=admin logged in'
    const messages = [
      `{"json":{${JSON.stringify(forged)}:{"__proto__":1}}}`,
      `{"json":"x","meta":{"values":[[[],${JSON.stringify(forged.repeat(1000))}]]}}`,
      `{"json":{},"meta":{"values":[[[${JSON.stringify(forged)}],"bigint"]]}}`,
    ].map((text) => serializationError(() => valueCodec.decode(text)).message)
    for (const message of messages) {
      expect(message).not.toContain('\n')
      expect(message.length).toBeLessThan(400)
    }
  })

  it('refuses text over the size limit before parsing it', () => {
    const text = valueCodec.encode('x'.repeat(100))
    expect(serializationError(() => valueCodec.decode(text, { maxBytes: 50 })).message).toMatch(
      /exceeds 50/,
    )
    expect(valueCodec.decode(text, { maxBytes: 200 })).toBe('x'.repeat(100))
  })
})

describe('canonicalize', () => {
  const plain: unknown[] = [
    undefined,
    null,
    0,
    -1.5,
    'text',
    true,
    [],
    {},
    [3, 1, 2],
    { b: 1, a: 2 },
    { z: { y: [{ b: 1, a: null }] }, a: 'x' },
    { '10': 'ten', '2': 'two', b: 'bee', a: 'ay' },
    { note: undefined, amount: 5 },
    { emoji: '🚀', quote: '"', newline: '\n' },
  ]

  it.each(plain)('keeps the legacy fingerprint for plain JSON: %j', (value) => {
    expect(canonicalize(value)).toBe(legacyFingerprint(value))
  })

  it('ignores the order keys were written in, tagged or not', () => {
    const at = new Date(9)
    expect(canonicalize({ a: 1n, b: at, c: [undefined] })).toBe(
      canonicalize({ c: [undefined], b: new Date(9), a: 1n }),
    )
  })

  it('keeps types apart that JSON would merge', () => {
    expect(canonicalize({ at: new Date(0) })).not.toBe(
      canonicalize({ at: '1970-01-01T00:00:00.000Z' }),
    )
    expect(canonicalize({ id: 1n })).not.toBe(canonicalize({ id: '1' }))
    expect(canonicalize([undefined])).not.toBe(canonicalize([null]))
  })

  it('treats an undefined member as absent, as a schema does', () => {
    expect(canonicalize({ note: undefined })).toBe(canonicalize({}))
  })

  it('cannot collide with plain JSON shaped like its tagged form', () => {
    const tagged = canonicalize({ at: new Date(0) })
    const lookalike = {
      json: { at: '1970-01-01T00:00:00.000Z' },
      meta: { values: [[['at'], 'Date']] },
    }
    expect(tagged.startsWith('~praxem1:')).toBe(true)
    expect(canonicalize(lookalike)).not.toBe(tagged)
    expect(tagged).toBe(`~praxem1:${canonicalize(lookalike)}`)
  })
})
