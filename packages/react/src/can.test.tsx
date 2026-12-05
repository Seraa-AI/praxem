import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { createClient, type HttpTransport } from '@praxem/client'
import type { ActionManifestEntry, App } from '@praxem/core'
import { useCan } from './hooks'
import { PraxemProvider } from './provider'

const entry = (id: string): ActionManifestEntry => ({ id, describe: undefined, effect: 'mutate' })

function setup(answers: Array<() => Promise<ActionManifestEntry[]>>) {
  let reads = 0
  const http: HttpTransport = {
    call: async () => ({ data: null }),
    discover: async () => ({ items: [] }),
    manifest: () => {
      const answer = answers[Math.min(reads++, answers.length - 1)]
      if (!answer) throw new Error('no answer')
      return answer()
    },
  }
  const client = createClient<App>({ http })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <PraxemProvider client={client}>{children}</PraxemProvider>
  )
  return { client, wrapper }
}

describe('useCan', () => {
  it('is undefined while asking, then the guards answer', async () => {
    const { wrapper } = setup([async () => [entry('approvals.decide')]])
    const { result } = renderHook(() => useCan('approvals.decide'), { wrapper })
    expect(result.current).toBeUndefined()
    await waitFor(() => expect(result.current).toBe(true))

    const other = renderHook(() => useCan('approvals.revoke'), { wrapper })
    await waitFor(() => expect(other.result.current).toBe(false))
  })

  it('answers again for the new principal after reset', async () => {
    const { client, wrapper } = setup([async () => [entry('approvals.decide')], async () => []])
    const { result } = renderHook(() => useCan('approvals.decide'), { wrapper })
    await waitFor(() => expect(result.current).toBe(true))

    act(() => client.reset())
    await waitFor(() => expect(result.current).toBe(false))
  })

  it('says no when the manifest cannot be read', async () => {
    const { wrapper } = setup([
      async () => {
        throw new Error('offline')
      },
    ])
    const { result } = renderHook(() => useCan('approvals.decide'), { wrapper })
    await waitFor(() => expect(result.current).toBe(false))
  })
})
