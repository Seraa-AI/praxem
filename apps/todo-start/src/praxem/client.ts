import { createClient, httpTransport, websocketTransport } from '@praxem/client'
import { todoParts } from '../todos/parts'
import { TodoSchema } from '../todos/schema'
import type { TodoApp } from '../server/app'

/**
 * Lives in `src/praxem/` on purpose: TanStack Start reserves `src/client.ts` and
 * `src/server.ts` as its own entry points, and a file there is imported INSTEAD
 * of Start's hydration entry — the page renders server-side and then silently
 * never hydrates.
 *
 * One client, two transports (idea doc §9): HTTP for canonical reads and
 * ordinary calls, WebSocket for threads and live projections. `TodoApp` is a
 * type-only import, so no server code reaches the browser bundle.
 */
export function createTodoClient() {
  return createClient<TodoApp>({
    http: httpTransport('/api'),
    realtime: websocketTransport(websocketUrl()),
    // Schemas only — inbound payloads are validated before they reach the cache
    // or the UI. A resource projection must be a complete Todo; a summary that
    // shares an id is rejected rather than allowed to narrow the record.
    parts: todoParts,
    resources: { todo: TodoSchema },
    onError: (error) => console.error('[praxem]', error.message),
  })
}

function websocketUrl(): string {
  if (typeof window === 'undefined') return 'ws://localhost:3000/_ai'
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/_ai`
}

export type TodoClient = ReturnType<typeof createTodoClient>
