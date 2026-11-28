import { afterAll, describe, expect, it } from 'vitest'
import { noda } from './server'

/**
 * The getting-started page promises its code compiles. This holds it to
 * running: the example's own `noda`, driven through its own HTTP handler, the
 * way the page tells a reader to mount it.
 */
const post = (action: string, body: unknown) =>
  noda.handler(
    new Request(`http://localhost/api/actions/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )

afterAll(() => noda.close())

describe('the getting-started server', () => {
  it('creates a todo and lists it', async () => {
    const created = await post('todos.create', { title: 'Read the docs' })
    expect(created.status).toBe(200)
    expect(await created.json()).toMatchObject({ data: { title: 'Read the docs', done: false } })

    const listed = await post('todos.list', null)
    expect(await listed.json()).toMatchObject({ data: [{ title: 'Read the docs' }] })
  })

  it('refuses input its schema refuses', async () => {
    const refused = await post('todos.create', { title: '' })
    expect(refused.status).toBe(422)
  })
})
