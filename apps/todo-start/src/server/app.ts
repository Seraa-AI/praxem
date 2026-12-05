// Before anything reads `process.env` — see the file for why this is an
// import for effect rather than a call.
import './env'
import { defineApp, scope, type Middleware } from '@praxem/core'
import { RuntimeError } from '@praxem/core'
import { sessionPlugin } from '../session/plugin'
import { createTodosPlugin } from '../todos/plugin'
import {
  calendarPlugin,
  integrationsPlugin,
  knowledgePlugin,
  legacyCrmPlugin,
} from '../integrations/plugins'
import {
  approvals,
  connectionTable,
  eventMirror,
  fakeGoogle,
  pendingConnections,
} from '../integrations/services'
import { agent } from './agent'
import { inference } from './inference'
import { principalFor } from './principal'
import { background } from './jobs'
import { db } from './db'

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
    // No ids repeated: `ctx.log` is already bound to the invocation, the action,
    // the plugin and the principal. What this line adds is the duration and the
    // fact that it was a mutation.
    ctx.log.info('audit.mutation', 'A mutation completed.', {
      effect: ctx.invocation.effect,
      durationMs: Date.now() - startedAt,
    })
    return result
  } catch (error) {
    ctx.log.warn('audit.mutation-failed', 'A mutation failed.', {
      error,
      effect: ctx.invocation.effect,
      durationMs: Date.now() - startedAt,
    })
    throw error
  }
}

/**
 * The app graph. `typeof app` is the single source the client infers actions,
 * resources and parts from — no parallel client declaration (idea doc §5).
 */
/**
 * The rule every plugin should be behind — except the one that would have to be
 * reachable in order to sign in.
 */
const requireSession: Middleware = async (ctx, next) => {
  if (!ctx.principal.userId) {
    throw new RuntimeError('unauthorized', `${ctx.invocation.id} requires a session`)
  }
  return next()
}

export const app = defineApp({
  plugins: [
    sessionPlugin,
    createTodosPlugin({ inference, agent }),
    // Seraa's integrations, shaped as Seraa declares them. In memory: they are
    // here to hold Praxem to Seraa's contract, and their tests are the point.
    integrationsPlugin,
    calendarPlugin,
    knowledgePlugin,
    legacyCrmPlugin,
  ],

  // The long-lived things this application opens. The Todo store holds the
  // client but does not own its lifetime: the pool opens once here and closes
  // once, and a store factory called per invocation reaches it through `db()`.
  services: {
    db,
    connections: connectionTable,
    google: fakeGoogle,
    mirror: eventMirror,
    pending: pendingConnections,
    approvals,
  },

  // How a request becomes an identity, declared where the rules that read it
  // are. Every deployment of this app resolves it the same way; only a test
  // harness has reason to substitute one.
  principal: principalFor,

  // Where scheduled work goes, keyed by execution class. One today; a
  // `durable: temporalRunner(...)` would sit beside it and need a
  // `defaultRunner` to say which carries work that did not ask.
  //
  // Whether *this* process takes work off any of them is the entry point's
  // choice, and appears nowhere in this file.
  runners: { background },

  middleware: [
    auditMutations,
    // Everything needs a session except the plugin you would need one to reach.
    // Written as an exemption rather than an opt-in, so a plugin added next
    // month arrives protected and this line stays the answer to "what is
    // reachable without a session?"
    scope(requireSession, { except: [sessionPlugin] }),
  ],
})

export type TodoApp = typeof app
