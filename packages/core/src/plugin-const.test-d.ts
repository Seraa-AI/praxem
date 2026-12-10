/**
 * A plugin declared in a `const` of its own, the way a plugin in its own file
 * is, rather than inline in `defineApp`. An action there with no input or
 * output schema used to be typed `any` for that part: the plugin's action
 * record supplied the only inference candidate.
 */
import { z } from 'zod'
import { createCaller } from './caller'
import { defineAction } from './action'
import { defineApp, definePlugin } from './plugin'
import type { Runtime } from './runtime'

const notes = definePlugin({
  id: 'notes',
  actions: (action) => ({
    count: action({ effect: 'read', execute: () => 3 }),
    rename: action({ input: z.object({ title: z.string() }), execute: ({ title }) => title }),
  }),
})

// The object form: here the context was `any` too.
export const objectForm = definePlugin({
  id: 'objects',
  actions: {
    // @ts-expect-error the context holds what the action composed, and this composed nothing
    peek: defineAction({ execute: (_input, ctx) => ctx.notAFacility }),
  },
})

const app = defineApp({ plugins: [notes] })
declare const runtime: Runtime<typeof app>

export async function constPlugin() {
  const caller = createCaller(runtime, { orgId: 'acme' })

  // No input: called with nothing.
  const count: number = await caller.actions.notes.count()
  // `undefined` keeps the next check about the output: the empty call failed too.
  // @ts-expect-error the output is the execute's own, not any
  const wrong: string = await caller.actions.notes.count(undefined)
  // @ts-expect-error and there is no input to pass
  await caller.actions.notes.count({ title: 'x' })

  // @ts-expect-error without an output schema the output is still the execute's
  const renamed: number = await caller.actions.notes.rename({ title: 'x' })

  return [count, wrong, renamed]
}
