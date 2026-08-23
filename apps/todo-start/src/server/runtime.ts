import {
  createHttpHandler,
  createMemoryBackplane,
  createMemoryIdempotencyStore,
  createMemoryOutbox,
  createMemoryThreadStore,
  createRuntime,
  createThreadRuntime,
  type Middleware,
  type Principal,
} from '@noda/core'
import { app } from './app'

/**
 * One runtime per process. Kept on globalThis so Vite's dev-time module reloads
 * do not orphan the in-memory backplane and thread log.
 */
interface RuntimeBundle {
  runtime: ReturnType<typeof createRuntime>
  threads: ReturnType<typeof createThreadRuntime>
  http: ReturnType<typeof createHttpHandler>
}

declare global {
  // eslint-disable-next-line no-var
  var __nodaRuntime: RuntimeBundle | undefined
}

export function getNoda(): RuntimeBundle {
  const existing = globalThis.__nodaRuntime
  if (existing) return existing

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
    middleware: [auditMutations],
  })

  const bundle: RuntimeBundle = {
    runtime,
    threads: createThreadRuntime(runtime),
    http: createHttpHandler(runtime, {
      prefix: '/api',
      principal: () => principalFor(),
      onError: (error) => console.error('[noda:http]', error),
    }),
  }

  globalThis.__nodaRuntime = bundle
  return bundle
}

/**
 * Every mutation, in order, with what it cost. Illustrative but not throwaway:
 * this is the shape an audit trail takes, and doing it as middleware means no
 * action has to remember to record itself.
 */
const auditMutations: Middleware = async (ctx, next) => {
  if (ctx.invocation.effect === 'read') return next()

  const startedAt = Date.now()
  try {
    const result = await next()
    console.info(
      `[audit] ${ctx.invocation.id} by ${ctx.principal.userId} (${Date.now() - startedAt}ms)`,
    )
    return result
  } catch (error) {
    console.warn(
      `[audit] ${ctx.invocation.id} by ${ctx.principal.userId} FAILED: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    throw error
  }
}

/** Minimal principal for the spike — a real app resolves this from a session. */
export function principalFor(): Principal {
  return { orgId: 'demo-org', userId: 'demo-user' }
}
