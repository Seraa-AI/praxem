import type { App } from '@praxem/core'
import { describe, expect, it } from 'vitest'
import { createClient } from './client'
import { ActionCallError } from './transport'
import type { HttpTransport } from './transport'

/** A transport whose call fails with `refusal`, or succeeds when there is none. */
function setup(behaviour: { refusal?: Error; hold?: Promise<void> } = {}) {
  const reported: Array<{ message: string; actionId: string; input: unknown }> = []
  const errors: string[] = []
  const http: HttpTransport = {
    call: async (_action, input, options) => {
      await behaviour.hold
      if (options?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      if (behaviour.refusal) throw behaviour.refusal
      return { data: { echoed: input } }
    },
    discover: async () => ({ items: [] }),
  }
  const client = createClient<App>({
    http,
    onActionError: (error, call) => void reported.push({ message: error.message, ...call }),
    onError: (error) => void errors.push(error.message),
  })
  const caller = client.actions['notes.archive']
  if (typeof caller !== 'function') throw new Error('No caller')
  return { client, caller, reported, errors }
}

describe('failed actions, reported once', () => {
  it('reports a failed call to onActionError, with its action and input, and still throws', async () => {
    const { caller, reported } = setup({ refusal: new ActionCallError('forbidden', 'Not yours') })

    await expect(caller({ id: 'n1' })).rejects.toThrow('Not yours')

    expect(reported).toEqual([
      { message: 'Not yours', actionId: 'notes.archive', input: { id: 'n1' } },
    ])
  })

  it('stays quiet for a caller that words its own message', async () => {
    const { caller, reported } = setup({ refusal: new ActionCallError('forbidden', 'Not yours') })

    await expect(caller({ id: 'n1' }, { handled: true })).rejects.toThrow('Not yours')

    expect(reported).toEqual([])
  })

  it('resolves .result() to the output or the error, without reporting either', async () => {
    const failing = setup({ refusal: new ActionCallError('forbidden', 'Not yours') })
    const failed = await failing.caller.result({ id: 'n1' })
    expect(failed).toMatchObject({ ok: false, error: { message: 'Not yours' } })
    expect(failing.reported).toEqual([])

    const passing = setup()
    expect(await passing.caller.result({ id: 'n2' })).toEqual({
      ok: true,
      data: { echoed: { id: 'n2' } },
    })
  })

  it('does not report a call its own signal aborted', async () => {
    const { caller, reported } = setup()
    const controller = new AbortController()
    controller.abort()

    await expect(caller({ id: 'n1' }, { signal: controller.signal })).rejects.toThrow()

    expect(reported).toEqual([])
  })

  it('does not report a call a reset overtook', async () => {
    let release: () => void = () => {}
    const hold = new Promise<void>((resolve) => (release = resolve))
    const { client, caller, reported } = setup({ hold })

    const pending = caller({ id: 'n1' })
    client.reset()
    release()

    await expect(pending).rejects.toThrow()
    expect(reported).toEqual([])
  })

  it('does not report a call that fails after a reset, for the principal that has gone', async () => {
    let release: () => void = () => {}
    const hold = new Promise<void>((resolve) => (release = resolve))
    // The old session is revoked: the request the previous principal sent fails.
    const { client, caller, reported } = setup({
      hold,
      refusal: new ActionCallError('unauthorized', 'Session ended'),
    })

    const pending = caller({ id: 'n1' })
    client.reset()
    release()

    await expect(pending).rejects.toThrow('Session ended')
    expect(reported).toEqual([])
  })

  it('passes a handler that throws to onError, and throws the call’s own error', async () => {
    const reported: string[] = []
    const errors: string[] = []
    const client = createClient<App>({
      http: {
        call: async () => {
          throw new ActionCallError('forbidden', 'Not yours')
        },
        discover: async () => ({ items: [] }),
      },
      onActionError: () => {
        reported.push('called')
        throw new Error('the toast library is down')
      },
      onError: (error) => void errors.push(error.message),
    })
    const caller = client.actions['notes.archive']
    if (typeof caller !== 'function') throw new Error('No caller')

    await expect(caller({})).rejects.toThrow('Not yours')
    expect(reported).toEqual(['called'])
    expect(errors).toEqual(['the toast library is down'])
  })
})
