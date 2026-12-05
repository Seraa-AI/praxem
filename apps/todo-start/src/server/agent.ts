import { anthropic } from '@ai-sdk/anthropic'
import { stepCountIs, streamText, tool, type ModelMessage, type ToolSet } from 'ai'
import {
  createContextProvider,
  textStream,
  type TextChunk,
  type ToolDescriptor,
} from '@praxem/core'
import { z } from 'zod'
import type { TodoAgent, TodoAgentContext } from '../todos/agent'
import type { todoParts } from '../todos/parts'
import type { ThreadWrite } from '@praxem/core'

/**
 * The Vercel AI SDK, wired to Praxem's thread.
 *
 * This is the adapter the thread-protocol note argues for, and the whole of it:
 * a mapping in one direction (Praxem actions -> AI SDK tools) and a mapping back
 * (SDK stream parts -> thread writes). Nothing from the SDK appears in a Praxem
 * type, and swapping it for Mastra means rewriting this file and nothing else.
 *
 * It is a *capability*, injected the way inference is, rather than a handler
 * the host registers. That is what lets the plugin declare who answers a
 * message: the agent is something an action reaches for, not something the
 * process does to a thread.
 */

/** Actions the agent may call. Everything else stays out of reach. */
const AGENT_ACTIONS = new Set([
  'todos.list',
  'todos.get',
  'todos.create',
  'todos.execute',
  'todos.schedule',
  'todos.setDescription',
  'todos.complete',
  'todos.reopen',
  'todos.move',
  'todos.delete',
])

const SYSTEM = `You are the assistant inside a todo application.

You can list, read, create, execute and delete todos by calling the tools
available to you.

A todo can have steps: pass parentId to todos.create to add one under another
todo, and pass parentId to todos.list to read a todo's steps. When someone asks
you to break something down or plan it, create the steps as children rather than
describing them — running the parent then runs each step in order. todos.move regroups an existing
todo; todos.complete ticks one off without running it. Prefer doing the work over describing it: if the user asks
you to add three todos, add them, then say what you added in one sentence.

Executing a todo runs a multi-step task and takes a few seconds; only do it
when asked. If the user wants it run later — "in a minute", "in 30 seconds" —
schedule it instead and tell them when it will run. Deleting is not reversible — if a request is ambiguous about which
todo to delete, ask rather than guess.

Keep replies short. The user can see the todo list changing as you work, so
narrating each step back to them is noise.`

/**
 * The application chooses the agent stack, and this is the whole of that
 * choice. Without a key there is no agent and the plugin says so — every
 * button, action and projection is unaffected, which is the point of the model
 * being a facility rather than a dependency.
 */
export const agent = createContextProvider(() => ({
  agent: process.env.ANTHROPIC_API_KEY ? createClaudeAgent() : createAbsentAgent(),
}))

function createClaudeAgent(): TodoAgent {
  return {
    reply(text: string, ctx: TodoAgentContext) {
      const result = streamText({
        model: anthropic('claude-opus-5'),
        system: SYSTEM,
        messages: [...historyOf(ctx.history), { role: 'user', content: text }],
        tools: toolsFrom(ctx.tools),
        // The agent runs a tool, sees the result, and decides again. Without
        // this it would stop after the first call and never report what it did.
        stopWhen: stepCountIs(8),
        abortSignal: ctx.signal,
      })

      // SDK stream part -> thread write, via the vocabulary Praxem understands.
      // The dropped cases are the point: tool calls already write their own
      // `action` part, because they run through `invoke` with this thread
      // bound, so mapping them again here would render every call twice.
      return textStream<typeof todoParts>(chunksOf(result.fullStream), {
        partId: ctx.partId,
      })
    },
  }
}

/** No key, no agent — and the thread says so instead of completing empty. */
function createAbsentAgent(): TodoAgent {
  return {
    async *reply(): AsyncIterable<ThreadWrite<typeof todoParts>> {
      yield {
        type: 'text',
        delta:
          'No ANTHROPIC_API_KEY is set, so there is no agent to answer. Set one in .env and restart.',
      }
    },
  }
}

/** SDK chunks reduced to the four cases a thread has a use for. */
async function* chunksOf(
  source: AsyncIterable<{ type: string; text?: string; error?: unknown }>,
): AsyncIterable<TextChunk> {
  for await (const part of source) {
    if (part.type === 'text-start') yield { type: 'text-start' }
    else if (part.type === 'text-delta') yield { type: 'text-delta', text: part.text ?? '' }
    else if (part.type === 'text-end') yield { type: 'text-end' }
    else if (part.type === 'error') yield { type: 'error', error: part.error }
  }
}

function historyOf(history: TodoAgentContext['history']): ModelMessage[] {
  return history.map((message) => ({ role: message.role, content: message.text }))
}

/**
 * Praxem action -> AI SDK tool.
 *
 * `descriptor.input` is a Standard Schema, which the SDK accepts directly —
 * this is why `ctx.tools()` deliberately does not emit JSON Schema. And
 * `descriptor.call` goes through `invoke`, so a tool call the model makes is
 * validated, middleware-wrapped, committed and projected exactly like a button
 * press. The projection is what makes the todo list update in the UI while the
 * agent works, with nothing here knowing that happens.
 */
function toolsFrom(descriptors: ToolDescriptor[]): ToolSet {
  return Object.fromEntries(
    descriptors
      .filter((descriptor) => AGENT_ACTIONS.has(descriptor.id))
      .map((descriptor) => [
        descriptor.name,
        tool({
          description: descriptor.describe ?? descriptor.id,
          inputSchema: inputSchemaFor(descriptor),
          execute: async (input: unknown) => descriptor.call(input),
        }),
      ]),
  )
}

/**
 * Present the action's input the way tool-calling APIs require it.
 *
 * Every vendor wants a top-level object schema, and Praxem's actions are not
 * written with that in mind: `todos.list` takes an optional object, which
 * converts to JSON Schema with no `type` and is rejected by the provider —
 * surfacing as `tools.0.custom.input_schema.type: Field required` at call
 * time. Unwrapping the optional says the same thing in a shape the vendor
 * accepts, since an object whose fields are all optional is exactly what
 * "optional object" meant.
 *
 * This belongs in the adapter, not in core: it is a constraint of the format
 * being adapted to, and core stays format-neutral precisely so constraints
 * like this can differ per vendor.
 */
function inputSchemaFor(descriptor: ToolDescriptor) {
  const schema = descriptor.input
  if (!schema) return noInput
  return schema instanceof z.ZodOptional ? schema.unwrap() : schema
}

/**
 * For an action that declares no input.
 *
 * A real schema rather than a hand-rolled Standard Schema stub: the SDK
 * converts these to JSON Schema for the provider, and a stub with no `type`
 * is rejected by the API rather than by the SDK — which surfaces as a
 * confusing `tools.0.custom.input_schema.type: Field required` at call time
 * instead of at build time.
 */
const noInput = z.object({})
