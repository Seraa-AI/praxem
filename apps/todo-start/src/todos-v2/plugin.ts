import {
  definePlugin,
  errors,
  threadContext,
  type ContextProvider,
  type ThreadWriter,
} from '@noda/core'
import { z } from 'zod'
import { validatedChunks } from '../todos/inference'
import { todoV2Parts } from './parts'
import { TodoV2Schema, TodoV2StatusSchema, todoV2Ref, type TodoV2 } from './schema'
import { createTodoV2Store } from './store'

export interface TodosV2PluginOptions {
  inference: ContextProvider<{ inference: TodoV2Inference }>
}

/** The application supplies inference; the V2 Resource has no runtime thread field. */
export interface TodoV2Inference {
  executeTodo(todo: TodoV2): AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>
}

function publicErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Todo execution failed.'
}

/**
 * Compression-oriented successor to the original Todo reference plugin.
 *
 * It intentionally is not registered in the demo app yet. The existing plugin
 * remains the compatibility fixture; this one is the executable target against
 * which the runtime correction can proceed.
 */
export function createTodosV2Plugin({ inference }: TodosV2PluginOptions) {
  return definePlugin({
    id: 'todosV2',
    store: createTodoV2Store,

    resources: (resource) => ({
      todo: resource({
        schema: TodoV2Schema,
        key: 'id',
        describe: 'A unit of work to be done.',

        list: async (input, ctx) => {
          const status = input.filter?.['status']
          const all = await ctx.store.todos.list(
            typeof status === 'string' ? { status: status as TodoV2['status'] } : undefined,
          )
          const query = input.query?.trim().toLowerCase()
          const matched = query
            ? all.filter((todo) => todo.title.toLowerCase().includes(query))
            : all
          const offset = input.cursor ? Number(input.cursor) : 0
          const limit = input.limit ?? 20
          const items = matched.slice(offset, offset + limit)

          return {
            items,
            ...(offset + limit < matched.length ? { nextCursor: String(offset + limit) } : {}),
          }
        },

        resolve: async (ids, ctx) => {
          const found = await Promise.all(ids.map((id) => ctx.store.todos.get(id)))
          return found.filter((todo): todo is TodoV2 => todo !== null)
        },
      }),
    }),

    parts: todoV2Parts,

    actions: (action) => {
      const start = action({
        describe: 'Record that Todo execution started.',
        input: z.object({ todo: todoV2Ref() }),
        output: z.object({ todo: TodoV2Schema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => ({
          todo: await ctx.store.todos.update(input.todo.id, { status: 'running' }),
        }),
      })

      const finish = action({
        describe: 'Record successful Todo execution.',
        input: z.object({ todo: todoV2Ref(), summary: z.string() }),
        output: z.object({ todo: TodoV2Schema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => ({
          todo: await ctx.store.todos.update(input.todo.id, {
            status: 'completed',
            summary: input.summary,
          }),
        }),
      })

      const fail = action({
        describe: 'Record failed Todo execution.',
        input: z.object({ todo: todoV2Ref(), message: z.string() }),
        output: z.object({ todo: TodoV2Schema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => ({
          todo: await ctx.store.todos.update(input.todo.id, {
            status: 'failed',
            summary: input.message,
          }),
        }),
      })

      return {
      list: action({
        describe: 'List Todos, optionally filtered by status or parent.',
        effect: 'read',
        input: z
          .object({
            status: TodoV2StatusSchema.optional(),
            parentId: z.union([z.string(), z.literal('root')]).optional(),
          })
          .optional(),
        output: z.array(TodoV2Schema),
        returns: 'todo',
        execute: (input, ctx) =>
          ctx.store.todos.list({
            ...(input?.status ? { status: input.status } : {}),
            ...(input?.parentId === undefined
              ? {}
              : { parentId: input.parentId === 'root' ? null : input.parentId }),
          }),
      }),

      get: action({
        describe: 'Read one Todo.',
        effect: 'read',
        input: z.object({ todo: todoV2Ref() }),
        output: TodoV2Schema,
        returns: 'todo',
        execute: async (input, ctx) => {
          const todo = await ctx.store.todos.get(input.todo.id)
          if (!todo) throw errors.notFound(`No Todo with id ${input.todo.id}`)
          return todo
        },
      }),

      create: action({
        describe: 'Create a Todo, optionally as one step of another Todo.',
        input: z.object({
          title: z.string().min(1).max(200),
          description: z.string().max(2000).optional(),
          parentId: z.string().optional(),
        }),
        output: z.object({ todo: TodoV2Schema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => {
          if (input.parentId) {
            const parent = await ctx.store.todos.get(input.parentId)
            if (!parent) throw errors.notFound(`No Todo with id ${input.parentId}`)
            if (parent.parentId) throw errors.badRequest('A step cannot have steps of its own.')
          }

          return {
            todo: await ctx.store.todos.create({
              title: input.title,
              description: input.description,
              ...(input.parentId ? { parentId: input.parentId } : {}),
            }),
          }
        },
      }),

      setDescription: action({
        describe: "Set or clear a Todo's description.",
        input: z.object({ todo: todoV2Ref(), description: z.string().max(2000) }),
        output: z.object({ todo: TodoV2Schema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => ({
          todo: await ctx.store.todos.update(input.todo.id, {
            description: input.description.trim() || undefined,
          }),
        }),
      }),

      complete: action({
        describe: 'Mark a Todo completed without executing it.',
        input: z.object({ todo: todoV2Ref() }),
        output: z.object({ todo: TodoV2Schema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => ({
          todo: await ctx.store.todos.update(input.todo.id, {
            status: 'completed',
            summary: undefined,
          }),
        }),
      }),

      reopen: action({
        describe: 'Move a Todo back to pending.',
        input: z.object({ todo: todoV2Ref() }),
        output: z.object({ todo: TodoV2Schema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => ({
          todo: await ctx.store.todos.update(input.todo.id, {
            status: 'pending',
            summary: undefined,
          }),
        }),
      }),

      move: action({
        describe: 'Move a Todo below another Todo, or back to the root.',
        input: z.object({
          todo: todoV2Ref(),
          parentId: z.union([z.string(), z.literal('root')]),
        }),
        output: z.object({ todo: TodoV2Schema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => {
          const todo = await ctx.store.todos.get(input.todo.id)
          if (!todo) throw errors.notFound(`No Todo with id ${input.todo.id}`)

          if (input.parentId === 'root') {
            return { todo: await ctx.store.todos.update(todo.id, { parentId: undefined }) }
          }
          if (input.parentId === todo.id) {
            throw errors.badRequest('A Todo cannot be a step of itself.')
          }

          const parent = await ctx.store.todos.get(input.parentId)
          if (!parent) throw errors.notFound(`No Todo with id ${input.parentId}`)
          if (parent.parentId) throw errors.badRequest('A step cannot have steps of its own.')

          const children = await ctx.store.todos.list({ parentId: todo.id })
          if (children.length > 0) {
            throw errors.badRequest('A Todo with steps cannot become a step.')
          }

          return { todo: await ctx.store.todos.update(todo.id, { parentId: parent.id }) }
        },
      }),

      start,
      finish,
      fail,

      execute: action.with(threadContext(todoV2Parts)).with(inference)({
        describe: 'Execute a Todo and narrate the work.',
        input: z.object({ todo: todoV2Ref() }),
        output: z.object({ todo: TodoV2Schema, summary: z.string() }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => {
          const { todo } = await ctx.invoke(start, input)

          try {
            const steps = await ctx.store.todos.list({ parentId: todo.id })
            let summary = ''

            if (steps.length > 0) {
              for (const [index, step] of steps.entries()) {
                await ctx.thread.write(
                  todoV2Parts.progress(
                    {
                      todoId: step.id,
                      progress: index / steps.length,
                      message: `Step ${index + 1} of ${steps.length}: ${step.title}`,
                    },
                    { id: `step:${step.id}` },
                  ),
                )

                // The child continues in the current causal Thread. It does
                // not require a permanent threadId on the Todo Resource.
                await ctx.invoke('todosV2.execute', {
                  todo: { type: 'todo', id: step.id },
                })
              }

              summary = `Ran ${steps.length} step${steps.length === 1 ? '' : 's'}.`
            } else {
              summary = await executeLeaf(todo, ctx)
            }

            const completed = await ctx.invoke(finish, {
              todo: input.todo,
              summary,
            })

            await ctx.thread.write(todoV2Parts.result({ todoId: todo.id, summary }))
            return { todo: completed.todo, summary }
          } catch (error) {
            const message = publicErrorMessage(error)

            await ctx.invoke(fail, {
              todo: input.todo,
              message,
            })
            await ctx.thread.write(todoV2Parts.failure({ todoId: todo.id, message }))
            throw error
          }
        },
      }),

      delete: action({
        describe: 'Delete a Todo permanently.',
        input: z.object({ todo: todoV2Ref() }),
        output: z.object({ deleted: z.literal(true) }),
        execute: async (input, ctx) => {
          await ctx.store.todos.delete(input.todo.id)
          return { deleted: true as const }
        },
      }),
      }
    },
  })
}

async function executeLeaf(
  todo: TodoV2,
  ctx: {
    inference: TodoV2Inference
    signal: AbortSignal
    thread: ThreadWriter<typeof todoV2Parts>
  },
): Promise<string> {
  const progressId = `todo:${todo.id}:progress`
  const answerId = `todo:${todo.id}:answer`
  let answered = false
  let summary = ''

  await ctx.thread.write(
    todoV2Parts.progress(
      { todoId: todo.id, progress: 0.05, message: 'Starting task' },
      { id: progressId },
    ),
  )

  const source = await ctx.inference.executeTodo(todo)
  for await (const chunk of validatedChunks(source)) {
    ctx.signal.throwIfAborted()

    if (chunk.type === 'text') {
      await ctx.thread.text(chunk.delta, { id: answerId })
      answered = true
    } else if (chunk.type === 'progress') {
      if (!answered) {
        await ctx.thread.write(
          todoV2Parts.progress(
            { todoId: todo.id, progress: chunk.progress, message: chunk.message },
            { id: progressId },
          ),
        )
      }
    } else {
      summary = chunk.summary
    }
  }

  return summary
}

export type TodosV2Plugin = ReturnType<typeof createTodosV2Plugin>
