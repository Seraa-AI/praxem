'use client'

import type { ActionRecord, Caller } from '@ai-runtime/core'
import { useCallback, useEffect, useState } from 'react'
import { useTransport } from './provider.js'

type Input<A extends ActionRecord<any>, K extends keyof A> = A[K]['_types']['input']
type Output<A extends ActionRecord<any>, K extends keyof A> = A[K]['_types']['output']

export interface UseActionResult<In, Out> {
  run: (input: In, options?: { caller?: Caller }) => Promise<Out>
  data: Out | undefined
  error: Error | undefined
  isPending: boolean
  reset: () => void
}

/** Imperative action call — the hook a button reaches for. */
export function useAction<A extends ActionRecord<any>, K extends keyof A & string>(
  name: K,
): UseActionResult<Input<A, K>, Output<A, K>> {
  const transport = useTransport()
  const [data, setData] = useState<Output<A, K> | undefined>(undefined)
  const [error, setError] = useState<Error | undefined>(undefined)
  const [isPending, setIsPending] = useState(false)

  const run = useCallback(
    async (input: Input<A, K>, options: { caller?: Caller } = {}) => {
      setIsPending(true)
      setError(undefined)
      try {
        const result = (await transport.call(name, input, options)) as Output<A, K>
        setData(result)
        return result
      } catch (caught) {
        const wrapped = caught instanceof Error ? caught : new Error(String(caught))
        setError(wrapped)
        throw wrapped
      } finally {
        setIsPending(false)
      }
    },
    [transport, name],
  )

  const reset = useCallback(() => {
    setData(undefined)
    setError(undefined)
  }, [])

  return { run, data, error, isPending, reset }
}

/** Read-only action, fetched on mount. Caching/invalidation comes with the real design. */
export function useActionValue<A extends ActionRecord<any>, K extends keyof A & string>(
  name: K,
  input: Input<A, K>,
): {
  data: Output<A, K> | undefined
  error: Error | undefined
  isLoading: boolean
  refetch: () => void
} {
  const transport = useTransport()
  const [data, setData] = useState<Output<A, K> | undefined>(undefined)
  const [error, setError] = useState<Error | undefined>(undefined)
  const [isLoading, setIsLoading] = useState(true)
  const [nonce, setNonce] = useState(0)
  const key = JSON.stringify(input ?? null)

  useEffect(() => {
    const controller = new AbortController()
    setIsLoading(true)
    transport
      .call(name, JSON.parse(key) as unknown, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setData(result as Output<A, K>)
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) {
          setError(caught instanceof Error ? caught : new Error(String(caught)))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsLoading(false)
      })
    return () => controller.abort()
  }, [transport, name, key, nonce])

  return { data, error, isLoading, refetch: () => setNonce((n) => n + 1) }
}
