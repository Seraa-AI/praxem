/**
 * `.result()` as an app writes it, through the package's index, on the nested
 * callers a typed app gets.
 */
import { z } from 'zod'
import { defineApp, definePlugin } from '@praxem/core'
import type { ActionResult, Client } from './index'

const app = defineApp({
  plugins: [
    definePlugin({
      id: 'todos',
      actions: (action) => ({
        create: action({
          input: z.object({ title: z.string() }),
          output: z.object({ id: z.string() }),
          execute: () => ({ id: 't1' }),
        }),
      }),
    }),
  ],
})

declare const client: Client<typeof app>

async function check() {
  const created = await client.actions.todos.create.result({ title: 'Buy milk' })
  if (created.ok) {
    const id: string = created.data.id
    void id
  } else {
    const error: Error = created.error
    void error
  }

  const flat: ActionResult<{ id: string }> = await client.actions['todos.create'].result({
    title: 'x',
  })
  void flat

  // @ts-expect-error `.result()` is already handled; there is nothing to opt out of
  await client.actions.todos.create.result({ title: 'x' }, { handled: true })
  // @ts-expect-error the input is still the action's
  await client.actions.todos.create.result({ name: 'x' })
}
void check
