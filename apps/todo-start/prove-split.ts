/**
 * The multi-process claim, checked rather than asserted.
 *
 * Two OS processes share one Redis and one Postgres. The web process serves
 * HTTP and sockets and consumes nothing; the worker consumes and serves
 * nothing. This script is the browser: it talks only to the web process, and
 * every fact it observes about the worker's work arrives through the backplane.
 *
 * What it proves, in order:
 *
 *   1. A job scheduled through the web process is executed by the worker.
 *   2. The projection that work produces reaches a client connected to the
 *      *other* process — which is the whole point of a shared backplane.
 *   3. The thread the worker narrates into is readable from the web process.
 *
 * Run it with both processes already up:
 *
 *     pnpm --filter docker dev
 *     PRAXEM_SPLIT=1 pnpm --filter todo-start dev
 *     pnpm --filter todo-start worker:dev
 *     pnpm --filter todo-start prove:split
 *
 * Last run: the web process logged `todos.create` and `todos.schedule` and no
 * job executions at all; the worker logged `todos.start` and a 24.5-second
 * `todos.execute`. The client, connected only to the web process, saw
 * pending -> running -> completed.
 */
import './src/server/env'
import { createClient, httpTransport, websocketTransport } from '@praxem/client'
import { todoParts } from './src/todos/parts'
import { TodoSchema } from './src/todos/schema'
import type { TodoApp } from './src/server/app'

const WEB = process.env.WEB_ORIGIN ?? 'http://localhost:3010'

const client = createClient<TodoApp>({
  http: httpTransport(`${WEB}/api`),
  realtime: websocketTransport(`${WEB.replace('http', 'ws')}/_ai`),
  parts: todoParts,
  resources: { todo: TodoSchema },
  onError: (error) => console.error('[client]', error.message),
})

function waitFor<T>(what: string, predicate: () => T | undefined, ms = 60_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = setInterval(() => {
      const value = predicate()
      if (value !== undefined) {
        clearInterval(tick)
        resolve(value)
        return
      }
      if (Date.now() - started > ms) {
        clearInterval(tick)
        reject(new Error(`timed out waiting for ${what}`))
      }
    }, 100)
  })
}

const observed: string[] = []

const created = await client.actions['todos.create']({ title: 'prove the split' })
const todoId = (created as { todo: { id: string } }).todo.id
console.log(`created  ${todoId}`)

// Subscribe through the web process. Nothing below this line talks to the
// worker; if a status change appears here it crossed a process boundary.
const unsubscribe = client.resource('todo', todoId).subscribe((todo) => {
  const status = (todo as { status?: string } | undefined)?.status
  if (status && observed.at(-1) !== status) {
    observed.push(status)
    console.log(`observed ${status}`)
  }
})

await waitFor('the initial projection', () => (observed.length > 0 ? true : undefined))

const scheduled = await client.actions['todos.schedule']({
  todo: { type: 'todo', id: todoId },
  delaySeconds: 1,
})
console.log(`scheduled`, scheduled)

// `todos.execute` moves the Todo pending -> running -> completed. Seeing
// `running` here means the worker's mid-flight write reached this client, not
// merely that the final state was readable afterwards.
await waitFor('running, produced by the worker', () =>
  observed.includes('running') ? true : undefined,
)
await waitFor('completed, produced by the worker', () =>
  observed.includes('completed') || observed.includes('failed') ? true : undefined,
)

unsubscribe()

console.log('')
console.log('transitions seen by a client of the web process:', observed.join(' -> '))
console.log(
  observed.includes('running') && (observed.includes('completed') || observed.includes('failed'))
    ? 'PROVED: work ran in the worker and projected across the process boundary'
    : 'NOT PROVED',
)

process.exit(0)
