import { z } from 'zod'
import { actionRef, createCaller, defineApp, definePlugin } from '@praxem/core'
import type { Runtime } from '@praxem/core'
import type { Client } from './client'

const register = actionRef('files.register', { input: z.object({ key: z.string() }) })

const app = defineApp({
  plugins: [
    definePlugin({
      id: 'files',
      actions: (action) => ({
        list: action({ effect: 'read', execute: () => [] }),
        // Server-only, declared inline and through a contract.
        stored: action({
          exposure: 'server',
          input: z.object({ key: z.string() }),
          execute: () => ({ ok: true }),
        }),
        register: action({ ref: register, exposure: 'server', execute: () => undefined }),
      }),
    }),
  ],
})

declare const client: Client<typeof app>
declare const runtime: Runtime<typeof app>

export async function clientTypes() {
  await client.actions.files.list()

  // @ts-expect-error a client can't reach a server-only action
  await client.actions.files.stored({ key: 'k' })
  // @ts-expect-error nor one declared through a contract
  await client.actions.files.register({ key: 'k' })
  // @ts-expect-error nor ask whether it may
  await client.can('files.stored')
}

export async function serverTypes() {
  // Server code keeps every action.
  const files = createCaller(runtime, { orgId: 'acme' })
  await files.actions.files.stored({ key: 'k' })
  await files.actions.files.register({ key: 'k' })
}
