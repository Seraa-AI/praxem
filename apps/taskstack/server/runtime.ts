import { actionsFor, createRuntime } from '@ai-runtime/core'
import { z } from 'zod'
import { store } from './store'

interface Ctx {
  store: typeof store
}

const action = actionsFor<Ctx>()

export const runtime = createRuntime({
  createContext: (): Ctx => ({ store }),
  actions: {
    listTasks: action({
      describe: 'List every task on the stack, oldest first.',
      readonly: true,
      handler: ({ context }) => context.ctx.store.list(),
    }),

    addTask: action({
      describe: 'Add a new task to the stack. Use the shortest title that still makes sense.',
      input: z.object({ title: z.string().min(1).max(200) }),
      handler: ({ input, context }) => context.ctx.store.add(input.title),
    }),

    completeTask: action({
      describe: 'Mark a task done, or reopen it by passing done: false.',
      input: z.object({ id: z.string(), done: z.boolean().default(true) }),
      handler: ({ input, context }) => context.ctx.store.setDone(input.id, input.done),
    }),

    deleteTask: action({
      describe: 'Delete a task permanently. Confirm with the user before calling this.',
      input: z.object({ id: z.string() }),
      handler: ({ input, context }) => context.ctx.store.remove(input.id),
    }),
  },
})

export type TaskStackActions = typeof runtime.actions
