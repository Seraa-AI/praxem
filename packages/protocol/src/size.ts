/** How much text from the other side a decoder will read. */
export interface DecodeOptions {
  /** Refuse text larger than this many bytes, before parsing it. */
  maxBytes?: number
}

/**
 * The text's size in bytes when it is over `maxBytes`, and `undefined` when it
 * fits or there is no limit. A string's length is at most its UTF-8 size and
 * at least a third of it, so the encoder only runs on text near the limit.
 */
export function bytesOver(text: string, maxBytes: number | undefined): number | undefined {
  if (maxBytes === undefined || text.length * 3 <= maxBytes) return undefined
  const bytes = new TextEncoder().encode(text).byteLength
  return bytes > maxBytes ? bytes : undefined
}
