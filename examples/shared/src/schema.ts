import { z } from 'zod'

export const NoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  // Read as the version: a newer projection replaces an older one, never the reverse.
  version: z.number(),
})
export type Note = z.infer<typeof NoteSchema>
