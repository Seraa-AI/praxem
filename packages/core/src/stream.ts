import type { PartRecord } from './part'
import type { ThreadWrite } from './thread'

/**
 * The common vocabulary of a text-producing orchestrator, and nothing more.
 *
 * Deliberately not any vendor's chunk type, though it is shaped to match what
 * most of them already emit: a stream starts, appends, and either ends or
 * fails. What is missing is the point — a `start-step` describes the shape of
 * one library's agent loop, and teaching Praxem's thread protocol about it would
 * be adopting that library's model of the world.
 *
 * An adapter is then a filter rather than a loop.
 */
export type TextChunk =
  | { type: 'text-start' }
  | { type: 'text-delta'; text: string }
  | { type: 'text-end' }
  | { type: 'error'; error: unknown }

export interface TextStreamOptions {
  /**
   * Reserve the id each run of text is appended under.
   *
   * Deltas sharing an id concatenate in cursor order, so the id is what makes
   * a hundred chunks read as one paragraph instead of a hundred. Pass
   * `ctx.thread.partId`.
   */
  partId: () => string
}

/**
 * Map a text stream into thread writes.
 *
 * ```ts
 * await ctx.thread.pipe(textStream(chunks, { partId: ctx.thread.partId }))
 * ```
 *
 * An error in the stream is thrown rather than written, because a failed turn
 * is the action failing: the thread runtime already records that on the
 * message, and writing it as text as well would report it twice in two
 * vocabularies.
 */
export async function* textStream<Parts extends PartRecord>(
  source: AsyncIterable<TextChunk>,
  options: TextStreamOptions,
): AsyncIterable<ThreadWrite<Parts>> {
  let id: string | undefined

  for await (const chunk of source) {
    switch (chunk.type) {
      case 'text-start':
        id = options.partId()
        break

      case 'text-delta':
        // A stream that never announced a start still has to land somewhere.
        id ??= options.partId()
        yield { type: 'text', delta: chunk.text, id } as ThreadWrite<Parts>
        break

      case 'text-end':
        id = undefined
        break

      case 'error':
        throw chunk.error instanceof Error ? chunk.error : new Error(String(chunk.error))
    }
  }
}
