import { z } from 'zod'

export const TodoV2StatusSchema = z.enum(['pending', 'running', 'completed', 'failed'])

/**
 * Domain state only. A Todo does not own a Thread merely because work may be
 * performed on it; Threads belong to executions of work.
 */
export const TodoV2Schema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().optional(),
  status: TodoV2StatusSchema,
  parentId: z.string().optional(),
  summary: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export function todoV2Ref() {
  return z.object({ type: z.literal('todo'), id: z.string().min(1) })
}

export type TodoV2 = z.infer<typeof TodoV2Schema>
export type TodoV2Status = z.infer<typeof TodoV2StatusSchema>

