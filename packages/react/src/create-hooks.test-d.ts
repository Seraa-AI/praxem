/**
 * Type-level acceptance for `createPraxemHooks().useCollection`. Checked by
 * `tsc --noEmit`; each negative is a `@ts-expect-error`.
 */
import { defineAction, defineApp, definePlugin, defineResource } from '@praxem/core'
import { z } from 'zod'
import { createPraxemHooks } from './create-hooks'
import type { UseReadResult } from './index'
import { useAction as useAppAction } from './hooks'

const Note = z.object({ id: z.string(), title: z.string() })

const notes = definePlugin({
  id: 'notes',
  resources: { note: defineResource({ schema: Note }) },
  actions: {
    list: defineAction({ effect: 'read', output: z.array(Note), execute: () => [] }),
    page: defineAction({
      effect: 'read',
      input: z.object({ query: z.string(), cursor: z.string().optional() }),
      output: z.object({ items: z.array(Note), nextCursor: z.string().optional() }),
      execute: () => ({ items: [] }),
    }),
    get: defineAction({ effect: 'read', output: Note, execute: () => ({ id: '1', title: '' }) }),
    import: defineAction({ exposure: 'server', execute: () => undefined }),
  },
})
const app = defineApp({ plugins: [notes] })

const { useAction, useCan, useCollection, useRead, useResourceState } =
  createPraxemHooks<typeof app>()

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

export function ResourceStates() {
  const state = useResourceState({ type: 'note', id: '1' })
  // The record is the resource's own type; the states are plain booleans.
  const title: string | undefined = state.data?.title
  const flags: boolean[] = [state.isLoading, state.isMissing, state.isStale]
  const failure: Error | undefined = state.error
  // @ts-expect-error not a resource this app declares
  useResourceState({ type: 'nope', id: '1' })
  return [title, flags, failure]
}

export function ServerOnly() {
  // @ts-expect-error a server-only action isn't offered to a client
  useAction('notes.import')
  // @ts-expect-error nor can a client ask whether it may call it
  useCan('notes.import')
  // @ts-expect-error nor does the hook exported on its own
  useAppAction<typeof app, 'notes.import'>('notes.import')
  return useAction('notes.list')
}

export function Reads() {
  const page: UseReadResult<{
    items: Array<{ id: string; title: string }>
    nextCursor?: string | undefined
  }> = useRead('notes.page', { query: 'q' })
  // Output and input inferred from the action.
  const firstTitle: string | undefined = page.data?.items[0]?.title
  // @ts-expect-error the input is checked against the action's schema
  useRead('notes.page', { query: 1 })
  // @ts-expect-error a server-only action isn't offered to a client
  useRead('notes.import', undefined)
  return firstTitle
}
