import { definePart } from '@noda/core'
import { z } from 'zod'

/**
 * Typed parts live in their own module so the browser can import the schemas
 * for validation without pulling in stores, actions or any server code.
 */
export const todoParts = {
  progress: definePart({
    category: 'work',
    describe: 'Incremental progress while a Todo executes.',
    schema: z.object({
      todoId: z.string(),
      progress: z.number().min(0).max(1),
      message: z.string(),
    }),
  }),

  result: definePart({
    category: 'content',
    describe: 'The outcome of executing a Todo.',
    schema: z.object({
      todoId: z.string(),
      summary: z.string(),
    }),
  }),

  failure: definePart({
    category: 'work',
    describe: 'Why executing a Todo failed.',
    schema: z.object({
      todoId: z.string(),
      message: z.string(),
    }),
  }),
}
