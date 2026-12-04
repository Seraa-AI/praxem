import type { App } from '@praxem/core'
import { describe, expect, it } from 'vitest'
import { createClient } from './client'
import {
  ClientResetError,
  type ActionResponse,
  type DiscoveryResponse,
  type HttpTransport,
} from './transport'

const note = { id: 'n1', title: 'the previous principal’s note' }
const envelope = { type: 'note', id: 'n1', version: 1, data: note }

/** A transport whose next response is held until the test releases it. */
function held() {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  const http: HttpTransport = {
    call: async (): Promise<ActionResponse> => {
      await gate
      return { data: note, resources: [envelope] }
    },
    discover: async (): Promise<DiscoveryResponse> => {
      await gate
      return { items: [note], resources: [envelope] }
    },
  }
  const client = createClient<App>({ http })
  return { client, release }
}

describe('a response that crosses client.reset()', () => {
  it.each([
    [
      'resources.list',
      (client: ReturnType<typeof held>['client']) => client.resources.list('note'),
    ],
    [
      'resources.resolve',
      (client: ReturnType<typeof held>['client']) => client.resources.resolve('note', ['n1']),
    ],
    [
      'an action call',
      (client: ReturnType<typeof held>['client']) => {
        const get = client.actions['notes.get']
        if (!get) throw new Error('No caller')
        return get({})
      },
    ],
  ])('from %s reaches neither the cache nor the caller', async (_name, start) => {
    const { client, release } = held()
    const pending = start(client)

    client.reset() // signed out, or switched organization
    release()

    await expect(pending).rejects.toBeInstanceOf(ClientResetError)
    expect(client.cache.getEntity({ type: 'note', id: 'n1' })).toBeUndefined()
  })

  it('leaves a response that did not cross one alone', async () => {
    const { client, release } = held()
    const pending = client.resources.resolve('note', ['n1'])
    release()
    expect(await pending).toEqual([note])
    expect(client.cache.getEntity({ type: 'note', id: 'n1' })).toEqual(note)
  })
})
