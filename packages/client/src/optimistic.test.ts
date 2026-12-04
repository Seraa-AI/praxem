import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction, defineApp, definePlugin, defineResource } from '@praxem/core'
import { createClient } from './client'
import type { OptimisticView } from './client'
import { ActionCallError } from './transport'
import type { ActionResponse, HttpTransport } from './transport'

const TodoSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  version: z.number(),
})
type Todo = z.infer<typeof TodoSchema>

const app = defineApp({
  plugins: [
    definePlugin({
      id: 'todos',
      resources: { todo: defineResource({ schema: TodoSchema }) },
      actions: {
        list: defineAction({ effect: 'read', output: z.array(TodoSchema), execute: () => [] }),
        complete: defineAction({ input: z.object({ id: z.string() }), execute: () => null }),
        delete: defineAction({ input: z.object({ id: z.string() }), execute: () => null }),
      },
    }),
  ],
})
type TodoApp = typeof app

function isTodo(value: unknown): value is Todo {
  return TodoSchema.safeParse(value).success
}

const todo = (status: string, version: number): Todo => ({
  id: '1',
  title: 'Buy milk',
  status,
  version,
})
const envelope = (entity: Todo) => ({
  type: 'todo',
  id: entity.id,
  version: entity.version,
  data: entity,
})
const ref = { type: 'todo', id: '1' }

/** Responses the test releases or rejects, one call at a time. */
function scriptedHttp() {
  let settle: { resolve: (r: ActionResponse) => void; reject: (e: unknown) => void } | undefined
  let calls = 0
  const http: HttpTransport = {
    call: () => {
      calls++
      return new Promise((resolve, reject) => {
        settle = { resolve, reject }
      })
    },
    discover: async () => ({ items: [] }),
  }
  return {
    http,
    calls: () => calls,
    resolve: (response: ActionResponse) => settle?.resolve(response),
    reject: (error: unknown) => settle?.reject(error),
  }
}

function seeded() {
  const http = scriptedHttp()
  const client = createClient<TodoApp>({ http: http.http })
  client.cache.writeEntity(ref, todo('pending', 1), 1)
  return { http, client }
}

const complete = (view: OptimisticView<TodoApp>) =>
  view.update('todo', '1', (current) => ({ ...current, status: 'completed' }))

describe('optimistic updates', () => {
  it('shows the prediction at once, and the server value after, never the old one in between', async () => {
    const { http, client } = seeded()
    const seen: Array<string | undefined> = []
    client.cache.onEntity(ref, () => seen.push(client.cache.getEntity<Todo>(ref)?.status))

    const call = client.actions.todos.complete({ id: '1' }, { optimistic: complete })
    expect(client.cache.getEntity<Todo>(ref)?.status).toBe('completed')
    expect(client.cache.isOptimistic(ref)).toBe(true)

    http.resolve({
      data: null,
      changes: [{ kind: 'updated', resource: ref, data: todo('completed', 2), version: 2 }],
    })
    await call

    expect(client.cache.getEntity<Todo>(ref)).toEqual(todo('completed', 2))
    expect(client.cache.isOptimistic(ref)).toBe(false)
    expect(seen).not.toContain('pending')
  })

  it('returns to what the server last said when the call fails', async () => {
    const { http, client } = seeded()

    const call = client.actions.todos.complete({ id: '1' }, { optimistic: complete })
    http.reject(new ActionCallError('forbidden', 'Not yours'))
    await expect(call).rejects.toThrow('Not yours')

    expect(client.cache.getEntity<Todo>(ref)).toEqual(todo('pending', 1))
    expect(client.cache.isOptimistic(ref)).toBe(false)
  })

  it('keeps the prediction over a live projection that lands while it is pending', async () => {
    const { http, client } = seeded()

    const call = client.actions.todos.complete({ id: '1' }, { optimistic: complete })
    // Someone else renamed it; the canonical record moves underneath.
    client.cache.writeEntity(ref, { ...todo('pending', 2), title: 'Buy oat milk' }, 2)
    expect(client.cache.getEntity<Todo>(ref)?.status).toBe('completed')
    expect(client.cache.versionOf(ref)).toBe(2)

    http.resolve({
      data: null,
      changes: [
        {
          kind: 'updated',
          resource: ref,
          data: { ...todo('completed', 3), title: 'Buy oat milk' },
          version: 3,
        },
      ],
    })
    await call
    expect(client.cache.getEntity<Todo>(ref)).toEqual({
      ...todo('completed', 3),
      title: 'Buy oat milk',
    })
  })

  it('stacks predictions in order, and removing the first leaves the second', async () => {
    const http = scriptedHttp()
    const client = createClient<TodoApp>({ http: http.http })
    client.cache.writeEntity(ref, todo('pending', 1), 1)

    client.cache.applyOverlay('first', (overlay) =>
      overlay.update(ref, (current) =>
        isTodo(current) ? { ...current, status: 'running' } : current,
      ),
    )
    client.cache.applyOverlay('second', (overlay) =>
      overlay.update(ref, (current) =>
        isTodo(current) ? { ...current, title: 'Renamed' } : current,
      ),
    )
    // The second was predicted from the first's view.
    expect(client.cache.getEntity<Todo>(ref)).toMatchObject({ status: 'running', title: 'Renamed' })

    client.cache.removeOverlay('first')
    expect(client.cache.getEntity<Todo>(ref)).toMatchObject({ title: 'Renamed' })
    client.cache.removeOverlay('second')
    expect(client.cache.getEntity<Todo>(ref)).toEqual(todo('pending', 1))
  })

  it('predicts nothing for a record the cache does not hold', async () => {
    const http = scriptedHttp()
    const client = createClient<TodoApp>({ http: http.http })

    const call = client.actions.todos.complete({ id: '1' }, { optimistic: complete })
    expect(client.cache.getEntity(ref)).toBeUndefined()
    expect(client.cache.isOptimistic(ref)).toBe(false)
    http.resolve({ data: null })
    await call
  })

  it('is dropped by reset along with everything else', () => {
    const { client } = seeded()
    void client.actions.todos.complete({ id: '1' }, { optimistic: complete })

    client.reset()
    expect(client.cache.getEntity(ref)).toBeUndefined()
    expect(client.cache.isOptimistic(ref)).toBe(false)
  })
})

describe('optimistic removal', () => {
  async function listed() {
    const http = scriptedHttp()
    const client = createClient<TodoApp>({ http: http.http })
    const todos = client.collection<Todo>('todos', { action: 'todos.list' })
    const read = todos.refetch()
    http.resolve({ data: [], resources: [envelope(todo('pending', 1))] })
    await read
    return { http, client, todos }
  }

  it('hides the record from lists without marking them stale', async () => {
    const { http, client, todos } = await listed()
    const before = http.calls()

    const call = client.actions.todos.delete(
      { id: '1' },
      { optimistic: (view) => view.remove('todo', '1') },
    )
    expect(todos.get()).toEqual([])
    // Stale would refetch, which is the round trip optimism exists to avoid.
    expect(todos.isStale()).toBe(false)
    expect(http.calls()).toBe(before + 1)

    http.reject(new ActionCallError('conflict', 'Still in use'))
    await expect(call).rejects.toThrow('Still in use')
    expect(todos.get()).toEqual([todo('pending', 1)])
  })
})

describe('optimistic view types', () => {
  it('types a prediction by the resource it names', () => {
    const view: OptimisticView<TodoApp> = { update: () => {}, remove: () => {} }
    view.update('todo', '1', (current) => ({ ...current, status: current.title }))
    // @ts-expect-error a prediction must still be a complete Todo
    view.update('todo', '1', () => ({ status: 'done' }))
    // @ts-expect-error no such resource in this app
    view.remove('note', '1')
    expect(true).toBe(true)
  })
})
