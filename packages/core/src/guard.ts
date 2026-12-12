import type { Action } from './action'
import type { Principal } from './context'
import type { InvocationMeta } from './middleware'
import type { AnyPlugin } from './plugin'
import type { Resource } from './resource'
import type { CollectionRef } from './topics'

/**
 * Who is pressing the button: a person through an interface, or a model
 * through a tool call.
 *
 * Carried on every invocation so a rule can tell them apart — an action a
 * person may take after reading a confirmation is not automatically one a
 * model may take on its own. `tools()` and `ctx.tools()` invoke as `'agent'`;
 * everything else defaults to `'ui'`, and a nested invocation inherits the
 * surface of the one that made it, so an agent cannot launder a call through
 * an action that was itself called as a tool.
 */
export type Surface = 'ui' | 'agent'

export interface GuardContext {
  principal: Principal
  invocation: InvocationMeta
  /** The action being asked about. Absent for a discovery read. */
  action: Action | undefined
  /** The plugin that declared it, so a guard can read the plugin's extensions. */
  plugin: AnyPlugin
  /**
   * The resource a discovery read targets: a `list`, a `resolve`, or a watch
   * of one of its records or lists. Absent for an action. With it a rule can
   * be declared per resource, as an extension a guard reads, rather than per
   * plugin: a plugin whose notes are open to parties need not open its
   * participants with them.
   */
  resource?: Resource
  /**
   * The list a watch targets: a name a resource claims through
   * `collections.owns` (`filed:42`), or `note.list`, the type's own list,
   * which watching the type's changes names too. `key` is the topic's key,
   * when it has one. Absent for anything but a watch of a list, so a guard
   * that refuses every list watch also refuses a type's change feed.
   */
  collection?: CollectionRef
}

/**
 * May this caller reach this action at all, or make this discovery read (a
 * `list`, a `resolve`, a watch)?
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
