import type { ThreadWrite, ToolDescriptor, TranscriptMessage } from '@praxem/core'
import type { todoParts } from './parts'

/**
 * What the plugin needs from an agent, and nothing about which one.
 *
 * The mirror of `TodoInference`: the plugin declares a shape, the application
 * supplies something that satisfies it, and Praxem never learns what. Vercel AI
 * SDK, Mastra, an internal service or a fake are all the same to this file.
 */
export interface TodoAgent {
  reply(text: string, context: TodoAgentContext): AsyncIterable<ThreadWrite<typeof todoParts>>
}

export interface TodoAgentContext {
  /** What the app's actions look like to a model, already bound to this turn. */
  tools: ToolDescriptor[]
  /** What was said before now, from the durable log. */
  history: TranscriptMessage[]
  signal: AbortSignal
  /** Reserve a part id, so a run of deltas appends instead of piling up. */
  partId: () => string
}
