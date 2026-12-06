/**
 * `runtime.app` keeps the app's type, so a caller needs no second declaration
 * of it. Checked by `tsc --noEmit`; every negative is a `@ts-expect-error`.
 */
import { z } from 'zod'
import { defineAction } from './action'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createCaller } from './caller'
import { defineApp, definePlugin } from './plugin'
import { createPraxem } from './praxem'
import { createRuntime } from './runtime'
import type { Runtime } from './runtime'

const notes = definePlugin({
  id: 'notes',
  actions: {
    rename: defineAction({
      input: z.object({ title: z.string() }),
      output: z.object({ title: z.string() }),
      execute: (input) => input,
    }),
  },
})
const app = defineApp({ plugins: [notes] })
const principal = { orgId: 'o' }

const runtime = createRuntime({
  app,
  backplane: createMemoryBackplane(),
  threads: createMemoryThreadStore(),
})

// Inferred from the runtime: the obvious version works.
const inferred = createCaller(runtime, principal)
export const renamed: Promise<{ title: string }> = inferred.actions.notes.rename({ title: 't' })
// @ts-expect-error input is checked against the action's schema
void inferred.actions.notes.rename({ heading: 't' })

// `typeof runtime.app` is the app, not `App<any>`.
const named = createCaller<typeof runtime.app>(runtime, principal)
void named.actions.notes.rename({ title: 't' })

// Through createPraxem too.
const praxem = createPraxem({ app, singleton: false })
void createCaller(praxem.runtime, principal).actions.notes.rename({ title: 't' })

// A runtime typed only as `Runtime` still takes the app explicitly.
const untyped: Runtime = runtime
void createCaller<typeof app>(untyped, principal).actions.notes.rename({ title: 't' })
