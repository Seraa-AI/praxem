import type { Action } from './action'
import type { Principal } from './context'
import type { InvocationMeta } from './middleware'
import type { AnyPlugin } from './plugin'

/**
 * Who is pressing the button: a person through an interface, a model through
 * a tool call, or an outside agent through the app's MCP server.
 *
 * Carried on every invocation so a rule can tell them apart — an action a
 * person may take after reading a confirmation is not automatically one a
 * model may take on its own. `tools()` and `ctx.tools()` invoke as `'agent'`
 * unless asked for another surface; everything else defaults to `'ui'`, and a
 * nested invocation inherits the surface of the one that made it, so an agent
 * cannot launder a call through an action that was itself called as a tool.
 *
 * `'mcp'` is a client outside the app — Claude, Cursor — acting through
 * `@praxem/mcp` for the person who connected it. It is not `'agent'`: a guard
 * written `surface === 'agent'` does not cover it, and an action is reachable
 * from it only when its `surfaces` list it.
 */
export type Surface = 'ui' | 'agent' | 'mcp'

export interface GuardContext {
  principal: Principal
  invocation: InvocationMeta
  /** The action being asked about. Absent for a discovery read. */
  action: Action | undefined
  /** The plugin that declared it, so a guard can read the plugin's extensions. */
  plugin: AnyPlugin
}

/**
 * May this caller reach this action at all?
 *
 * A predicate, not a wrapper, and that is the point of having both. Middleware
 * runs around the work and so can only answer once there is work — after the
 * input is parsed, the facilities composed, the request key claimed. A guard
 * sees only who is asking and what they are asking for, which is what lets the
 * same rule answer three questions:
 *
 *  - `invoke`: refused before the input is validated or a request key claimed,
 *    so a caller who may not act learns nothing about what the input should
 *    have been, and leaves no claim behind.
 *  - `can`: asked ahead of time, so an interface can hide a button rather than
 *    show one that fails.
 *  - `tools`, `manifest`, `projectExtensions`: what a caller is told exists is
 *    filtered by the rule that decides whether they may call it, so discovery
 *    and execution cannot disagree.
 *
 * ```ts
 * const requiresSeat: Guard = ({ principal }) => principal.userId !== undefined
 * const uiOnly: Guard = ({ invocation }) => invocation.surface === 'ui'
 * ```
 *
 * Return `false` to refuse with a generic `forbidden`. Throw a `RuntimeError`
 * to refuse with a message of your own; `can` reads a thrown `forbidden` or
 * `unauthorized` as `false`. Anything else a guard throws is a fault, not a
 * refusal, and propagates — a guard whose database is down must not quietly
 * read as "nobody may do anything", or as "everybody may".
 *
 * Rules that need the parsed input — "only an admin of the organization this
 * input names" — need the input validated first, and so belong in middleware.
 */
export type Guard = (ctx: GuardContext) => boolean | Promise<boolean>
