import type { App } from '@praxem/core'
import { expect, it } from 'vitest'
import { createClient } from './client'
import type { ActionResponse, HttpTransport } from './transport'

const step = { id: 's1', awaiting: 'bob', awaitsMe: true }

it('reads a per-viewer record again when an action reports it changed', async () => {
  const response: ActionResponse = {
    data: null,
    // What the server sends for a per-viewer record: who it is, never what.
    changes: [{ kind: 'invalidated', resource: { type: 'step', id: 's1' } }],
  }
  const http: HttpTransport = {
    call: async () => response,
    discover: async () => ({
      items: [step],
      resources: [{ type: 'step', id: 's1', data: step }],
    }),
  }
  const client = createClient<App>({ http })
  await client.resources.resolve('step', ['s1'])
  expect(client.cache.isStale({ type: 'step', id: 's1' })).toBe(false)

  const handOn = client.actions['runs.handOn']
  if (!handOn) throw new Error('No caller')
  await handOn({})

  expect(client.cache.isStale({ type: 'step', id: 's1' })).toBe(true)
  // Kept on screen until the read returns, rather than blanked.
  expect(client.cache.getEntity({ type: 'step', id: 's1' })).toEqual(step)
})
