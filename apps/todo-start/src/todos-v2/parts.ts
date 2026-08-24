import { definePart } from '@noda/core'
import { z } from 'zod'

/** Typed representations of Todo execution, not a second Todo domain model. */
export const todoV2Parts = {
  progress: definePart({
    category: 'work',
    describe: 'Current progress while a Todo executes.',
    // Today's runtime has durable/transient only. The desired V2 semantic is
    // retention: "latest": recover current progress without retaining every update.
    transient: true,
    schema: z.object({
      todoId: z.string(),
      progress: z.number().min(0).max(1),
      message: z.string(),
    }),
  }),

  result: definePart({
    category: 'content',
    describe: 'The result of executing a Todo.',
    schema: z.object({
      todoId: z.string(),
      summary: z.string(),
    }),
  }),

  failure: definePart({
    category: 'work',
    describe: 'Why Todo execution failed.',
    schema: z.object({
      todoId: z.string(),
      message: z.string(),
    }),
  }),
}

