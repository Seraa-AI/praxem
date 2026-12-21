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
 * A value shared in two places arrives as two copies. Identity is not part of
 * a value's meaning; a cycle has no copy, so it is refused.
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
 * One codec, used at every boundary a value crosses. Internal to Praxem: it is
 * exported for its packages, not as an extension point.
 */
export interface Codec {
  readonly id: string
  readonly version: number
  encode(value: unknown): string
  decode(text: string, options?: { maxBytes?: number }): unknown
  /**
   * A deterministic string for fingerprints and cache keys: equal for equal
   * values, whatever order their keys were written in.
   */
  canonicalize(value: unknown): string
}

/**
 * Refuse a value outside the model. For a value that stays in the process,
 * such as a local call's input, so it fails as it would have over the wire.
 */
export function assertValue(value: unknown): void {
  lower(value, ENCODE)
}

export function encodeValue(value: unknown): string {
  const { json, tags } = lower(value, ENCODE)
  const encoded: EncodedValue = tags.length > 0 ? { json, meta: { values: tags } } : { json }
  return JSON.stringify(encoded)
}

export function decodeValue(text: string, options: { maxBytes?: number } = {}): unknown {
  const { maxBytes } = options
  // A string's length is at most its UTF-8 size and at least a third of it, so
  // the encoder only runs on text near the limit.
  if (maxBytes !== undefined && text.length * 3 > maxBytes) {
    const bytes = new TextEncoder().encode(text).byteLength
    if (bytes > maxBytes) throw malformed(`${bytes} bytes exceeds ${maxBytes}`)
  }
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
    if (key !== 'json' && key !== 'meta') throw malformed(`unexpected "${key}"`)
  }
  if (parsed.meta === undefined) return parsed.json
  return raise(parsed.json, tagsOf(parsed.meta))
}

/**
 * Where a tagged canonical form starts. The plain form is JSON, which always
 * starts with one of `{ [ " - t f n` or a digit, so the two never collide, not
 * even with a plain object that happens to have `json` and `meta` keys.
 */
const TAGGED_PREFIX = '~praxem1:'

/**
 * Plain JSON canonicalizes to exactly the fingerprint Praxem used before this
 * codec, so idempotency claims stored then still match after a deploy. Only a
 * value with a `Date`, `bigint` or array `undefined` in it takes the tagged
 * form.
 *
 * An `undefined` object member counts as absent here, as it did then and as a
 * schema reads it: `{ note: undefined }` and `{}` are the same request. A
 * missing input is `null`, for the same reason.
 */
export function canonicalize(value: unknown): string {
  const { json, tags } = lower(value === undefined ? null : value, CANONICAL)
  if (tags.length === 0) return sortedJson(json)
  return TAGGED_PREFIX + sortedJson({ json, meta: { values: tags } })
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
  /** Visit keys in sorted order, so tags come out in a deterministic order. */
  sortKeys: boolean
  /** Leave out `undefined` object members instead of tagging them. */
  dropUndefinedMembers: boolean
}

const ENCODE: Mode = { sortKeys: false, dropUndefinedMembers: false }
const CANONICAL: Mode = { sortKeys: true, dropUndefinedMembers: true }

type Tagged = [ValuePathSegment[], ValueTag]

/** The value as JSON, with the paths of the leaves that stand for something else. */
function lower(root: unknown, mode: Mode): { json: unknown; tags: Tagged[] } {
  const tags: Tagged[] = []
  // Only the objects above the one being visited: a value reached twice by
  // different routes is copied, one reached from inside itself is a cycle.
  const ancestors = new Set<object>()

  const visit = (value: unknown, path: ValuePathSegment[]): unknown => {
    switch (typeof value) {
      case 'string':
      case 'boolean':
        return value
      case 'number':
        if (!Number.isFinite(value)) unsupported(path, `non-finite number ${value}`)
        return value
      case 'bigint':
        tags.push([path, 'bigint'])
        return value.toString()
      case 'undefined':
        tags.push([path, 'undefined'])
        return null
      case 'object':
        break
      default:
        return unsupported(path, typeof value)
    }
    if (value === null) return null

    const proto: unknown = Object.getPrototypeOf(value)
    if (proto === Date.prototype && value instanceof Date) {
      if (Number.isNaN(value.getTime())) unsupported(path, 'invalid Date')
      tags.push([path, 'Date'])
      return value.toISOString()
    }
    if (ancestors.has(value)) unsupported(path, 'circular reference')
    ancestors.add(value)
    try {
      if (Array.isArray(value)) {
        const items: unknown[] = []
        // By index rather than `map`, so a hole reads as the `undefined` it is.
        for (let index = 0; index < value.length; index++) {
          items.push(visit(value[index], [...path, index]))
        }
        return items
      }
      if (proto !== Object.prototype && proto !== null) {
        unsupported(path, `${constructorName(value)} instance`)
      }
      const keys = Object.keys(value)
      if (mode.sortKeys) keys.sort()
      const record: Record<string, unknown> = {}
      for (const key of keys) {
        if (key === PROTO_KEY) unsupported([...path, key], `a "${PROTO_KEY}" key`)
        const item: unknown = Reflect.get(value, key)
        if (item === undefined && mode.dropUndefinedMembers) continue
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

function formatPath(path: readonly ValuePathSegment[]): string {
  return path.reduce<string>(
    (text, segment) =>
      typeof segment === 'number' ? `${text}[${segment}]` : text ? `${text}.${segment}` : segment,
    '',
  )
}

function constructorName(value: object): string {
  const constructor: unknown = Reflect.get(value, 'constructor')
  return typeof constructor === 'function' && constructor.name ? constructor.name : 'object'
}

function malformed(problem: string): SerializationError {
  return new SerializationError(`Malformed value: ${problem}`)
}

const TAGS: ReadonlySet<string> = new Set<ValueTag>(['Date', 'bigint', 'undefined'])
/**
 * Refused as a key on both sides. Every walk here reads own members only, so
 * it could not reach a prototype, but a payload carrying one is never data.
 */
const PROTO_KEY = '__proto__'

function isTag(value: unknown): value is ValueTag {
  return typeof value === 'string' && TAGS.has(value)
}

/** `meta` as sent, checked entry by entry. It came from the other side. */
function tagsOf(meta: unknown): Tagged[] {
  if (!isPlainRecord(meta) || !Array.isArray(meta.values)) {
    throw malformed('"meta" must be an object with a "values" array')
  }
  for (const key of Object.keys(meta)) {
    if (key !== 'values') throw malformed(`unexpected "meta.${key}"`)
  }
  const seen = new Set<string>()
  return meta.values.map((entry: unknown): Tagged => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw malformed('each "meta.values" entry must be [path, tag]')
    }
    const [path, tag]: unknown[] = entry
    if (!Array.isArray(path)) throw malformed('a path must be an array')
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
    if (!isTag(tag)) throw malformed(`unknown tag ${JSON.stringify(tag)}`)
    const id = JSON.stringify(segments)
    if (seen.has(id)) throw malformed(`"${formatPath(segments)}" is tagged twice`)
    seen.add(id)
    return [segments, tag]
  })
}

/** Put the tagged leaves back. Every path must name a leaf already in `json`. */
function raise(json: unknown, tags: readonly Tagged[]): unknown {
  for (const [path, tag] of tags) {
    if (path.length > 0) continue
    if (tags.length > 1) throw malformed('a tagged root cannot have other tags')
    return revive(json, tag, path)
  }
  for (const [path, tag] of tags) {
    let parent = json
    for (const segment of path.slice(0, -1)) parent = childOf(parent, segment, path)
    const last = path[path.length - 1]
    if (last === undefined) continue
    replaceChild(parent, last, revive(childOf(parent, last, path), tag, path))
  }
  return json
}

/** Own members only, and only the kind of segment the container takes. */
function childOf(node: unknown, segment: ValuePathSegment, path: readonly ValuePathSegment[]) {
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
      if (typeof leaf !== 'string' || !BIGINT.test(leaf)) throw fail('an integer string')
      return BigInt(leaf)
    case 'undefined':
      if (leaf !== null) throw fail('null')
      return undefined
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * JSON with every object's keys sorted: the fingerprint Praxem has always
 * used, kept byte for byte so stored claims still match.
 */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!isPlainRecord(item)) return item
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((key) => [key, item[key]]),
    )
  })
}
