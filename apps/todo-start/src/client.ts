import { createClient, httpTransport, websocketTransport } from '@noda/client'
import { todoParts } from './todos/parts'
import type { TodoApp } from './server/app'

/**
 * One client, two transports (idea doc §9): HTTP for canonical reads and
 * ordinary calls, WebSocket for threads and live projections. `TodoApp` is a
 * type-only import, so no server code reaches the browser bundle.
 */
export function createTodoClient() {
  return createClient<TodoApp>({
    http: httpTransport('/api'),
    realtime: websocketTransport(websocketUrl()),
    // Schemas only — inbound part payloads are validated before rendering.
    parts: todoParts,
    onError: (error) => console.error('[noda]', error.message),
  })
}

function websocketUrl(): string {
  if (typeof window === 'undefined') return 'ws://localhost:3000/_ai'
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/_ai`
}

export type TodoClient = ReturnType<typeof createTodoClient>
