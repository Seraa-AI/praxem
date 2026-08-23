import {
  createHttpHandler,
  createRouteHandlers,
  createMemoryBackplane,
  createMemoryIdempotencyStore,
  createMemoryOutbox,
  createMemoryThreadStore,
  createRuntime,
  createMemoryJobQueue,
  createThreadRuntime,
  type JobQueue,
  type Principal,
} from '@noda/core'
import { app } from './app'
import { todoTransactions } from '../todos/store'
import { createBullJobQueue, startJobWorker, usingBull } from './jobs'

/**
 * One runtime per process. Kept on globalThis so Vite's dev-time module reloads
 * do not orphan the in-memory backplane and thread log.
 */
interface RuntimeBundle {
  runtime: ReturnType<typeof createRuntime>
  threads: ReturnType<typeof createThreadRuntime>
  /** Mountable by any host — see `routes/api.$.tsx`. */
  routes: ReturnType<typeof createRouteHandlers>
}

declare global {
  // eslint-disable-next-line no-var
  var __nodaRuntime: RuntimeBundle | undefined
}

export function getNoda(): RuntimeBundle {
  const existing = globalThis.__nodaRuntime
  if (existing) return existing

  // BullMQ by default; the in-process queue when asked. The memory one keeps
  // nothing across a restart, which is fine for development and stated plainly
  // rather than discovered.
  const jobs: JobQueue = usingBull()
    ? createBullJobQueue()
    : createMemoryJobQueue((job, jobId) => runtimeRef!.runJob(job, { jobId }).then(() => undefined))

  let runtimeRef: ReturnType<typeof createRuntime> | undefined

  const runtime = createRuntime({
    app,
    // Swap these for Redis-backed implementations to go multi-process: the
    // thread store becomes a Redis Stream, the backplane a Redis subscriber,
    // and the outbox is written in the same transaction as the mutation.
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    outbox: createMemoryOutbox(),
    // Repeated request keys execute once. In memory here; Redis SET NX later.
    idempotency: createMemoryIdempotencyStore(),

    // The commit boundary. Without it an action that writes and then throws —
    // `todos.execute` marking a run failed before rethrowing, for one — leaves
    // the write behind and publishes nothing, so a reader and a watcher
    // disagree until something unrelated reconciles them.
    transactions: todoTransactions,

    // Real BullMQ against Redis. Without it `ctx.schedule` throws rather than
    // dropping the job, which is the right failure: a queue that silently
    // discards is worse than no queue.
    jobs,
  })

  // The worker runs in this process, which is what lets the in-memory backplane
  // reach browsers watching a Todo. Going multi-process needs a shared
  // backplane, not a different worker.
  runtimeRef = runtime
  if (usingBull()) startJobWorker(runtime)

  const bundle: RuntimeBundle = {
    runtime,
    // A message with no command goes to the agent. Without a key there is no
    // agent, and the app still works — every button, action and projection is
    // unaffected, which is the point of inference being a facility rather than
    // a dependency.
    threads: createThreadRuntime(runtime, {
      onMessage: async (context) => {
        if (!process.env.ANTHROPIC_API_KEY) {
          await context.thread.text(
            'No ANTHROPIC_API_KEY is set, so there is no agent to answer. Set one in .env and restart.',
            { id: context.thread.partId() },
          )
          return
        }
        const { runAgent } = await import('./agent')
        await runAgent(context)
      },
    }),
    routes: createRouteHandlers(runtime, {
      prefix: '/api',
      principal: (request) => principalFor(request),
      onError: (error) => console.error('[noda:http]', error),
    }),
  }

  globalThis.__nodaRuntime = bundle
  return bundle
}

/**
 * Minimal principal for the spike — a real app resolves this through a session
 * binding (see docs/ideas/auth-ideas.md).
 *
 * A request may opt out of being signed in with `x-noda-anonymous: 1`, which is
 * how the app-wide session rule and its `session` exemption can be exercised
 * without building a login flow:
 *
 *     curl -X POST .../actions/session.whoami   -H 'x-noda-anonymous: 1'   -> 200
 *     curl -X POST .../actions/todos.list       -H 'x-noda-anonymous: 1'   -> 401
 */
export function principalFor(request?: { headers: Headers }): Principal {
  const anonymous = request?.headers.get('x-noda-anonymous') === '1'
  return anonymous ? { orgId: 'demo-org' } : { orgId: 'demo-org', userId: 'demo-user' }
}
