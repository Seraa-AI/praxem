import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { createClient } from '@praxem/client'
import type { HttpTransport } from '@praxem/client'
import type { App } from '@praxem/core'
import { useRead } from './hooks'
import { PraxemProvider } from './provider'

function setup(answer: (input: unknown) => unknown) {
  const calls: unknown[] = []
  const http: HttpTransport = {
    call: async (_action, input) => {
      calls.push(input)
      return { data: answer(input) }
    },
    discover: async () => ({ items: [] }),
  }
  const client = createClient<App>({ http })
  function Wrapper({ children }: { children: ReactNode }) {
    return <PraxemProvider client={client}>{children}</PraxemProvider>
  }
  return { client, calls, wrapper: Wrapper }
}

describe('useRead', () => {
  it('reads on mount and holds the result', async () => {
    const { wrapper } = setup(() => 300)
    const { result } = renderHook(
      () => useRead<App, `${string}.${string}`>('ledger.total', { projectId: 'p1' }),
      {
        wrapper,
      },
    )

    expect(result.current.isLoading).toBe(true)
    await waitFor(() => expect(result.current.data).toBe(300))
    expect(result.current.isLoading).toBe(false)
  })

  it('compares its input by value, so a literal each render reads once', async () => {
    const { wrapper, calls } = setup(() => 1)
    const { result, rerender } = renderHook(
      () => useRead<App, `${string}.${string}`>('ledger.total', { projectId: 'p1' }),
      { wrapper },
    )
    await waitFor(() => expect(result.current.data).toBe(1))
    rerender()
    rerender()

    expect(calls).toHaveLength(1)
  })

  it('reads again for a different input', async () => {
    const { wrapper, calls } = setup((input) => input)
    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string }) =>
        useRead<App, `${string}.${string}`>('ledger.total', { projectId }),
      { wrapper, initialProps: { projectId: 'p1' } },
    )
    await waitFor(() => expect(result.current.data).toEqual({ projectId: 'p1' }))
    rerender({ projectId: 'p2' })

    await waitFor(() => expect(result.current.data).toEqual({ projectId: 'p2' }))
    expect(calls).toHaveLength(2)
  })

  it('says why it has no result', async () => {
    const http: HttpTransport = {
      call: async () => {
        throw new Error('refused')
      },
      discover: async () => ({ items: [] }),
    }
    const client = createClient<App>({ http })
    const { result } = renderHook(
      () => useRead<App, `${string}.${string}`>('ledger.total', undefined),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <PraxemProvider client={client}>{children}</PraxemProvider>
        ),
      },
    )

    await waitFor(() => expect(result.current.error?.message).toBe('refused'))
    expect(result.current.isLoading).toBe(false)
  })
})
