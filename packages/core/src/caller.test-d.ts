import { z } from 'zod'
import { createCaller } from './caller'
import { defineApp, definePlugin } from './plugin'
import type { Runtime } from './runtime'

const app = defineApp({
  plugins: [
    definePlugin({
      id: 'notes',
      actions: (action) => ({
        create: action({
          input: z.object({ title: z.string() }),
          execute: ({ title }) => ({ id: 'n1', title }),
        }),
      }),
    }),
  ],
})

declare const runtime: Runtime
const notes = createCaller<typeof app>(runtime, { orgId: 'acme' })

export async function typed() {
  // The output is the action's own.
  const note: { id: string; title: string } = await notes.invoke('notes.create', { title: 'x' })

  // @ts-expect-error the input is the action's own
  await notes.invoke('notes.create', { title: 7 })

  // @ts-expect-error an action the app does not declare
  await notes.invoke('notes.delete', { id: 'n1' })

  // @ts-expect-error nor can it be asked about
  await notes.can('notes.delete')

  // The nested tree has the same types.
  const nested: { id: string; title: string } = await notes.actions.notes.create({ title: 'x' })
  // @ts-expect-error its input is the action's own
  await notes.actions.notes.create({ title: 7 })
  // @ts-expect-error and only declared actions are on it
  await notes.actions.notes.delete({ id: 'n1' })
  // @ts-expect-error nor are undeclared plugins
  await notes.actions.billing.close({})

  return [note, nested]
}
