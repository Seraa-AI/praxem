import type { ClientFrame, ServerFrame } from './frames'

/**
 * Structural checks for frames, so a frame is a type the compiler can trust
 * rather than a cast.
 *
 * Hand-written rather than a schema library, because this package has no
 * dependencies and every runtime and client imports it. Extra properties are
 * tolerated, so a newer peer can add a field without an older one refusing
 * the frame; a missing or mistyped field it relies on is refused.
 */

/** A client frame larger than this is refused before it is parsed. */
export const MAX_CLIENT_FRAME_BYTES = 1024 * 1024

/** Bounds on what one client frame may carry, so validation itself is bounded. */
const LIMITS = {
  /** Topics, thread ids, cursors, action names. */
  identifier: 1024,
  /** Parts in one outbound message. */
  parts: 100,
  /** One text part. */
  text: 256 * 1024,
  /** A `hello` credential: a JWT with generous claims fits several times over. */
  token: 16 * 1024,
} as const

/** Why a frame was refused. Its message is safe to send back to the peer. */
export class FrameError extends Error {
  readonly code = 'bad_request'
  constructor(message: string) {
    super(message)
    this.name = 'FrameError'
  }
}

/** Why `value` is not a client frame, or `undefined` when it is one. */
export function clientFrameProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return 'a frame must be an object'
  switch (value['t']) {
    case 'hello':
      return (
        version(value) ??
        (value['token'] === undefined
          ? undefined
          : typeof value['token'] === 'string' && value['token'].length <= LIMITS.token
            ? undefined
            : `"token" must be a string of at most ${LIMITS.token} characters`)
      )
    case 'topic.join':
      return (
        identifier(value, 'topic') ??
        (value['cursor'] === undefined ? undefined : identifier(value, 'cursor'))
      )
    case 'topic.leave':
      return identifier(value, 'topic')
    case 'thread.send':
      return (
        identifier(value, 'threadId') ??
        (value['definition'] === undefined ? undefined : identifier(value, 'definition')) ??
        messageProblem(value['message'])
      )
    case 'thread.stop':
      return identifier(value, 'threadId')
    default:
      return `unknown frame type ${describe(value['t'])}`
  }
}

export function isClientFrame(value: unknown): value is ClientFrame {
  return clientFrameProblem(value) === undefined
}

/**
 * Why `value` is not a server frame, or `undefined` when it is one.
 *
 * Checks what a client reads to route and apply a frame. Payloads a client
 * validates against its own schemas — a part's `data`, a record — are left to
 * those schemas.
 */
export function serverFrameProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return 'a frame must be an object'
  switch (value['t']) {
    case 'welcome':
      return version(value)
    case 'topic.ready':
      return string(value, 'topic') ?? optionalString(value, 'cursor')
    case 'thread.event':
      return (
        string(value, 'threadId') ??
        optionalString(value, 'cursor') ??
        (isRecord(value['event']) && typeof value['event']['type'] === 'string'
          ? undefined
          : '"event" must be an object with a string "type"')
      )
    case 'thread.status':
      return (
        string(value, 'threadId') ??
        (isRecord(value['status']) ? undefined : '"status" must be an object')
      )
    case 'resource.updated':
      return ref(value['resource'], 'resource') ?? optionalVersion(value)
    case 'resource.deleted':
      return ref(value['resource'], 'resource') ?? optionalVersion(value)
    case 'resource.invalidated':
      return ref(value['resource'], 'resource')
    case 'collection.invalidated':
      return string(value, 'collection') ?? optionalString(value, 'key')
    case 'type.changed':
      return string(value, 'type')
    case 'collection.changed':
      return (
        string(value, 'collection') ??
        optionalString(value, 'key') ??
        list(value['added'], 'added', (entry, at) =>
          isRecord(entry)
            ? (ref(entry['resource'], `${at}.resource`) ?? optionalVersion(entry, at))
            : `${at} must be an object`,
        ) ??
        list(value['removed'], 'removed', (entry, at) => ref(entry, at))
      )
    case 'error':
      return string(value, 'code') ?? string(value, 'message') ?? optionalString(value, 'topic')
    default:
      return `unknown frame type ${describe(value['t'])}`
  }
}

export function isServerFrame(value: unknown): value is ServerFrame {
  return serverFrameProblem(value) === undefined
}

// ---------------------------------------------------------------------------

function messageProblem(message: unknown): string | undefined {
  if (!isRecord(message)) return '"message" must be an object'
  if (message['clientId'] !== undefined) {
    const problem = identifier(message, 'clientId')
    if (problem) return `message: ${problem}`
  }
  const parts = message['parts']
  if (!Array.isArray(parts)) return '"message.parts" must be a list'
  if (parts.length > LIMITS.parts) return `"message.parts" holds more than ${LIMITS.parts}`
  for (const [index, part] of parts.entries()) {
    const problem = partProblem(part)
    if (problem) return `message.parts[${index}]: ${problem}`
  }
  return undefined
}

function partProblem(part: unknown): string | undefined {
  if (!isRecord(part)) return 'must be an object'
  switch (part['type']) {
    case 'text':
      return typeof part['text'] === 'string' && part['text'].length <= LIMITS.text
        ? undefined
        : `"text" must be a string of at most ${LIMITS.text} characters`
    case 'resource':
      return ref(part['resource'], 'resource')
    case 'command':
      return identifier(part, 'action')
    default:
      return `unknown part type ${describe(part['type'])}`
  }
}

function version(record: Record<string, unknown>): string | undefined {
  const value = record['v']
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? undefined
    : '"v" must be a non-negative integer'
}

function identifier(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field]
  if (typeof value !== 'string' || value.length === 0)
    return `"${field}" must be a non-empty string`
  if (value.length > LIMITS.identifier) {
    return `"${field}" is longer than ${LIMITS.identifier} characters`
  }
  return undefined
}

function ref(value: unknown, at: string): string | undefined {
  if (!isRecord(value)) return `"${at}" must be an object`
  if (typeof value['type'] !== 'string' || typeof value['id'] !== 'string') {
    return `"${at}" must have string "type" and "id"`
  }
  return undefined
}

function string(record: Record<string, unknown>, field: string): string | undefined {
  return typeof record[field] === 'string' ? undefined : `"${field}" must be a string`
}

function optionalString(record: Record<string, unknown>, field: string): string | undefined {
  return record[field] === undefined ? undefined : string(record, field)
}

function optionalVersion(record: Record<string, unknown>, at = ''): string | undefined {
  const version = record['version']
  if (version === undefined || typeof version === 'string' || typeof version === 'number') {
    return undefined
  }
  return `"${at ? `${at}.` : ''}version" must be a string or a number`
}

function list(
  value: unknown,
  at: string,
  each: (item: unknown, at: string) => string | undefined,
): string | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return `"${at}" must be a list`
  for (const [index, item] of value.entries()) {
    const problem = each(item, `${at}[${index}]`)
    if (problem) return problem
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A value named in an error, without echoing anything long back to the sender. */
function describe(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value.slice(0, 64)) : typeof value
}
