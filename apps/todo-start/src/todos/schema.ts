import { z } from 'zod'

export const TodoStatusSchema = z.enum(['pending', 'running', 'completed', 'failed'])

export const TodoSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().optional(),
  status: TodoStatusSchema,
  /** Every Todo owns the thread its execution is narrated in (idea doc §1). */
  threadId: z.string(),
  summary: z.string().optional(),
  /**
   * When a scheduled run is due, if one is.
   *
   * On the resource rather than in the clicking client's state, so it projects:
   * every open window sees the Todo is due, and reloading does not lose it.
   * Anything a user can observe about a Todo belongs to the Todo.
   */
  scheduledFor: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

/**
 * Reference to a resource, in the app's own validator. Kept here rather than in
 * core: a Standard Schema from another vendor cannot be nested inside a zod
 * object, so the ref helper has to speak the same dialect as the schemas using it.
 */
export function resourceRef<Type extends string>(type: Type) {
  return z.object({ type: z.literal(type), id: z.string().min(1) })
}

export type Todo = z.infer<typeof TodoSchema>
export type TodoStatus = z.infer<typeof TodoStatusSchema>
