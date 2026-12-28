import { bytesOver, type DecodeOptions } from './size'

/**
 * The values Praxem carries between a caller and an action, whatever lies in
 * between: a function call, a socket, a queue or a stored replay. A value
 * means the same thing on both sides of each.
 *
 * Supported: JSON, plus `Date`, `bigint` and `undefined`. Everything else is
 * refused, with the path to it, rather than converted: `NaN` and an invalid
 * date are usually an upstream calculation gone wrong, and a class instance
 * such as a `Decimal` would arrive as whatever its `toJSON` chose to keep.
 *
 * What a value is made of, and what it is not:
 * - An object's own enumerable string keys. Symbol keys, non-enumerable
 *   properties and named properties on an array are not part of it, and do
 *   not travel, as with JSON.
 * - `-0` is `0`. JSON has no negative zero, and no amount or count means
 *   anything different with one.
 * - A value shared in two places arrives as two copies. Identity is not part
 *   of a value's meaning; a cycle has no copy, so it is refused.
 *
 * Encoding, decoding and canonicalizing all walk a value with the one walker
 * below, so text from the other side is held to exactly the model a value
 * going out is, and nothing reaches the caller that could not have been sent.
 * The model has limits for that reason: no key that reaches a prototype when
 * merged into an object, no nesting deeper than `MAX_DEPTH`, no bigint longer
 * than `MAX_BIGINT_DIGITS`. There is no way to register a type: a payload can
 * never name code to run.
 */

/** Thrown for a value outside the model, or text that is not an encoded value. */
export class SerializationError extends Error {
  override readonly name = 'SerializationError'

  constructor(
    message: string,
    /** Where in the value, as `invoice.lines[0].total`, when it is about one. */
    readonly path?: string,
  ) {
    super(message)
  }
}

/** A step into a value: an object key or an array index. */
export type ValuePathSegment = string | number

/** What a tagged JSON leaf stands for. */
export type ValueTag = 'Date' | 'bigint' | 'undefined'

/**
 * The encoded form: the value as JSON, and which leaves of it stand for
 * something JSON has no word for. `meta` is left out when nothing is tagged.
 *
 * ```json
 * { "json": { "at": "2026-12-21T10:00:00.000Z" }, "meta": { "values": [[["at"], "Date"]] } }
 * ```
 *
 * Paths are arrays rather than dotted strings, so a key containing a dot
 * needs no escaping.
 */
export interface EncodedValue {
  json: unknown
  meta?: { values: Array<[ValuePathSegment[], ValueTag]> }
}

/**
 * The codec at every boundary a value crosses. Exported so Praxem's packages
 * and their tests can name it; it is not an extension point, and nothing in
 * Praxem accepts another implementation.
 */
export interface Codec {
  readonly id: string
  readonly version: number
  encode(value: unknown): string
  decode(text: string, options?: DecodeOptions): unknown
  /**
   * A deterministic string for fingerprints and cache keys: equal for equal
   * values, whatever order their keys were written in.
   */
  canonicalize(value: unknown): string
}

/**
 * Deeper than any record, and shallow enough that every walk here, and the
 * caller's own recursion over what it gets back, stays far from the stack's
 * limit.
 */
export const MAX_DEPTH = 128

/**
 * Far past any business number (a 256-bit integer has 78 digits), and short
 * enough that parsing one stays cheap: the cost grows faster than the length.
 */
export const MAX_BIGINT_DIGITS = 1_000

/**
 * Refuse a value outside the model. For a value that stays in the process,
 * such as a local call's input, so it fails as it would over the wire.
 */
export function assertValue(value: unknown): void {
  lower(value, ENCODE)
}

export function encodeValue(value: unknown): string {
  const { json, tags } = lower(value, ENCODE)
  const encoded: EncodedValue = tags.length > 0 ? { json, meta: { values: tags } } : { json }
  return JSON.stringify(encoded)
}

export function decodeValue(text: string, options: DecodeOptions = {}): unknown {
  const bytes = bytesOver(text, options.maxBytes)
  if (bytes !== undefined) throw malformed(`${bytes} bytes exceeds ${options.maxBytes}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw malformed('not JSON')
  }
  if (!isPlainRecord(parsed) || !Object.hasOwn(parsed, 'json')) {
    throw malformed('expected an object with "json"')
  }
  for (const key of Object.keys(parsed)) {
    if (key !== 'json' && key !== 'meta') throw malformed(`unexpected ${formatPath([key])}`)
  }
  // JSON has no tags of its own, so this only refuses: what JSON can say that
  // the model cannot, such as `1e999` (Infinity) or a "__proto__" key.
  const { json } = lower(parsed.json, DECODE)
  if (parsed.meta === undefined) return json
  return raise(json, tagsOf(parsed.meta))
}

/**
 * Where a tagged canonical form starts. The plain form is JSON, which always
 * starts with one of `{ [ " - t f n` or a digit, so the two never collide, not
 * even with a plain object that happens to have `json` and `meta` keys.
 */
const TAGGED_PREFIX = '~praxem1:'

/**
 * Plain JSON canonicalizes to exactly the fingerprint Praxem used before this
 * codec (its keys sorted, its arrays in order), so idempotency claims stored
 * then still match after a deploy. Only a value with a `Date`, `bigint` or
 * array `undefined` in it takes the tagged form.
 *
 * An `undefined` object member counts as absent here, as it did then and as a
 * schema reads it: `{ note: undefined }` and `{}` are the same request. A
 * missing input is `null`, for the same reason.
 */
export function canonicalize(value: unknown): string {
  const { json, tags } = lower(value === undefined ? null : value, CANONICAL)
  if (tags.length === 0) return JSON.stringify(json)
  return TAGGED_PREFIX + JSON.stringify({ json, meta: { values: tags } })
}

export const valueCodec: Codec = {
  id: 'praxem',
  version: 1,
  encode: encodeValue,
  decode: decodeValue,
  canonicalize,
}

// ---------------------------------------------------------------------------

interface Mode {
  /**
   * The fingerprint form: keys visited in sorted order, which is the order the
   * legacy fingerprint wrote them and a stable order for tags, and an
   * `undefined` object member left out as absent.
   */
  canonical: boolean
  /** How a value outside the model is reported: unsupported going out, malformed coming in. */
  refuse: (path: readonly ValuePathSegment[], what: string) => never
}

const ENCODE: Mode = { canonical: false, refuse: unsupported }
const CANONICAL: Mode = { canonical: true, refuse: unsupported }
const DECODE: Mode = {
  canonical: false,
  refuse: (path, what) => {
    const where = formatPath(path)
    throw new SerializationError(`Malformed value: ${what} at ${where || '(root)'}`, where)
  },
}

type Tagged = [ValuePathSegment[], ValueTag]

/** The value as JSON, with the paths of the leaves that stand for something else. */
function lower(root: unknown, mode: Mode): { json: unknown; tags: Tagged[] } {
  const tags: Tagged[] = []
  const { refuse } = mode
  // Only the objects above the one being visited: a value reached twice by
  // different routes is copied, one reached from inside itself is a cycle.
  const ancestors = new Set<object>()

  const visit = (value: unknown, path: ValuePathSegment[]): unknown => {
    switch (typeof value) {
      case 'string':
      case 'boolean':
        return value
      case 'number':
        if (!Number.isFinite(value)) refuse(path, `non-finite number ${value}`)
        return value
      case 'bigint': {
        const digits = value.toString()
        if (digitCount(digits) > MAX_BIGINT_DIGITS) {
          refuse(path, `bigint longer than ${MAX_BIGINT_DIGITS} digits`)
        }
        tags.push([path, 'bigint'])
        return digits
      }
      case 'undefined':
        tags.push([path, 'undefined'])
        return null
      case 'object':
        break
      default:
        return refuse(path, typeof value)
    }
    if (value === null) return null

    const proto: unknown = Object.getPrototypeOf(value)
    if (proto === Date.prototype && value instanceof Date) {
      if (Number.isNaN(value.getTime())) refuse(path, 'invalid Date')
      tags.push([path, 'Date'])
      return value.toISOString()
    }
    if (ancestors.has(value)) refuse(path, 'circular reference')
    if (path.length >= MAX_DEPTH) refuse(path, `nested deeper than ${MAX_DEPTH}`)
    ancestors.add(value)
    try {
      if (Array.isArray(value)) {
        if (proto !== Array.prototype) refuse(path, `${constructorName(value)} instance`)
        const items: unknown[] = []
        // By index rather than `map`, so a hole reads as the `undefined` it is.
        for (let index = 0; index < value.length; index++) {
          items.push(visit(value[index], [...path, index]))
        }
        return items
      }
      if (proto !== Object.prototype && proto !== null) {
        refuse(path, `${constructorName(value)} instance`)
      }
      const keys = Object.keys(value)
      if (mode.canonical) keys.sort()
      const record: Record<string, unknown> = {}
      for (const key of keys) {
        const item: unknown = Reflect.get(value, key)
        const problem = keyProblem(key, item)
        if (problem) refuse([...path, key], problem)
        if (item === undefined && mode.canonical) continue
        record[key] = visit(item, [...path, key])
      }
      return record
    } finally {
      ancestors.delete(value)
    }
  }

  return { json: visit(root, []), tags }
}

function unsupported(path: readonly ValuePathSegment[], what: string): never {
  const where = formatPath(path)
  throw new SerializationError(`Unsupported value at ${where || '(root)'}: ${what}`, where)
}

function malformed(problem: string): SerializationError {
  return new SerializationError(`Malformed value: ${problem}`)
}

const PROTO_KEY = '__proto__'

/**
 * A key refused on both sides. Every walk here reads own members only, so
 * neither could reach a prototype here, but both are what a deep merge
 * downstream would follow into one: `__proto__`, and a `constructor` holding
 * a `prototype`.
 */
function keyProblem(key: string, item: unknown): string | undefined {
  if (key === PROTO_KEY) return `a "${PROTO_KEY}" key`
  if (key === 'constructor' && isPlainRecord(item) && Object.hasOwn(item, 'prototype')) {
    return 'a "constructor" holding a "prototype"'
  }
  return undefined
}

/**
 * A path as text for a message, and the only way text from the other side
 * gets into one: a key that is not a plain name is quoted, which escapes
 * newlines and control characters, and long keys and paths are cut short, so
 * no message can forge a log line or grow with the payload.
 */
function formatPath(path: readonly ValuePathSegment[]): string {
  const text = path.reduce<string>((joined, segment) => {
    if (typeof segment === 'number') return `${joined}[${segment}]`
    if (NAME.test(segment)) return joined ? `${joined}.${segment}` : segment
    return `${joined}[${quote(segment)}]`
  }, '')
  return text.length > MAX_PATH_TEXT ? `${text.slice(0, MAX_PATH_TEXT)}…` : text
}

const NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const MAX_PATH_TEXT = 300
const MAX_KEY_TEXT = 64

function quote(text: string): string {
  return JSON.stringify(text.length > MAX_KEY_TEXT ? `${text.slice(0, MAX_KEY_TEXT)}…` : text)
}

function constructorName(value: object): string {
  const constructor: unknown = Reflect.get(value, 'constructor')
  return typeof constructor === 'function' && constructor.name ? constructor.name : 'object'
}

const TAGS: ReadonlySet<string> = new Set<ValueTag>(['Date', 'bigint', 'undefined'])

function isTag(value: unknown): value is ValueTag {
  return typeof value === 'string' && TAGS.has(value)
}

/** `meta` as sent, checked entry by entry. It came from the other side. */
function tagsOf(meta: unknown): Tagged[] {
  if (!isPlainRecord(meta) || !Array.isArray(meta.values)) {
    throw malformed('"meta" must be an object with a "values" array')
  }
  for (const key of Object.keys(meta)) {
    if (key !== 'values') throw malformed(`unexpected ${formatPath(['meta', key])}`)
  }
  const seen = new Set<string>()
  return meta.values.map((entry: unknown): Tagged => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw malformed('each "meta.values" entry must be [path, tag]')
    }
    const [path, tag]: unknown[] = entry
    if (!Array.isArray(path)) throw malformed('a path must be an array')
    if (path.length > MAX_DEPTH) throw malformed(`a path deeper than ${MAX_DEPTH}`)
    const segments = path.map((segment: unknown): ValuePathSegment => {
      if (typeof segment === 'string') {
        if (segment === PROTO_KEY) throw malformed(`path through "${PROTO_KEY}"`)
        return segment
      }
      if (typeof segment === 'number' && Number.isSafeInteger(segment) && segment >= 0) {
        return segment
      }
      throw malformed('a path segment must be a key or an array index')
    })
    if (!isTag(tag)) {
      throw malformed(`unknown tag ${typeof tag === 'string' ? quote(tag) : typeof tag}`)
    }
    const id = JSON.stringify(segments)
    if (seen.has(id)) throw malformed(`"${formatPath(segments)}" is tagged twice`)
    seen.add(id)
    return [segments, tag]
  })
}

/** Put the tagged leaves back. Every path must name a leaf already in `json`. */
function raise(json: unknown, tags: readonly Tagged[]): unknown {
  const root = tags.find(([path]) => path.length === 0)
  if (root) {
    if (tags.length > 1) throw malformed('a tagged root cannot have other tags')
    return revive(json, root[1], root[0])
  }
  for (const [path, tag] of tags) {
    let parent = json
    for (const segment of path.slice(0, -1)) parent = childOf(parent, segment, path)
    const last = path[path.length - 1]
    // Never: the root, the only empty path, returned above.
    if (last === undefined) continue
    replaceChild(parent, last, revive(childOf(parent, last, path), tag, path))
  }
  return json
}

/** Own members only, and only the kind of segment the container takes. */
function childOf(
  node: unknown,
  segment: ValuePathSegment,
  path: readonly ValuePathSegment[],
): unknown {
  if (Array.isArray(node) && typeof segment === 'number' && segment < node.length) {
    return node[segment]
  }
  if (isPlainRecord(node) && typeof segment === 'string' && Object.hasOwn(node, segment)) {
    return node[segment]
  }
  throw malformed(`"${formatPath(path)}" is not in "json"`)
}

/** Called only after `childOf` found the same member. */
function replaceChild(node: unknown, segment: ValuePathSegment, value: unknown): void {
  if (Array.isArray(node) && typeof segment === 'number') node[segment] = value
  else if (isPlainRecord(node) && typeof segment === 'string') node[segment] = value
}

const BIGINT = /^(0|-?[1-9][0-9]*)$/

/** Digits in an integer's text, not counting its sign. */
function digitCount(text: string): number {
  return text.startsWith('-') ? text.length - 1 : text.length
}

function revive(leaf: unknown, tag: ValueTag, path: readonly ValuePathSegment[]): unknown {
  const fail = (expected: string) =>
    malformed(`"${formatPath(path) || '(root)'}" is tagged ${tag} but is not ${expected}`)
  switch (tag) {
    case 'Date': {
      if (typeof leaf !== 'string') throw fail('an ISO date string')
      const date = new Date(leaf)
      // Exactly what `encode` writes, so one instant has one encoding.
      if (Number.isNaN(date.getTime()) || date.toISOString() !== leaf) {
        throw fail('an ISO date string')
      }
      return date
    }
    case 'bigint':
      // Length first: the pattern is linear, but a bigint parse is not.
      if (typeof leaf !== 'string' || digitCount(leaf) > MAX_BIGINT_DIGITS || !BIGINT.test(leaf)) {
        throw fail(`an integer string of at most ${MAX_BIGINT_DIGITS} digits`)
      }
      return BigInt(leaf)
    case 'undefined':
      if (leaf !== null) throw fail('null')
      return undefined
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
