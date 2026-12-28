import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { createClient } from '@praxem/client'
import type { ActionResponse, Client, HttpTransport, RealtimeTransport } from '@praxem/client'
import type { App } from '@praxem/core'
import { useAction, useCollection, useRead, useResource, useResourceState } from './hooks'
import { PraxemProvider } from './provider'

interface Note {
  id: string
  title: string
  version: number
}

const note = (id: string, version = 1): Note => ({ id, title: `note ${id}`, version })
const envelope = (entity: Note) => ({
  type: 'note',
  id: entity.id,
  version: entity.version,
  data: entity,
})

/** An HTTP transport answering from a function, counting calls per action. */
function countingHttp(answer: (action: string, input: unknown) => ActionResponse) {
  const calls: Array<{ action: string; input: unknown }> = []
  const http: HttpTransport = {
    call: async (action, input) => {
      calls.push({ action, input })
      return answer(action, input)
    },
    discover: async () => ({ items: [] }),
  }
  return { http, calls }
}

function wrapperFor(client: Client<App>) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <PraxemProvider client={client}>{children}</PraxemProvider>
  }
}

const listOf = (...notes: Note[]): ActionResponse => ({
  data: notes,
  resources: notes.map(envelope),
})

describe('useCollection fetch policies', () => {
  it('cache-and-network reads on mount even when the cache holds the list', async () => {
    const { http, calls } = countingHttp(() => listOf(note('1')))
    const client = createClient<App>({ http })
    await client.collection('notes', { action: 'notes.list' }).refetch()

    renderHook(() => useCollection<Note>('notes', { action: 'notes.list' }), {
      wrapper: wrapperFor(client),
    })
    await waitFor(() => expect(calls).toHaveLength(2))
  })

  it('cache-first does not read when the cache already holds the list', async () => {
    const { http, calls } = countingHttp(() => listOf(note('1')))
    const client = createClient<App>({ http })
    await client.collection('notes', { action: 'notes.list' }).refetch()

    const { result } = renderHook(
      () => useCollection<Note>('notes', { action: 'notes.list' }, { fetchPolicy: 'cache-first' }),
      { wrapper: wrapperFor(client) },
    )
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.data?.map((entry) => entry.id)).toEqual(['1'])
    expect(calls).toHaveLength(1)
  })

  it('cache-first reads when the cache has nothing', async () => {
    const { http, calls } = countingHttp(() => listOf(note('1')))
    const client = createClient<App>({ http })

    const { result } = renderHook(
      () => useCollection<Note>('notes', { action: 'notes.list' }, { fetchPolicy: 'cache-first' }),
      { wrapper: wrapperFor(client) },
    )
    await waitFor(() => expect(result.current.data).toHaveLength(1))
    expect(calls).toHaveLength(1)
  })

  it('cache-only never reads, even when invalidated', async () => {
    const { http, calls } = countingHttp(() => listOf(note('1')))
    const client = createClient<App>({ http })

    const { result } = renderHook(
      () => useCollection<Note>('notes', { action: 'notes.list' }, { fetchPolicy: 'cache-only' }),
      { wrapper: wrapperFor(client) },
    )
    act(() => client.cache.invalidateCollection('notes'))
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(result.current.data).toBeUndefined()
    expect(calls).toHaveLength(0)
  })
})

describe('useCollection pagination', () => {
  it('appends the next page through fetchMore', async () => {
    const { http } = countingHttp((_action, input) => {
      const cursor =
        typeof input === 'object' && input !== null && 'cursor' in input ? input.cursor : undefined
      return cursor === 'c2'
        ? { data: { items: [] }, resources: [envelope(note('3'))] }
        : {
            data: { items: [], nextCursor: 'c2' },
            resources: [envelope(note('1')), envelope(note('2'))],
          }
    })
    const client = createClient<App>({ http })

    const { result } = renderHook(
      () => useCollection<Note>('notes', { action: 'notes.page', input: {}, paginated: true }),
      { wrapper: wrapperFor(client) },
    )
    await waitFor(() => expect(result.current.hasMore).toBe(true))

    await act(() => result.current.fetchMore())
    expect(result.current.data?.map((entry) => entry.id)).toEqual(['1', '2', '3'])
    expect(result.current.hasMore).toBe(false)
  })
})

describe('reset', () => {
  it('sends a mounted list back to loading and reads it again', async () => {
    let tenant = 'a'
    const { http, calls } = countingHttp(() => listOf(note(`${tenant}-1`)))
    const client = createClient<App>({ http })

    const { result } = renderHook(() => useCollection<Note>('notes', { action: 'notes.list' }), {
      wrapper: wrapperFor(client),
    })
    await waitFor(() => expect(result.current.data?.[0]?.id).toBe('a-1'))

    tenant = 'b'
    act(() => client.reset())
    await waitFor(() => expect(result.current.data?.[0]?.id).toBe('b-1'))
    expect(calls).toHaveLength(2)
  })
})

describe('useResource', () => {
  it('reads again on every invalidation, not only the first', async () => {
    let version = 1
    const { http, calls } = countingHttp(() => ({
      data: note('1', version),
      resources: [envelope(note('1', version))],
    }))
    const client = createClient<App>({ http })
    const load = (c: Client<App>) =>
      c.actions['notes.get']?.({ id: '1' }).then(() => note('1', version)) ??
      Promise.reject(new Error('no action'))

    renderHook(() => useResource<App, 'note'>({ type: 'note', id: '1', load }), {
      wrapper: wrapperFor(client),
    })
    await waitFor(() => expect(calls).toHaveLength(1))

    // Before the fix the first revalidation left its in-flight marker set,
    // and this second invalidation of the same mounted record was ignored.
    version = 2
    act(() => client.cache.invalidateEntity({ type: 'note', id: '1' }))
    await waitFor(() => expect(calls).toHaveLength(2))
    version = 3
    act(() => client.cache.invalidateEntity({ type: 'note', id: '1' }))
    await waitFor(() => expect(calls).toHaveLength(3))
  })
})

describe('useResourceState', () => {
  /** Discovery that answers from a function, counting calls. */
  function discovering(
    answer: () => Promise<{ items: unknown[]; resources?: ReturnType<typeof envelope>[] }>,
  ) {
    let reads = 0
    const http: HttpTransport = {
      call: async () => ({ data: null }),
      discover: async () => {
        reads++
        return answer()
      },
    }
    return { client: createClient<App>({ http }), reads: () => reads }
  }

  it('is loading, then has the record', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const { client } = discovering(async () => {
      await gate
      return { items: [note('1')], resources: [envelope(note('1'))] }
    })
    const { result } = renderHook(
      () => useResourceState<App, 'note'>({ type: 'note', id: '1', resolve: true }),
      { wrapper: wrapperFor(client) },
    )

    await waitFor(() => expect(result.current.isLoading).toBe(true))
    expect(result.current).toMatchObject({ data: undefined, isMissing: false, error: undefined })

    act(() => release())
    await waitFor(() => expect(result.current.data).toEqual(note('1')))
    expect(result.current).toMatchObject({ isLoading: false, isMissing: false })
  })

  it('is missing when the read found nothing, and does not read again in a loop', async () => {
    const { client, reads } = discovering(async () => ({ items: [], resources: [] }))
    const { result } = renderHook(
      () => useResourceState<App, 'note'>({ type: 'note', id: 'gone', resolve: true }),
      { wrapper: wrapperFor(client) },
    )

    await waitFor(() => expect(result.current.isMissing).toBe(true))
    expect(result.current).toMatchObject({ data: undefined, isLoading: false, error: undefined })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(reads()).toBe(1)
  })

  it('reports a failed read as an error, not as missing', async () => {
    const { client } = discovering(async () => {
      throw new Error('network down')
    })
    const { result } = renderHook(
      () => useResourceState<App, 'note'>({ type: 'note', id: '1', resolve: true }),
      { wrapper: wrapperFor(client) },
    )

    await waitFor(() => expect(result.current.error?.message).toBe('network down'))
    expect(result.current).toMatchObject({ data: undefined, isLoading: false, isMissing: false })
  })
})

describe('useAction optimistic', () => {
  it('shows the prediction in a mounted resource until the call settles', async () => {
    let finish!: (response: ActionResponse) => void
    const http: HttpTransport = {
      call: () =>
        new Promise((resolve) => {
          finish = resolve
        }),
      discover: async () => ({ items: [] }),
    }
    const client = createClient<App>({ http })
    client.cache.writeEntity({ type: 'note', id: '1' }, note('1', 1), 1)

    const { result } = renderHook(
      () => ({
        rename: useAction<App, 'notes.rename'>('notes.rename'),
        note: useResource<App, 'note'>({ type: 'note', id: '1' }),
      }),
      { wrapper: wrapperFor(client) },
    )

    let call: Promise<unknown> = Promise.resolve()
    act(() => {
      call = result.current.rename.run(undefined, {
        optimistic: (view) => view.remove('note', '1'),
      })
    })
    expect(result.current.note).toBeUndefined()

    await act(async () => {
      finish({ data: null })
      await call
    })
    expect(result.current.note).toEqual(note('1', 1))
  })
})

describe('useCollection loading and refreshing', () => {
  it('is loading with nothing to show, then refreshing, never loading, with a list showing', async () => {
    let release: () => void = () => {}
    let held = false
    const { http } = countingHttp(() => listOf(note('1')))
    const slow: HttpTransport = {
      ...http,
      call: async (action, input) => {
        if (held) await new Promise<void>((resolve) => (release = resolve))
        return http.call(action, input)
      },
    }
    const client = createClient<App>({ http: slow })
    const { result } = renderHook(() => useCollection<Note>('notes', { action: 'notes.list' }), {
      wrapper: wrapperFor(client),
    })

    // Nothing in the cache yet: a blank slate.
    expect([result.current.isLoading, result.current.isRefreshing]).toEqual([true, false])
    await waitFor(() => expect(result.current.data).toHaveLength(1))

    held = true
    let refetching: Promise<void> = Promise.resolve()
    act(() => {
      refetching = result.current.refetch()
    })
    await waitFor(() => expect(result.current.isRefreshing).toBe(true))
    expect(result.current.isLoading).toBe(false)

    await act(async () => {
      release()
      await refetching
    })
    expect([result.current.isLoading, result.current.isRefreshing]).toEqual([false, false])
  })
})

describe('useCollection refreshing only while a read is coming', () => {
  it('stops refreshing when the re-read fails, and never refreshes under cache-only', async () => {
    let fail = false
    const http: HttpTransport = {
      call: async () => {
        if (fail) throw new Error('unavailable')
        return listOf(note('1'))
      },
      discover: async () => ({ items: [] }),
    }
    const client = createClient<App>({ http })
    const live = renderHook(() => useCollection<Note>('notes', { action: 'notes.list' }), {
      wrapper: wrapperFor(client),
    })
    await waitFor(() => expect(live.result.current.data).toHaveLength(1))

    // The server says read again, and the re-read fails: nothing more is coming.
    fail = true
    act(() => client.cache.invalidateCollection('notes'))
    await waitFor(() => expect(live.result.current.error).toBeDefined())
    expect(live.result.current.isRefreshing).toBe(false)

    const cached = renderHook(
      () => useCollection<Note>('notes', { action: 'notes.list' }, { fetchPolicy: 'cache-only' }),
      { wrapper: wrapperFor(client) },
    )
    expect(cached.result.current.isStale).toBe(true)
    expect(cached.result.current.isRefreshing).toBe(false)
  })
})

describe('reads that wait', () => {
  it('useRead reads nothing while held back, and reads once enabled', async () => {
    const { http, calls } = countingHttp(() => ({ data: 7 }))
    const client = createClient<App>({ http })
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useRead<App, 'ledger.total'>('ledger.total', { projectId: 'p1' }, { enabled }),
      { wrapper: wrapperFor(client), initialProps: { enabled: false } },
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).toEqual([])
    expect([result.current.data, result.current.isLoading]).toEqual([undefined, false])

    rerender({ enabled: true })
    await waitFor(() => expect(result.current.data).toBe(7))
    expect(calls.map((call) => call.action)).toEqual(['ledger.total'])
  })

  it('useRead checks nothing while held back, and reports a refused input once enabled', async () => {
    const { http, calls } = countingHttp(() => ({ data: 7 }))
    const client = createClient<App>({ http })
    // Not ready yet, as an input built from a form often isn't: no number to send.
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useRead<App, 'ledger.total'>('ledger.total', { amount: Number('') / 0 }, { enabled }),
      { wrapper: wrapperFor(client), initialProps: { enabled: false } },
    )
    expect([result.current.error, result.current.isLoading]).toEqual([undefined, false])

    rerender({ enabled: true })
    expect(result.current.error).toMatchObject({
      code: 'validation_failed',
      message: 'Input to "ledger.total": Unsupported value at amount: non-finite number NaN',
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).toEqual([])
  })

  it('useCollection reads nothing while held back, and reads once enabled', async () => {
    const { http, calls } = countingHttp(() => listOf(note('1')))
    const client = createClient<App>({ http })
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useCollection<Note>('notes', { action: 'notes.list' }, { enabled }),
      { wrapper: wrapperFor(client), initialProps: { enabled: false } },
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).toEqual([])
    expect(result.current.isLoading).toBe(false)

    rerender({ enabled: true })
    await waitFor(() => expect(result.current.data).toHaveLength(1))
    expect(calls.map((call) => call.action)).toEqual(['notes.list'])
  })
})

describe('reads that wait, at their edges', () => {
  /** A socket that is open and records what the client sends on it. */
  function recordingSocket() {
    const sent: unknown[] = []
    const realtime: RealtimeTransport = {
      status: 'open',
      send: (frame) => void sent.push(frame),
      onFrame: () => () => {},
      onStatus: () => () => {},
      connect: () => {},
      close: () => {},
    }
    return { realtime, sent }
  }

  it('a held-back useCollection asks the server for nothing, not even live updates', async () => {
    const { http } = countingHttp(() => listOf(note('1')))
    const { realtime, sent } = recordingSocket()
    const client = createClient<App>({ http, realtime })

    renderHook(
      () =>
        useCollection<Note>(
          'project:undefined:tasks',
          { action: 'notes.list' },
          { enabled: false },
        ),
      { wrapper: wrapperFor(client) },
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(sent).toEqual([])
  })

  it('is loading from the render enabled turns on, never a moment of no data and not loading', async () => {
    const { http } = countingHttp(() => listOf(note('1')))
    const client = createClient<App>({ http })
    const renders: Array<{ enabled: boolean; isLoading: boolean; data: unknown }> = []
    const { rerender, result } = renderHook(
      ({ enabled }: { enabled: boolean }) => {
        const state = useCollection<Note>('notes', { action: 'notes.list' }, { enabled })
        renders.push({ enabled, isLoading: state.isLoading, data: state.data })
        return state
      },
      { wrapper: wrapperFor(client), initialProps: { enabled: false } },
    )

    rerender({ enabled: true })
    await waitFor(() => expect(result.current.data).toHaveLength(1))

    const blank = renders.filter((r) => r.enabled && !r.isLoading && r.data === undefined)
    expect(blank).toEqual([])
  })

  it('a held-back useRead keeps one refetch across renders', () => {
    const { http } = countingHttp(() => ({ data: 7 }))
    const client = createClient<App>({ http })
    const { result, rerender } = renderHook(
      () => useRead<App, 'ledger.total'>('ledger.total', { projectId: 'p1' }, { enabled: false }),
      { wrapper: wrapperFor(client) },
    )
    const first = result.current.refetch
    rerender()

    expect(result.current.refetch).toBe(first)
  })
})

describe('useAction failures', () => {
  function failing() {
    const reported: string[] = []
    const client = createClient<App>({
      http: {
        call: async () => {
          throw new Error('Not yours')
        },
        discover: async () => ({ items: [] }),
      },
      onActionError: (error) => void reported.push(error.message),
    })
    const { result } = renderHook(() => useAction<App, 'notes.archive'>('notes.archive'), {
      wrapper: wrapperFor(client),
    })
    return { result, reported }
  }

  it('reports a failed run once, and not one marked handled', async () => {
    const { result, reported } = failing()

    await act(async () => {
      await result.current.run({}).catch(() => undefined)
      await result.current.run({}, { handled: true }).catch(() => undefined)
    })

    expect(reported).toEqual(['Not yours'])
    expect(result.current.error?.message).toBe('Not yours')
  })

  it('resolves result() to the error without reporting it, and keeps the error state', async () => {
    const { result, reported } = failing()

    let settled: unknown
    await act(async () => {
      settled = await result.current.result({})
    })

    expect(settled).toMatchObject({ ok: false, error: { message: 'Not yours' } })
    expect(reported).toEqual([])
    expect(result.current.error?.message).toBe('Not yours')
  })
})
