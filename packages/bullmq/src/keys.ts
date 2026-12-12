/**
 * BullMQ refuses a custom job id that reads as an integer, and one containing
 * `:` unless it splits into exactly three parts (`Job.validateOptions`). A
 * Praxem key is any string, and the runtime's own are built with colons: a
 * request key holding one makes `<request>:schedule:<n>` four parts. So every
 * key is encoded on the way into BullMQ and decoded on the way out, and the
 * action runs under the key the runtime chose.
 *
 * Injective, so two keys never share a job, and readable: a key with no `:`
 * or `%` that is not an integer is its own id.
 */
export function jobIdOf(key: string): string {
  const escaped = key.replace(/[%:]/g, (character) => (character === '%' ? '%25' : '%3A'))
  // Escaping leaves `%` only before `25` or `3A`, so `%I` marks nothing else.
  return `${Number.parseInt(escaped, 10)}` === escaped ? `%I${escaped}` : escaped
}

/** The key a job id was encoded from. An id BullMQ assigned itself is its own key. */
export function keyOf(jobId: string): string {
  if (jobId.startsWith('%I')) return jobId.slice(2)
  return jobId.replace(/%(25|3A)/g, (_, code: string) => (code === '25' ? '%' : ':'))
}
