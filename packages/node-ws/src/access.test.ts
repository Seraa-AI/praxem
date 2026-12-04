import { createServer, type Server } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  createPraxem,
  defineApp,
  definePlugin,
  memoryStorage,
  resourceStore,
  silentSink,
} from '@praxem/core'
import { z } from 'zod'
import { attachNodeSockets } from './index'

/**
 * Seraa revokes a `NotePermission`, and the socket that was watching the note
 * through it stops receiving it, without anyone remembering to ask.
 */
const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const Grant = z.object({ id: z.string(), noteId: z.string(), userId: z.string() })
const Note = z.object({ id: z.string() })

it('drops a watched record from the socket when the grant it relied on is revoked', async () => {
  const grants = new Map([['g1', { id: 'g1', noteId: 'n1', userId: 'bob' }]])
  const praxem = createPraxem({
    app: defineApp({
      plugins: [
        definePlugin({
          id: 'notes',
          store: () => () => ({
            grants: resourceStore(
              'grant',
              {
                get: async (id: string) => grants.get(id) ?? null,
                list: async () => [...grants.values()],
                create: async (grant: z.infer<typeof Grant>) => {
                  grants.set(grant.id, grant)
                  return grant
                },
                update: async (id: string) => grants.get(id) ?? { id, noteId: '', userId: '' },
                delete: async (id: string) => void grants.delete(id),
              },
              { serves: Grant },
            ),
          }),
          resources: (resource) => ({
            grant: resource({ schema: Grant, grantsAccess: true }),
            note: resource({
              schema: Note,
              resolve: (ids, ctx) =>
                ids
                  .filter((id) =>
                    [...grants.values()].some(
                      (grant) => grant.noteId === id && grant.userId === ctx.principal.userId,
                    ),
                  )
                  .map((id) => ({ id })),
            }),
          }),
          actions: (action) => ({
            revoke: action({
              input: z.object({ id: z.string() }),
              execute: ({ id }, ctx) => ctx.store.grants.delete(id),
            }),
          }),
        }),
      ],
    }),
    singleton: false,
    log: silentSink,
    storage: memoryStorage(),
    principal: (request) => ({ orgId: 'acme', userId: request.headers.get('x-user') ?? '' }),
  })
  const sockets = attachNodeSockets(praxem, { onError: () => {} })
  const http: Server = createServer()
  sockets.attach(http)
  await new Promise<void>((resolve) => http.listen(0, resolve))
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Not listening on a port')
  cleanup.push(async () => {
    sockets.close()
    await praxem.close()
    await new Promise<void>((resolve) => http.close(() => resolve()))
  })

  const bob = new WebSocket(`ws://127.0.0.1:${address.port}/_ai`, { headers: { 'x-user': 'bob' } })
  const frames: Array<Record<string, unknown>> = []
  bob.on('message', (data: Buffer) => frames.push(JSON.parse(data.toString())))
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2_000
    while (!condition() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
  }
  await new Promise((resolve) => bob.once('open', resolve))
  bob.send(JSON.stringify({ t: 'hello', v: 1 }))
  await until(() => frames.some((frame) => frame['t'] === 'welcome'))
  bob.send(JSON.stringify({ t: 'topic.join', topic: 'resource/note/n1' }))
  await until(() => frames.some((frame) => frame['t'] === 'topic.ready'))

  await praxem.runtime.invoke(
    'notes.revoke',
    { id: 'g1' },
    { principal: { orgId: 'acme', userId: 'ana' } },
  )
  await until(() => frames.some((frame) => frame['code'] === 'forbidden'))

  expect(frames.at(-1)).toMatchObject({ t: 'error', code: 'forbidden', topic: 'resource/note/n1' })
  bob.close()
})
