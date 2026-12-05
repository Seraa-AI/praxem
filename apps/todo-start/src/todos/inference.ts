import { z } from 'zod'
import type { Todo } from './schema'

/**
 * What the plugin needs from *some* intelligence stack. The plugin declares the
 * shape; the application supplies the implementation (Vercel AI SDK, TanStack
 * AI, Mastra, an internal service, or the fake in `src/server/inference.ts`).
 * Praxem itself never sees this type.
 */
export interface TodoInference {
  executeTodo(todo: Todo): AsyncIterable<ExecutionChunk> | Promise<AsyncIterable<ExecutionChunk>>
}

/** Provider output is untrusted until it is parsed (idea doc §21). */
export const ExecutionChunkSchema = z.discriminatedUnion('type', [
  /**
   * The model writing. This is the content of a run — what a reader wants — so
   * it arrives as deltas and is appended, exactly as a chat streams.
   */
  z.object({
    type: z.literal('text'),
    delta: z.string(),
  }),
  /** A status line while nothing has been written yet. Never stored. */
  z.object({
    type: z.literal('progress'),
    progress: z.number().min(0).max(1),
    message: z.string(),
  }),
  /** A short line for the Todo record itself, not for the thread. */
  z.object({
    type: z.literal('result'),
    summary: z.string(),
  }),
])

export type ExecutionChunk = z.infer<typeof ExecutionChunkSchema>

/** Validate each chunk as it crosses from provider-land into application-land. */
export async function* validatedChunks(
  source: AsyncIterable<unknown>,
): AsyncIterable<ExecutionChunk> {
  for await (const chunk of source) {
    yield ExecutionChunkSchema.parse(chunk)
  }
}
