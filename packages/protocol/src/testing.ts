/**
 * The value model as cases, for every adapter that carries values to run the
 * same checks against: a transport, a store, a queue. Each must hand back a
 * supported value as `sameValue` with what it was given, and refuse an
 * unsupported one with the path and problem named here.
 *
 * Values are built fresh by each call, so an adapter that mutates what it is
 * given cannot pass a later case by accident.
 */

export interface SupportedValueCase {
  name: string
  value: () => unknown
}

export interface RejectedValueCase {
  name: string
  value: () => unknown
  /** `SerializationError.path`. */
  path: string
  /** The end of `SerializationError.message`, after the path. */
  problem: string
}

/** `depth` arrays, one inside the next, around a 1. */
function nested(depth: number): unknown {
  let value: unknown = 1
  for (let level = 0; level < depth; level++) value = [value]
  return value
}

class Decimal {
  constructor(readonly digits: string) {}
  toJSON() {
    return this.digits
  }
}

export const supportedValues: readonly SupportedValueCase[] = [
  { name: 'null', value: () => null },
  { name: 'a string', value: () => 'Nairobi · ¥ · 🚀' },
  { name: 'an empty string', value: () => '' },
  { name: 'a number', value: () => -12.5 },
  { name: 'the largest safe integer', value: () => Number.MAX_SAFE_INTEGER },
  { name: 'a boolean', value: () => false },
  { name: 'a Date at the root', value: () => new Date('2026-12-21T10:00:00.000Z') },
  { name: 'the epoch', value: () => new Date(0) },
  { name: 'a Date before the epoch', value: () => new Date('1969-07-20T20:17:40.000Z') },
  { name: 'a bigint past 2^53', value: () => 9_007_199_254_740_993n },
  { name: 'a negative bigint', value: () => -42n },
  { name: 'a zero bigint', value: () => 0n },
  { name: 'undefined at the root', value: () => undefined },
  { name: 'an undefined member, keeping its key', value: () => ({ deletedAt: undefined }) },
  { name: 'undefined in an array', value: () => [1, undefined, 3] },
  {
    name: 'tagged values nested in objects and arrays',
    value: () => ({
      invoice: {
        id: 42n,
        dueDate: new Date('2027-01-31T00:00:00.000Z'),
        lines: [
          { amount: 1_250n, note: undefined },
          { amount: 999n, paidAt: new Date('2026-12-01T08:30:00.000Z') },
        ],
      },
    }),
  },
  { name: 'a key with a dot in it', value: () => ({ 'a.b': new Date(1) }) },
  { name: 'keys that look like indexes', value: () => ({ '0': 1n, '10': 'x', '2': null }) },
  { name: 'keys named constructor and prototype', value: () => ({ constructor: 1, prototype: 2 }) },
  { name: 'a bigint at the digit limit', value: () => 10n ** 999n },
  { name: 'a negative bigint at the digit limit', value: () => -(10n ** 999n) },
  { name: 'nesting at the depth limit', value: () => nested(128) },
  {
    name: 'an object without a prototype',
    value: () => {
      const bare: Record<string, unknown> = Object.create(null)
      bare.at = new Date(5)
      return bare
    },
  },
  {
    name: 'one object in two places, arriving as two copies',
    value: () => {
      const tag = { at: new Date(7) }
      return { first: tag, second: tag }
    },
  },
]

export const rejectedValues: readonly RejectedValueCase[] = [
  { name: 'NaN', value: () => ({ total: NaN }), path: 'total', problem: 'non-finite number NaN' },
  {
    name: 'Infinity',
    value: () => ({ rate: Infinity }),
    path: 'rate',
    problem: 'non-finite number Infinity',
  },
  {
    name: '-Infinity',
    value: () => [-Infinity],
    path: '[0]',
    problem: 'non-finite number -Infinity',
  },
  {
    name: 'an invalid Date',
    value: () => ({ at: new Date('not a date') }),
    path: 'at',
    problem: 'invalid Date',
  },
  {
    name: 'a class instance, even one with toJSON',
    value: () => ({ invoice: { total: new Decimal('10.50') } }),
    path: 'invoice.total',
    problem: 'Decimal instance',
  },
  { name: 'a Map', value: () => ({ byId: new Map() }), path: 'byId', problem: 'Map instance' },
  { name: 'a Set', value: () => [new Set()], path: '[0]', problem: 'Set instance' },
  {
    name: 'bytes',
    value: () => ({ file: new Uint8Array(1) }),
    path: 'file',
    problem: 'Uint8Array instance',
  },
  { name: 'a function', value: () => ({ run: () => 1 }), path: 'run', problem: 'function' },
  { name: 'a symbol', value: () => ({ s: Symbol('s') }), path: 's', problem: 'symbol' },
  {
    name: 'a cycle',
    value: () => {
      const node: { self?: unknown } = {}
      node.self = node
      return { node }
    },
    path: 'node.self',
    problem: 'circular reference',
  },
  {
    name: 'a "__proto__" key',
    value: (): unknown => JSON.parse('{"__proto__": {"admin": true}}'),
    path: '__proto__',
    problem: 'a "__proto__" key',
  },
  {
    name: 'a "constructor" holding a "prototype", which a deep merge would follow',
    value: () => ({ options: { constructor: { prototype: { admin: true } } } }),
    path: 'options.constructor',
    problem: 'a "constructor" holding a "prototype"',
  },
  {
    name: 'a bigint past the digit limit',
    value: () => ({ n: 10n ** 1000n }),
    path: 'n',
    problem: 'bigint longer than 1000 digits',
  },
  {
    name: 'nesting past the depth limit',
    value: () => nested(129),
    // The path is cut short in the message, which is all `path` holds.
    path: `${'[0]'.repeat(100)}…`,
    problem: 'nested deeper than 128',
  },
  {
    name: 'a key that would forge a log line, which is quoted',
    value: () => ({ 'a\nINFO forged': NaN }),
    path: '["a\\nINFO forged"]',
    problem: 'non-finite number NaN',
  },
]

/**
 * Whether two values mean the same: a `Date` by its instant, a `bigint` by
 * value, an object by the same keys, `undefined` members included. Identity
 * is not compared, and nor is an object's prototype being null or Object's.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let index = 0; index < a.length; index++) {
      if (!sameValue(a[index], b[index])) return false
    }
    return true
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a)
    if (keys.length !== Object.keys(b).length) return false
    return keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
  }
  return a === b
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
