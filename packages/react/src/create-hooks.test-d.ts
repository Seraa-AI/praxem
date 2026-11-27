/**
 * Type-level acceptance for `createNodaHooks().useCollection`. Checked by
 * `tsc --noEmit`; each negative is a `@ts-expect-error`.
 */
import { defineAction, defineApp, definePlugin } from '@noda/core'
import { z } from 'zod'
import { createNodaHooks } from './create-hooks'

const Note = z.object({ id: z.string(), title: z.string() })

const notes = definePlugin({
  id: 'notes',
  actions: {
    list: defineAction({ effect: 'read', output: z.array(Note), execute: () => [] }),
    page: defineAction({
      effect: 'read',
      input: z.object({ query: z.string(), cursor: z.string().optional() }),
      output: z.object({ items: z.array(Note), nextCursor: z.string().optional() }),
      execute: () => ({ items: [] }),
    }),
    get: defineAction({ effect: 'read', output: Note, execute: () => ({ id: '1', title: '' }) }),
  },
})
const app = defineApp({ plugins: [notes] })

const { useCollection } = createNodaHooks<typeof app>()

export function Probe() {
  const list = useCollection('notes', { action: 'notes.list' })
  const title: string | undefined = list.data?.[0]?.title

  const page = useCollection('notes.search', {
    action: 'notes.page',
    input: { query: 'q' },
    paginated: true,
  })
  const pageTitle: string | undefined = page.data?.[0]?.title

  // @ts-expect-error `notes.get` returns one note, not a list or a page
  useCollection('one', { action: 'notes.get' })

  // @ts-expect-error the input is checked against the action's schema
  useCollection('notes.search', { action: 'notes.page', input: { query: 1 } })

  return [title, pageTitle]
}
