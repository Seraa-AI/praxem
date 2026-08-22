import {
  createHttpHandler,
  createMemoryBackplane,
  createMemoryThreadStore,
  createRuntime,
  createThreadRuntime,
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
    // Swap both for Redis-backed implementations to go multi-process: the
    // thread store becomes a Redis Stream, the backplane a Redis subscriber.
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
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

/** Minimal principal for the spike — a real app resolves this from a session. */
export function principalFor(): Principal {
  return { orgId: 'demo-org', userId: 'demo-user' }
}
