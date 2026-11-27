// Included by content/docs/getting-started.mdx. Type-checked with the docs app.
import { createClient, httpTransport, websocketTransport } from '@noda/client'
import { createNodaHooks, NodaProvider } from '@noda/react'
import type { z } from 'zod'
import { TodoSchema, type App } from './server'

export const client = createClient<App>({
  http: httpTransport('/api'),
  realtime: websocketTransport('/_ai'),
  // Projections are validated: a partial payload never overwrites a full record.
  resources: { todo: TodoSchema },
})

const { useAction, useCollection } = createNodaHooks<App>()

function Todos() {
  // The element type is given by hand for now; inferring it from the action is
  // part of the cache-policy work.
  const todos = useCollection<z.infer<typeof TodoSchema>>('todos', { action: 'todos.list' })
  const create = useAction('todos.create')

  return (
    <ul>
      {todos.data?.map((todo) => (
        <li key={todo.id}>{todo.title}</li>
      ))}
      <li>
        <button onClick={() => void create.run({ title: 'Buy milk' })}>Add</button>
      </li>
    </ul>
  )
}

export function Root() {
  return (
    <NodaProvider client={client}>
      <Todos />
    </NodaProvider>
  )
}
