import { z } from 'zod'
import { actionRef, defineAction } from './action'
// Through the package's index, so a dropped export fails here.
import { defineEvent, subscribe, type EventBuilder, type EventFacility } from './index'
import { definePlugin } from './plugin'
import type { Runtime } from './runtime'

const completed = defineEvent({ payload: z.object({ todoId: z.string() }) })
const cleared = defineEvent()

const takesTodo = defineAction({ input: z.object({ todoId: z.string() }), execute: () => {} })
const takesMore = defineAction({
  input: z.object({ todoId: z.string(), userId: z.string() }),
  execute: () => {},
})
const takesNothing = defineAction({ execute: () => {} })
const takesOptional = defineAction({
  input: z.object({ todoId: z.string() }).optional(),
  execute: () => {},
})
const contract = actionRef('audit.record', { input: z.object({ todoId: z.string() }) })
const numericContract = actionRef('audit.count', { input: z.object({ todoId: z.number() }) })

// A subscriber takes what the event delivers.
subscribe(completed, takesTodo)
subscribe(completed, contract)
subscribe(cleared, takesNothing)
subscribe(cleared, takesOptional)
// @ts-expect-error the payload lacks what the action needs
subscribe(completed, takesMore)
// @ts-expect-error an event that carries nothing, to an action that needs input
subscribe(cleared, takesTodo)
// @ts-expect-error a contract whose input the payload does not satisfy
subscribe(completed, numericContract)
// Each runner with its own options, as `schedule` takes them.
subscribe(completed, takesTodo, { runner: 'background', attempts: 3 })
// @ts-expect-error a runner the app does not declare
subscribe(completed, takesTodo, { runner: 'nightly' })
// @ts-expect-error the key is derived from the emitting request
subscribe(completed, takesTodo, { key: 'k' })

definePlugin({
  id: 'todos',
  events: { completed, cleared },
  actions: (action) => ({
    complete: action({
      execute: async (_input, ctx) => {
        await ctx.event.emit(completed, { todoId: 't1' })
        await ctx.event.emit(cleared)

        // @ts-expect-error a payload the event's schema does not take
        await ctx.event.emit(completed, { todoId: 1 })
        // @ts-expect-error an event that carries something needs it
        await ctx.event.emit(completed)
        // @ts-expect-error an event that carries nothing takes nothing
        await ctx.event.emit(cleared, { todoId: 't1' })
      },
    }),
  }),
  // The registries are typed: this plugin's own events and actions by name.
  on: (plugin) => [subscribe(plugin.events.completed, takesTodo)],
})

// From outside an action: the same payload types, and a principal to run as.
declare const runtime: Runtime
const principal = { orgId: 'acme' }
void runtime.emit(completed, { todoId: 't1' }, { principal, key: 'evt_1' })
void runtime.emit(cleared, undefined, { principal })
// @ts-expect-error a payload the event's schema does not take
void runtime.emit(completed, { todoId: 1 }, { principal })
// @ts-expect-error who the reactions run as is not optional
void runtime.emit(completed, { todoId: 't1' }, {})

// An event typed only as `EventBuilder`, as `App.events` holds them, takes
// whatever its schema checks at run time.
declare const looked: EventBuilder
declare const body: unknown
declare const emitter: EventFacility
void runtime.emit(looked, body, { principal })
void emitter.emit(looked, body)
// An event whose payload may be nothing can be emitted without one.
const maybe = defineEvent({ payload: z.object({ todoId: z.string() }).optional() })
void emitter.emit(maybe)
