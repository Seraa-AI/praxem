import { z } from 'zod'
import type { Todo } from './schema'

/**
 * What the plugin needs from *some* intelligence stack. The plugin declares the
 * shape; the application supplies the implementation (Vercel AI SDK, TanStack
 * AI, Mastra, an internal service, or the fake in `src/server/inference.ts`).
 * Noda itself never sees this type.
 */
export interface TodoInference {
  executeTodo(todo: Todo): AsyncIterable<ExecutionChunk> | Promise<AsyncIterable<ExecutionChunk>>
}

/** Provider output is untrusted until it is parsed (idea doc §21). */
export const ExecutionChunkSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('progress'),
    progress: z.number().min(0).max(1),
    message: z.string(),
  }),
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
