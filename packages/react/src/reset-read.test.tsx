import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { createClient, type HttpTransport } from '@praxem/client'
import type { App } from '@praxem/core'
import { useResourceState } from './hooks'
import { PraxemProvider } from './provider'

describe('useResourceState across client.reset()', () => {
  it('reads again for the new principal instead of failing, and never shows the old record', async () => {
    const releases: Array<() => void> = []
    let reads = 0
    const http: HttpTransport = {
      call: async () => ({ data: null }),
      discover: async (): ReturnType<HttpTransport['discover']> => {
        const read = ++reads
        await new Promise<void>((resolve) => releases.push(resolve))
        const note = { id: 'n1', owner: read === 1 ? 'previous' : 'current' }
        return { items: [note], resources: [{ type: 'note', id: 'n1', version: 1, data: note }] }
      },
    }
    const client = createClient<App>({ http })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <PraxemProvider client={client}>{children}</PraxemProvider>
    )
    const { result } = renderHook(
      () => useResourceState({ type: 'note', id: 'n1', resolve: true }),
      { wrapper },
    )
    await waitFor(() => expect(reads).toBe(1))

    act(() => client.reset())
    await act(async () => releases[0]?.())

    // The old answer was discarded: no record, and no error to show for it.
    expect(result.current.data).toBeUndefined()
    expect(result.current.error).toBeUndefined()

    // And the hook asked again, as the new principal.
    await waitFor(() => expect(reads).toBe(2))
    await act(async () => releases[1]?.())
    await waitFor(() => expect(result.current.data).toEqual({ id: 'n1', owner: 'current' }))
  })
})
