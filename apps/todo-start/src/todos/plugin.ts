import {
  definePlugin,
  errors,
  threadContext,
  type ContextProvider,
  type Service,
} from '@praxem/core'
import type { PrismaClient } from '../generated/prisma/client'
import { z } from 'zod'
import { todoParts } from './parts'
import { resourceRef, TodoSchema, TodoStatusSchema, type Todo } from './schema'
import { createTodoStore } from './store'
import { validatedChunks, type TodoInference } from './inference'
import type { TodoAgent } from './agent'

/**
 * The Todo plugin. Note what it does NOT import: no TanStack Start, no React,
 * no ws, no Node HTTP, no AI SDK. That is the portability test (idea doc §44).
 */
export interface TodosPluginOptions {
  /** The app supplies the intelligence stack; the plugin only knows the shape. */
  inference: ContextProvider<{ inference: TodoInference }>
  /**
   * And the agent that answers a message in words. Injected for the same
   * reason inference is: which orchestrator replies is the application's
   * choice, but WHO answers a todo conversation is this plugin's, and that
   * belongs in the declaration below rather than in whatever process happens
   * to be serving HTTP.
   */
  agent: ContextProvider<{ agent: TodoAgent }>
}

export function createTodosPlugin({ inference, agent }: TodosPluginOptions) {
  return definePlugin({
    id: 'todos',

    // What this plugin needs, declared where it is used. The annotation is the
    // declaration: `defineApp` reads it and refuses an app that does not open a
    // matching `db`, so nothing here reaches for a module-level client.
    //
    // No transaction runner travels with it. `todos.execute` waits about twenty
    // seconds on a model, and a runner spanning the invocation would hold a
    // Postgres connection for all of it. This plugin compensates instead —
    // `todos.start` and `todos.fail` are separate invocations for exactly that
    // reason, and `todos.execute` sets `transaction: false` so they stay
    // separate under an app that does supply a runner.
    store: (services: { db: Service<PrismaClient> }) => createTodoStore(services.db),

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

        // The lists a client may watch live, matching the names the store
        // invalidates. A socket join of any other name is refused, so a list
        // added to the store must be added here too.
        collections: {
          owns: (name) =>
            name === 'todos.list' || name === 'todos.roots' || name.startsWith('todos.children:'),
          // A parent's steps are watchable by whoever can read the parent. The
          // store is scoped to the caller's organization, so another tenant's
          // parent is simply not found.
          canWatch: async ({ name }, ctx) => {
            if (!name.startsWith('todos.children:')) return true
            return (await ctx.store.todos.get(name.slice('todos.children:'.length))) !== null
          },
        },
      }),
    }),

    parts: todoParts,

    // `action` arrives already knowing this plugin's stores. Only facilities
    // that vary per action get composed — here a thread to narrate into, and
    // whatever inference stack the application injected.
    actions: (action) => {
      const fail = action({
        describe: 'Record that a run failed. Its own transition, so it survives the run.',
        input: z.object({ todo: resourceRef('todo'), message: z.string() }),
        output: z.object({ todo: TodoSchema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => ({
          todo: await ctx.store.todos.update(input.todo.id, {
            status: 'failed',
            summary: input.message,
          }),
        }),
      })

      const start = action({
        describe: 'Mark a Todo as started.',
        input: z.object({ todo: resourceRef('todo') }),
        output: z.object({ todo: TodoSchema }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => ({
          todo: await ctx.store.todos.update(input.todo.id, {
            status: 'running',
            scheduledFor: undefined,
          }),
        }),
      })

      const execute = action.with(threadContext(todoParts)).with(inference)({
        describe: 'Execute a Todo and narrate the work as it happens.',
        // It waits on a model. Without this, `start` and `fail` would join one
        // transaction held for the whole run, and roll back with its failure.
        transaction: false,
        input: z.object({ todo: resourceRef('todo') }),
        output: z.object({ todo: TodoSchema, summary: z.string() }),
        returns: { todo: 'todo' },
        execute: async (input, ctx) => {
          // Stable across BullMQ redelivery or worker takeover. An outbound
          // mutation made here would pass this value to the provider's own
          // idempotency API; `attemptId` is intentionally only diagnostic.
          ctx.log.debug('todo.execution-identity', 'Todo execution identity is available.', {
            idempotencyKey: ctx.execution.idempotencyKey,
            attemptId: ctx.execution.attemptId,
          })

          const existing = await ctx.store.todos.get(input.todo.id)
          if (!existing) throw errors.notFound(`No todo with id ${input.todo.id}`)

          // A nested invocation is a separate commit boundary, so this reaches
          // subscribers now rather than when the whole run finishes.
          const started = await ctx.invoke(start, { todo: input.todo })
          let todo: Todo = started.todo

          /**
           * A Todo with steps is a plan, and running it runs them.
           *
           * Each step is a full nested invocation — its own commit boundary,
           * its own middleware pass, its own projection — so a watcher sees
           * step three go running while steps one and two already read
           * completed. The parent narrates the sequence into its own thread
           * while each child narrates the detail into its own, which is what
           * makes a long plan readable at two levels instead of one.
           */
          const steps = await ctx.store.todos.list({ parentId: todo.id })
          if (steps.length > 0) {
            for (const [index, step] of steps.entries()) {
              await ctx.thread.write(
                todoParts.progress(
                  {
                    todoId: todo.id,
                    progress: index / steps.length,
                    message: `Step ${index + 1} of ${steps.length}: ${step.title}`,
                  },
                  { id: ctx.thread.partId() },
                ),
              )

              // Into the step's *own* thread. Inheriting this one would put
              // every step's detail in the parent's transcript and leave each
              // step's thread empty — so opening a step that plainly ran would
              // show nothing.
              await ctx.invoke(
                'todos.execute',
                { todo: { type: 'todo', id: step.id } },
                { threadId: step.threadId },
              )
            }

            const summary = `Ran ${steps.length} step${steps.length === 1 ? '' : 's'}.`
            await ctx.thread.text(summary)
            const finished = await ctx.store.todos.update(todo.id, {
              status: 'completed',
              summary,
            })
            return { todo: finished, summary }
          }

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
            // The thread part still goes out — a thread is a record of what
            // happened, and this did happen. The status write does not: it
            // would roll back with the invocation, leaving the read and every
            // subscriber agreeing that the Todo is still running.
            await ctx.thread.write(todoParts.failure({ todoId: todo.id, message }))
            // Recording the failure durably is its own committed transition,
            // for the same reason starting is: it must survive the failure of
            // the run it describes.
            await ctx.invoke(fail, { todo: input.todo, message })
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
      })

      return {
        list: action({
          describe:
            'List Todos, oldest first. Filter by status, or by parent — pass ' +
            'parentId to read one Todo\'s steps, or "root" for top-level Todos only.',
          effect: 'read',
          input: z
            .object({
              status: TodoStatusSchema.optional(),
              parentId: z.union([z.string(), z.literal('root')]).optional(),
            })
            .optional(),
          output: z.array(TodoSchema),
          returns: 'todo',
          execute: (input, ctx) =>
            ctx.store.todos.list({
              ...(input?.status ? { status: input.status } : {}),
              // "root" rather than null on the wire: a JSON body cannot
              // distinguish an absent field from a null one once it round-trips
              // through an optional schema, and the difference matters here.
              ...(input?.parentId === undefined
                ? {}
                : { parentId: input.parentId === 'root' ? null : input.parentId }),
            }),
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
          describe:
            'Create a Todo. Use the shortest title that still makes sense. Pass ' +
            'parentId to add it as a step of another Todo.',
          input: z.object({
            title: z.string().min(1).max(200),
            description: z.string().max(2000).optional(),
            parentId: z.string().optional(),
          }),
          output: z.object({ todo: TodoSchema }),
          returns: { todo: 'todo' },
          execute: async (input, ctx) => {
            // Each Todo gets the thread its execution will be narrated in.
            if (input.parentId) {
              const parent = await ctx.store.todos.get(input.parentId)
              if (!parent) throw errors.notFound(`No todo with id ${input.parentId}`)
              // One level. Deeper nesting is a product decision this demo has no
              // reason to make, and refusing it here beats discovering a cycle
              // later in a runner that follows children forever.
              if (parent.parentId) {
                throw errors.badRequest('A step cannot have steps of its own.')
              }
            }

            const todo = await ctx.store.todos.create({
              title: input.title,
              description: input.description,
              ...(input.parentId ? { parentId: input.parentId } : {}),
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
        fail,
        start,

        setDescription: action({
          describe: "Set or clear a Todo's description.",
          input: z.object({
            todo: resourceRef('todo'),
            description: z.string().max(2000),
          }),
          output: z.object({ todo: TodoSchema }),
          returns: { todo: 'todo' },
          execute: async (input, ctx) => ({
            todo: await ctx.store.todos.update(input.todo.id, {
              description: input.description.trim() || undefined,
            }),
          }),
        }),

        complete: action({
          describe: 'Mark a Todo done, without running it.',
          input: z.object({ todo: resourceRef('todo') }),
          output: z.object({ todo: TodoSchema }),
          returns: { todo: 'todo' },
          execute: async (input, ctx) => ({
            todo: await ctx.store.todos.update(input.todo.id, {
              status: 'completed',
              // A run's summary describes work that happened. Ticking a box is
              // not that, and leaving a stale summary would say otherwise.
              summary: undefined,
            }),
          }),
        }),

        reopen: action({
          describe: 'Move a Todo back to pending.',
          input: z.object({ todo: resourceRef('todo') }),
          output: z.object({ todo: TodoSchema }),
          returns: { todo: 'todo' },
          execute: async (input, ctx) => ({
            todo: await ctx.store.todos.update(input.todo.id, {
              status: 'pending',
              summary: undefined,
            }),
          }),
        }),

        /**
         * Make a Todo a step of another, or move it back to the top level.
         *
         * Reparenting is the case that proves collection membership is derived
         * rather than fixed: the Todo leaves one list and joins another, and both
         * have to be invalidated or it lingers where it no longer belongs.
         */
        move: action({
          describe:
            'Make a Todo a step of another Todo, or pass parentId "root" to move ' +
            'it back to the top level.',
          input: z.object({
            todo: resourceRef('todo'),
            parentId: z.union([z.string(), z.literal('root')]),
          }),
          output: z.object({ todo: TodoSchema }),
          returns: { todo: 'todo' },
          execute: async (input, ctx) => {
            const todo = await ctx.store.todos.get(input.todo.id)
            if (!todo) throw errors.notFound(`No todo with id ${input.todo.id}`)

            if (input.parentId === 'root') {
              return { todo: await ctx.store.todos.update(todo.id, { parentId: undefined }) }
            }

            if (input.parentId === todo.id) {
              throw errors.badRequest('A Todo cannot be a step of itself.')
            }

            const parent = await ctx.store.todos.get(input.parentId)
            if (!parent) throw errors.notFound(`No todo with id ${input.parentId}`)
            if (parent.parentId) throw errors.badRequest('A step cannot have steps of its own.')

            // One level, so a Todo with steps cannot become one. Checked here
            // rather than left to a runner that would otherwise follow children
            // in a circle.
            const ownSteps = await ctx.store.todos.list({ parentId: todo.id })
            if (ownSteps.length > 0) {
              throw errors.badRequest('This Todo has steps of its own, so it cannot become one.')
            }

            return { todo: await ctx.store.todos.update(todo.id, { parentId: parent.id }) }
          },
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
              execute,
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

        execute,

        delete: action({
          describe: 'Delete a Todo permanently. Confirm with the user before calling this.',
          input: z.object({ todo: resourceRef('todo') }),
          output: z.object({ deleted: z.literal(true) }),
          execute: async (input, ctx) => {
            await ctx.store.todos.delete(input.todo.id)
            return { deleted: true as const }
          },
        }),

        /**
         * What answers a message that carried no command.
         *
         * An ordinary action, which is the whole point: the agent's reply is
         * validated, wrapped in the app's middleware, committed at the same
         * boundary and projected the same way as anything else. The tools it
         * calls go back through `invoke`, so the todo list updates in every open
         * browser while it works and nothing here knows that happens.
         */
        reply: action.with(threadContext(todoParts)).with(agent)({
          describe: 'Answer a message about todos, doing the work rather than describing it.',
          input: z.object({ text: z.string() }),
          // The answer itself is the parts written into the thread, so there is
          // nothing useful to return — but "nothing useful" still has to be said
          // out loud, or the runtime rightly reports a result crossing the wire
          // with no schema behind it.
          output: z.object({ answered: z.literal(true) }),
          execute: async (input, ctx) => {
            await ctx.thread.pipe(
              ctx.agent.reply(input.text, {
                tools: await ctx.tools(),
                history: await ctx.transcript({ limit: 10 }),
                signal: ctx.signal,
                partId: ctx.thread.partId,
              }),
            )

            return { answered: true as const }
          },
        }),
      }
    },
    threads: (thread, plugin) => ({
      /**
       * Talking about todos, as a declared kind of work.
       *
       * Deliberately a general conversation rather than one thread per Todo:
       * asking "what is left?" is not work on any particular todo, and a
       * resource does not own a thread merely because work can happen on it.
       */
      conversation: thread({
        describe: 'Open-ended conversation about todos.',
        parts: [plugin.parts.progress, plugin.parts.result],
        messages: { action: plugin.actions.reply },
        access: {
          // Same org AND a session, for all three — matching the app-wide
          // `requireSession` rule that already covers every action. A weaker
          // rule here would have been a real hole rather than a cosmetic
          // inconsistency: an anonymous caller cannot invoke `todos.list`, so
          // letting one read the transcript of somebody running it would hand
          // over the results by another door.
          //
          // The spike's principal is still not verified by anything, so these
          // are only as good as whatever produced it — which is exactly why the
          // type demands them: the day a real session exists, this is the file
          // that has to change, and it is findable.
          read: ({ thread, principal }) => allowed(thread, principal),
          participate: ({ thread, principal }) => allowed(thread, principal),
          stop: ({ thread, principal }) => allowed(thread, principal),
        },
      }),
    }),
  })
}

/** Same organization, and signed in. */
function allowed(
  thread: { orgId: string },
  principal: { orgId: string; userId?: string },
): boolean {
  return thread.orgId === principal.orgId && principal.userId !== undefined
}

export type TodosPlugin = ReturnType<typeof createTodosPlugin>
