import { definePart } from '@praxem/core'
import { z } from 'zod'

/**
 * What the conversation carries. Schemas only, so the browser can validate
 * parts with them without importing anything from the server.
 */
export const remediationParts = {
  /**
   * "This approval needs a decision." Only the id travels: the card reads the
   * approval itself, so it shows the record as it is now, not as it was when
   * the message was written.
   */
  review: definePart({
    category: 'content',
    describe: 'An approval waiting for a human decision.',
    schema: z.object({ approvalId: z.string() }),
  }),
}

export const incidentParts = {
  /** What the investigator is doing right now. Gone once it is done. */
  progress: definePart({
    category: 'work',
    describe: 'What the investigator is doing at the moment.',
    transient: true,
    schema: z.object({ message: z.string() }),
  }),
}
