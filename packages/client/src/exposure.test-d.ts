import { z } from 'zod'
import { actionRef, createCaller, defineAction, defineApp, definePlugin } from '@praxem/core'
import type { ActionExposure, ClientActions, Runtime } from '@praxem/core'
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

// Type arguments passed explicitly still accept `exposure: 'server'`, as they
// did before exposure was typed. Such an action isn't certain to be
// server-only by type, so a client keeps it.
export const explicit = defineAction<undefined, undefined, Record<never, never>, number>({
  exposure: 'server',
  execute: () => 1,
})

declare const loose: ActionExposure
// Typed `any`, as a value from an untyped source is.
const untyped = JSON.parse('"server"')
const looseApp = defineApp({
  plugins: [
    definePlugin({
      id: 'loose',
      actions: (action) => ({
        // Only a declared `'server'` is left out; anything less certain stays.
        maybe: action({ exposure: loose, execute: () => 1 }),
        unknown: action({ exposure: untyped, execute: () => 1 }),
      }),
    }),
  ],
})

export function uncertainExposure(actions: ClientActions<(typeof looseApp)['_types']['actions']>) {
  return [actions['loose.maybe'], actions['loose.unknown']]
}
