import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { createClient } from '@praxem/client'
import type { Client, HttpTransport } from '@praxem/client'
import type { App } from '@praxem/core'
import { useCollection, useResource, useResourceState } from './hooks'
import { PraxemProvider } from './provider'
import { shallowEqual } from './select'

interface Note {
  id: string
  title: string
  status: 'open' | 'done'
  version: number
}

const http: HttpTransport = {
  call: async () => ({
    data: [stored('1'), stored('2')],
    resources: [envelope(stored('1')), envelope(stored('2'))],
  }),
  discover: async () => ({ items: [] }),
}
// The app here is untyped, so a selector receives `unknown` and narrows it.
const isNote = (value: unknown): value is Note =>
  typeof value === 'object' && value !== null && 'title' in value && 'status' in value
const titleOf = (value: unknown) => (isNote(value) ? value.title : undefined)

const stored = (id: string): Note => ({ id, title: `note ${id}`, status: 'open', version: 1 })
const envelope = (note: Note) => ({ type: 'note', id: note.id, version: note.version, data: note })

function setup() {
  const client = createClient<App>({ http })
  client.normalize('note', stored('1'))
  const wrapper = ({ children }: { children: ReactNode }) => (
    <PraxemProvider client={client}>{children}</PraxemProvider>
  )
  // As a projection arrives: with its version, so the cache can order it.
  const write = (note: Note) =>
    act(() => client.cache.writeEntity({ type: 'note', id: note.id }, note, note.version))
  return { client, wrapper, write }
}

/** Renders a hook and counts how often its component rendered. */
function counted<T>(hook: () => T, wrapper: (props: { children: ReactNode }) => ReactNode) {
  let renders = 0
  const view = renderHook(
    () => {
      renders++
      return hook()
    },
    { wrapper },
  )
  return { view, renders: () => renders }
}

describe('a selected resource', () => {
  it('renders when the selected field changes, and not for any other', () => {
    const { wrapper, write } = setup()
    const { view, renders } = counted(
      () =>
        useResource<App, 'note', string | undefined>({ type: 'note', id: '1', select: titleOf }),
      wrapper,
    )
    expect(view.result.current).toBe('note 1')
    const before = renders()

    write({ ...stored('1'), status: 'done', version: 2 })
    expect(renders()).toBe(before)

    write({ ...stored('1'), status: 'done', title: 'renamed', version: 3 })
    expect(renders()).toBe(before + 1)
    expect(view.result.current).toBe('renamed')
  })

  it('keeps an object selection when its members are the same', () => {
    const { wrapper, write } = setup()
    const { view, renders } = counted(
      () =>
        useResource<App, 'note', { title: unknown }>({
          type: 'note',
          id: '1',
          select: (note) => ({ title: titleOf(note) }),
        }),
      wrapper,
    )
    const first = view.result.current
    const before = renders()

    write({ ...stored('1'), status: 'done', version: 2 })
    expect(renders()).toBe(before)
    expect(view.result.current).toBe(first)
  })

  it('still renders on every change without a selector', () => {
    const { wrapper, write } = setup()
    const { renders } = counted(() => useResource({ type: 'note', id: '1' }), wrapper)
    const before = renders()

    write({ ...stored('1'), status: 'done', version: 2 })
    expect(renders()).toBe(before + 1)
  })

  it('tells a selected undefined apart from a missing record', () => {
    const { wrapper } = setup()
    const { view } = counted(
      () =>
        useResourceState<App, 'note', undefined>({
          type: 'note',
          id: '1',
          select: () => undefined,
        }),
      wrapper,
    )
    expect(view.result.current).toMatchObject({
      data: undefined,
      isLoading: false,
      isMissing: false,
    })
  })
})

describe('a selected collection', () => {
  it('renders a derived count only when the count changes', async () => {
    const { wrapper, write } = setup()
    const { view, renders } = counted(
      () =>
        useCollection<Note, number>(
          'notes',
          { action: 'notes.list' },
          {
            select: (notes) =>
              notes.filter((note) => isNote(note) && note.status === 'open').length,
          },
        ),
      wrapper,
    )
    await waitFor(() => expect(view.result.current.data).toBe(2))
    const before = renders()

    // An edit that leaves the count alone.
    write({ ...stored('2'), title: 'renamed', version: 2 })
    expect(renders()).toBe(before)

    write({ ...stored('2'), status: 'done', version: 3 })
    expect(view.result.current.data).toBe(1)
    expect(renders()).toBe(before + 1)
  })
})

describe('shallowEqual', () => {
  it('compares one level of arrays and plain objects', () => {
    const shared = { id: 'x' }
    expect(shallowEqual([shared, 1], [shared, 1])).toBe(true)
    expect(shallowEqual([{ id: 'x' }], [{ id: 'x' }])).toBe(false)
    expect(shallowEqual({ a: shared }, { a: shared })).toBe(true)
    expect(shallowEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false)
    expect(shallowEqual(new Date(0), new Date(0))).toBe(false)
  })
})
