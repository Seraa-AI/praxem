import type { ClientFrame, ServerFrame } from './frames'
import { PROTOCOL_VERSION } from './frames'

/**
 * JSON on the wire for v1. Keep encode/decode here so a binary codec can land
 * later without touching runtime or client code.
 */
export function encodeFrame(frame: ClientFrame | ServerFrame): string {
  return JSON.stringify(frame)
}

export function decodeClientFrame(raw: string): ClientFrame {
  return decode(raw) as ClientFrame
}

export function decodeServerFrame(raw: string): ServerFrame {
  return decode(raw) as ServerFrame
}

function decode(raw: string): unknown {
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || typeof (value as { t?: unknown }).t !== 'string') {
    throw new Error('Malformed frame: missing discriminant "t"')
  }
  return value
}

/** Handshake path — the version the client must speak. */
export const HANDSHAKE = { version: PROTOCOL_VERSION, path: '/_ai' } as const
