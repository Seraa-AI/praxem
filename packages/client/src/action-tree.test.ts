import type { App } from '@praxem/core'
import { expect, it } from 'vitest'
import { createClient } from './client'
import type { HttpTransport } from './transport'

function client() {
  const calls: string[] = []
  const http: HttpTransport = {
    call: async (action) => {
      calls.push(action)
      return { data: true }
    },
    discover: async () => ({ items: [] }),
  }
  return { client: createClient<App>({ http }), calls }
}

it('calls an action through its plugin, and by its id', async () => {
  const { client: noda, calls } = client()
  const notes = noda.actions['notes']
  const archive = notes?.['archive']
  const byId = noda.actions['notes.archive']
  if (typeof archive !== 'function' || typeof byId !== 'function') throw new Error('No caller')
  await archive({})
  await byId({})
  expect(calls).toEqual(['notes.archive', 'notes.archive'])
})

it('can hand a plugin’s actions through a promise without calling one', async () => {
  const { client: noda, calls } = client()
  // Awaiting the node used to read `notes.then` as an action, call it, and
  // never settle.
  const notes = await Promise.resolve(noda.actions['notes'])
  expect(notes).toBeDefined()
  expect(calls).toEqual([])
})
