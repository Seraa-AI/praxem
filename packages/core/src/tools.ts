import type { StandardSchemaV1 } from './schema'
import type { ActionEffect } from './action'
import type { Principal } from './context'
import type { Surface } from './guard'

/**
 * One action, described for a model.
 *
 * Deliberately **format-neutral**: `input` and `output` are the action's own
 * Standard Schema values, not JSON Schema. Vercel AI SDK and Mastra both take
 * schema objects and convert internally, so emitting JSON Schema here would
 * force a lossy conversion on every caller and pick a winner between formats
 * Praxem has no stake in.
 *
 * An adapter is then a `.map()`:
 *
 * ```ts
 * Object.fromEntries(
 *   (await runtime.tools({ principal, thread })).map((t) => [
 *     t.name,
 *     tool({ description: t.describe, inputSchema: t.input, execute: t.call }),
 *   ]),
 * )
 * ```
 *
 * `call` is the important part: it goes through `runtime.invoke`, so a model
 * calling an action gets the same validation, middleware, commit boundary,
 * idempotency and projection as a button click. There is no second execution
 * path for agents to drift down.
 */
export interface ToolDescriptor {
  /** The action id — `todos.create`. */
  id: string
  /**
   * The id in a form every vendor accepts.
   *
   * Most tool-calling APIs constrain names to `[a-zA-Z0-9_-]`, so the dot that
   * makes Praxem's ids readable is not portable. Mapping it once here beats every
   * adapter inventing its own scheme and disagreeing about how to map back.
   */
  name: string
  describe: string | undefined
  effect: ActionEffect
  input: StandardSchemaV1 | undefined
  output: StandardSchemaV1 | undefined
  /**
   * Invoke it, as the surface `tools()` was asked for (`'agent'` by default).
   * Same path, same rules, as any other caller.
   */
  call: (input: unknown, options?: ToolCallOptions) => Promise<unknown>
}

export interface ToolCallOptions {
  /**
   * Names the intent, as `InvokeOptions.requestKey` does: a caller that retries
   * — an MCP client whose response was lost — gets the first outcome back
   * instead of a second write.
   */
  requestKey?: string
  signal?: AbortSignal
}

export interface ToolsOptions {
  principal: Principal
  /**
   * Who will call the tools. `'agent'`, the default, is a model inside the
   * app; `'mcp'` is a client outside it, through `@praxem/mcp`. Decides which
   * actions are offered — an action's `surfaces` and its guards are asked as
   * this surface — and is the surface every call runs as.
   */
  surface?: Extract<Surface, 'agent' | 'mcp'>
  /** Bind calls to a thread so their parts land in the conversation. */
  thread?: { threadId: string; messageId: string }
  /**
   * Narrow what the model may reach, after the guards have.
   *
   * The guards already removed every action this principal may not call as an
   * agent; this is for narrowing further by task, not for authorization.
   *
   * Every action being callable by default would make "add an action" mean
   * "widen what an agent can do", which is not a decision a plugin author is
   * making at the time.
   */
  filter?: (descriptor: Omit<ToolDescriptor, 'call'>) => boolean
}

/** Vendor-safe tool name for an action id, and back again. */
export function toolNameOf(actionId: string): string {
  return actionId.replace(/\./g, '__')
}

export function actionIdOf(toolName: string): string {
  return toolName.replace(/__/g, '.')
}
