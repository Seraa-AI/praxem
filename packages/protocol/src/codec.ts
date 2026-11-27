import type { ClientFrame, ServerFrame } from './frames'
import { PROTOCOL_VERSION } from './frames'
import {
  FrameError,
  MAX_CLIENT_FRAME_BYTES,
  clientFrameProblem,
  isClientFrame,
  isServerFrame,
  serverFrameProblem,
} from './validate'

/**
 * JSON on the wire for v1. Keep encode/decode here so a binary codec can land
 * later without touching runtime or client code.
 */
export function encodeFrame(frame: ClientFrame | ServerFrame): string {
  return JSON.stringify(frame)
}

export interface DecodeOptions {
  /** Refuse a frame larger than this many bytes, before parsing it. */
  maxBytes?: number
}

/**
 * Parse and check a frame a client sent. Throws `FrameError` for anything that
 * is not one: too large, not JSON, or not shaped like a frame this server
 * reads. Its message is safe to send back.
 */
export function decodeClientFrame(raw: string, options: DecodeOptions = {}): ClientFrame {
  const value = parse(raw, options.maxBytes ?? MAX_CLIENT_FRAME_BYTES)
  if (isClientFrame(value)) return value
  throw new FrameError(`Malformed frame: ${clientFrameProblem(value) ?? 'unrecognised'}`)
}

/**
 * Parse and check a frame the server sent. No size limit by default: the
 * server is the trusted end, and a large record is a legitimate payload.
 */
export function decodeServerFrame(raw: string, options: DecodeOptions = {}): ServerFrame {
  const value = parse(raw, options.maxBytes)
  if (isServerFrame(value)) return value
  throw new FrameError(`Malformed frame: ${serverFrameProblem(value) ?? 'unrecognised'}`)
}

function parse(raw: string, maxBytes: number | undefined): unknown {
  // A string's length is at most its UTF-8 size and at least a third of it, so
  // the encoder only runs on frames near the limit.
  if (maxBytes !== undefined && raw.length * 3 > maxBytes) {
    const bytes = new TextEncoder().encode(raw).byteLength
    if (bytes > maxBytes) throw new FrameError(`Frame of ${bytes} bytes exceeds ${maxBytes}`)
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new FrameError('Malformed frame: not JSON')
  }
}

/** Handshake path — the version the client must speak. */
export const HANDSHAKE = { version: PROTOCOL_VERSION, path: '/_ai' } as const
