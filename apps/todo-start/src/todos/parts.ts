import { definePart } from '@praxem/core'
import { z } from 'zod'

/**
 * Typed parts live in their own module so the browser can import the schemas
 * for validation without pulling in stores, actions or any server code.
 */
export const todoParts = {
  progress: definePart({
    category: 'work',
    describe: 'Incremental progress while a Todo executes.',
    /**
     * Streamed, never stored.
     *
     * Progress is a spinner: it means something while the work is happening and
     * nothing afterwards. Keeping it durable fills the log with twenty stale
     * snapshots of a bar that has since reached the end, and a thread read back
     * later should show what happened, not how it felt at the time.
     */
    transient: true,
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
