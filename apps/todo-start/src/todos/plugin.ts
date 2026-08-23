import { definePlugin, errors, threadContext, type ContextProvider } from '@noda/core'
import { z } from 'zod'
import { todoParts } from './parts'
import { resourceRef, TodoSchema, TodoStatusSchema, type Todo } from './schema'
import { createTodoStore } from './store'
import { validatedChunks, type TodoInference } from './inference'

/**
 * The Todo plugin. Note what it does NOT import: no TanStack Start, no React,
 * no ws, no Node HTTP, no AI SDK. That is the portability test (idea doc §44).
 */
export interface TodosPluginOptions {
  /** The app supplies the intelligence stack; the plugin only knows the shape. */
  inference: ContextProvider<{ inference: TodoInference }>
}

export function createTodosPlugin({ inference }: TodosPluginOptions) {
  return definePlugin({
    id: 'todos',

    store: ({ principal }) => createTodoStore({ organizationId: principal.orgId }),

    // `resource` knows this plugin's stores too, which is what lets a resource
    // implement its own search without an action wrapping it.
    resources: (resource) => ({
      todo: resource({
        schema: TodoSchema,
        key: 'id',
        describe: 'A unit of work to be done.',

        list: async (input, ctx) => {
          const status = input.filter?.['status']
          const all = await ctx.store.todos.list(
            typeof status === 'string' ? { status: status as Todo['status'] } : undefined,
          )

          const query = input.query?.trim().toLowerCase()
          const matched = query
            ? all.filter((todo) => todo.title.toLowerCase().includes(query))
            : all

          // Cursor is opaque to the caller; here it is simply an offset.
          const offset = input.cursor ? Number(input.cursor) : 0
          const limit = input.limit ?? 20
          const page = matched.slice(offset, offset + limit)

          return {
            items: page,
            ...(offset + limit < matched.length ? { nextCursor: String(offset + limit) } : {}),
          }
        },

        resolve: async (ids, ctx) => {
          const found = await Promise.all(ids.map((id) => ctx.store.todos.get(id)))
          // Missing ids are omitted rather than returned as null, so a caller
          // never has to filter holes out of a batch.
          return found.filter((todo): todo is Todo => todo !== null)
        },
      }),
    }),

    parts: todoParts,

    // `action` arrives already knowing this plugin's stores. Only facilities
    // that vary per action get composed — here a thread to narrate into, and
    // whatever inference stack the application injected.
    actions: (action) => ({
      list: action({
        describe: 'List every Todo, oldest first. Optionally filter by status.',
        effect: 'read',
        input: z.object({ status: TodoStatusSchema.optional() }).optional(),
        output: z.array(TodoSchema),
        returns: 'todo',
        execute: (input, ctx) => ctx.store.todos.list(input),
      }),

      get: action({
        describe: 'Read one Todo by reference.',
        effect: 'read',
        input: z.object({ todo: resourceRef('todo') }),
        output: TodoSchema,
        returns: 'todo',
        execute: async (input, ctx) => {
          const todo = await ctx.store.todos.get(input.todo.id)
          // A plain Error would reach the client as a 500; this is a 404.
          if (!todo) throw errors.notFound(`No todo with id ${input.todo.id}`)
          return todo
        },
      }),

      create: action({
        describe: 'Create a Todo. Use the shortest title that still makes sense.',
        input: z.object({
          title: z.string().min(1).max(200),
          description: z.string().max(2000).optional(),
        }),
        output: z.object({ todo: TodoSchema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => {
          // Each Todo gets the thread its execution will be narrated in.
          const todo = await ctx.store.todos.create({
            title: input.title,
            description: input.description,
            threadId: `thread_${ctx.trace.invocationId}`,
          })
          return { todo }
        },
      }),

      /**
       * Marking a Todo as started is its own committed transition, not a
       * side-effect of the run. Under the default projection an invocation's
       * changes are held until it succeeds, so a `status: 'running'` written
       * inside `execute` would never reach another client — it belongs to an
       * invocation that has not finished. Committing it separately is what the
       * runners note prescribes: canonical `running` is a transition with its
       * own recovery semantics, not a progress event in disguise.
       */
      start: action({
        describe: 'Mark a Todo as started.',
        input: z.object({ todo: resourceRef('todo') }),
        output: z.object({ todo: TodoSchema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => ({
          // Clearing the due time here rather than in `execute` keeps it tied to
          // the transition that actually starts the work — including a run
          // started by hand while a scheduled one was still pending.
          todo: await ctx.store.todos.update(input.todo.id, {
            status: 'running',
            scheduledFor: undefined,
          }),
        }),
      }),

      /**
       * Run this Todo later.
       *
       * The whole action is one `ctx.schedule` call, which is the point: a job
       * is a deferred invocation, so scheduling needs no queue-shaped API of
       * its own. It runs as the principal who scheduled it, and when the worker
       * picks it up it meets the same validation, middleware, commit boundary
       * and projection a click would — the Todo goes running -> completed in
       * every open window with nothing extra wired up.
       */
      schedule: action({
        describe: 'Run a Todo after a delay, in the background.',
        input: z.object({
          todo: resourceRef('todo'),
          delaySeconds: z.number().int().min(1).max(3600).default(10),
        }),
        output: z.object({ runsAt: z.string(), jobId: z.string() }),
        execute: async (input, ctx) => {
          const todo = await ctx.store.todos.get(input.todo.id)
          if (!todo) throw errors.notFound(`No todo with id ${input.todo.id}`)

          const runsAt = new Date(Date.now() + input.delaySeconds * 1000).toISOString()

          const jobId = await ctx.schedule(
            'todos.execute',
            { todo: input.todo },
            {
              delayMs: input.delaySeconds * 1000,
              // Narrate into the Todo's own thread. Without this the run happens
              // and the status projects, but the thread stays empty — work with
              // no account of itself.
              threadId: todo.threadId,
              // Names the intent, so scheduling the same Todo twice in the same
              // second does not queue it twice.
              key: `todo-run-${todo.id}-${Math.floor(Date.now() / 1000)}`,
            },
          )

          // Recorded on the Todo so it projects. A pending run held only in the
          // clicking browser is invisible everywhere else and gone on reload.
          await ctx.store.todos.update(todo.id, { scheduledFor: runsAt })

          return { runsAt, jobId }
        },
      }),

      execute: action.with(threadContext(todoParts)).with(inference)({
        describe: 'Execute a Todo and narrate the work as it happens.',
        input: z.object({ todo: resourceRef('todo') }),
        output: z.object({ todo: TodoSchema, summary: z.string() }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => {
          const existing = await ctx.store.todos.get(input.todo.id)
          if (!existing) throw errors.notFound(`No todo with id ${input.todo.id}`)

          // A nested invocation is a separate commit boundary, so this reaches
          // subscribers now rather than when the whole run finishes.
          const started = (await ctx.invoke('todos.start', { todo: input.todo })) as {
            todo: Todo
          }
          let todo: Todo = started.todo

          const progressId = ctx.thread.partId()
          const answerId = ctx.thread.partId()
          let answered = false
          await ctx.thread.write(
            todoParts.progress(
              { todoId: todo.id, progress: 0.05, message: 'Starting task' },
              { id: progressId },
            ),
          )

          let summary = ''
          try {
            const source = await ctx.inference.executeTodo(todo)

            for await (const chunk of validatedChunks(source)) {
              ctx.signal.throwIfAborted()

              if (chunk.type === 'text') {
                // The model's own words, appended as they arrive. This is the
                // run: what the thread is *for*, and the thing a card would
                // have flattened into a status line.
                await ctx.thread.text(chunk.delta, { id: answerId })
                answered = true
              } else if (chunk.type === 'progress') {
                // Only meaningful before the first word arrives. One part
                // updated in place, and transient, so it leaves no trace.
                if (!answered) {
                  await ctx.thread.write(
                    todoParts.progress(
                      { todoId: todo.id, progress: chunk.progress, message: chunk.message },
                      { id: progressId },
                    ),
                  )
                }
              } else {
                // For the Todo record, not the thread — the thread already has
                // the full answer above.
                summary = chunk.summary
              }
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            await ctx.store.todos.update(todo.id, { status: 'failed' })
            await ctx.thread.write(todoParts.failure({ todoId: todo.id, message }))
            throw error
          }

          await ctx.thread.write(
            todoParts.progress(
              { todoId: todo.id, progress: 1, message: 'Done' },
              { id: progressId },
            ),
          )

          todo = await ctx.store.todos.update(todo.id, { status: 'completed', summary })
          return { todo, summary }
        },
      }),

      delete: action({
        describe: 'Delete a Todo permanently. Confirm with the user before calling this.',
        input: z.object({ todo: resourceRef('todo') }),
        output: z.object({ deleted: z.literal(true) }),
        execute: async (input, ctx) => {
          await ctx.store.todos.delete(input.todo.id)
          return { deleted: true as const }
        },
      }),
    }),
  })
}

export type TodosPlugin = ReturnType<typeof createTodosPlugin>
