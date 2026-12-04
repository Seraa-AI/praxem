import { definePlugin } from '@praxem/core'
import { z } from 'zod'

/**
 * A deliberately small second plugin, here for two reasons.
 *
 * It is the plugin an app-wide "you must be signed in" rule cannot be applied
 * to — you cannot require a session in order to create one — which is what
 * `unless()` exists for in `server/app.ts`.
 *
 * It is also the second plugin in the app at all, which is what exercises
 * namespace merging, cross-plugin dispatch and the `AppActions` intersection.
 * Those had no coverage while `todos` was the only plugin in the graph.
 *
 * Real authentication is a host concern (session binding, cookies, a provider);
 * this only reports who the runtime already resolved, so the middleware pattern
 * can be demonstrated without pretending to be an auth system.
 */
export const sessionPlugin = definePlugin({
  id: 'session',

  actions: (action) => ({
    whoami: action({
      describe: 'Report the current principal. Reachable without a session.',
      effect: 'read',
      output: z.object({
        orgId: z.string(),
        userId: z.string().optional(),
        authenticated: z.boolean(),
      }),
      execute: (_input, ctx) => ({
        orgId: ctx.principal.orgId,
        ...(ctx.principal.userId ? { userId: ctx.principal.userId } : {}),
        authenticated: Boolean(ctx.principal.userId),
      }),
    }),
  }),
})
