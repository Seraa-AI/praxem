import { defineApp, type Middleware } from '@noda/core'
import { createTodosPlugin } from '../todos/plugin'
import { fakeInference } from './inference'

/**
 * Every mutation, in order, with what it cost. Illustrative but not throwaway:
 * this is the shape an audit trail takes, and doing it as middleware means no
 * action has to remember to record itself.
 *
 * On the app rather than the runtime because it is a property of this
 * application — it should hold in a worker and a test harness too, not only in
 * whichever process happens to serve HTTP.
 */
const auditMutations: Middleware = async (ctx, next) => {
  if (ctx.invocation.effect === 'read') return next()

  const startedAt = Date.now()
  try {
    const result = await next()
    console.info(
      `[audit] ${ctx.invocation.id} by ${ctx.principal.userId} (${Date.now() - startedAt}ms)`,
    )
    return result
  } catch (error) {
    console.warn(
      `[audit] ${ctx.invocation.id} by ${ctx.principal.userId} FAILED: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    throw error
  }
}

/**
 * The app graph. `typeof app` is the single source the client infers actions,
 * resources and parts from — no parallel client declaration (idea doc §5).
 */
export const app = defineApp({
  plugins: [createTodosPlugin({ inference: fakeInference })],
  middleware: [auditMutations],
})

export type TodoApp = typeof app
