import { anthropic } from '@ai-sdk/anthropic'
import { stepCountIs, streamText, tool, type ModelMessage, type ToolSet } from 'ai'
import type { ThreadMessageContext, ToolDescriptor } from '@noda/core'
import { z } from 'zod'
import { getNoda } from './runtime'

/**
 * The Vercel AI SDK, wired to Noda's thread.
 *
 * This is the adapter the thread-protocol note argues for, and the whole of it:
 * a mapping in one direction (Noda actions -> AI SDK tools) and a mapping back
 * (SDK stream parts -> thread writes). Nothing from the SDK appears in a Noda
 * type, and swapping it for Mastra means rewriting this file and nothing else.
 *
 * The two mappings are where the design gets tested, so they are worth reading
 * as a pair rather than as plumbing.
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
 * Noda action -> AI SDK tool.
 *
 * `descriptor.input` is a Standard Schema, which the SDK accepts directly —
 * this is why `runtime.tools()` deliberately does not emit JSON Schema. And
 * `descriptor.call` goes through `runtime.invoke`, so a tool call the model
 * makes is validated, middleware-wrapped, committed and projected exactly like
 * a button press. The projection is what makes the todo list update in the UI
 * while the agent works, with nothing here knowing that happens.
 */
function toolsFrom(descriptors: ToolDescriptor[]): ToolSet {
  return Object.fromEntries(
    descriptors.map((descriptor) => [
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
 * Every vendor wants a top-level object schema, and Noda's actions are not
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

export async function runAgent(context: ThreadMessageContext): Promise<void> {
  const { runtime } = getNoda()

  const descriptors = runtime.tools({
    principal: context.principal,
    // Tool calls belong to this assistant message, so their `action` parts land
    // in the thread the user is watching rather than nowhere.
    thread: { threadId: context.threadId, messageId: context.messageId },
    filter: (descriptor) => AGENT_ACTIONS.has(descriptor.id),
  })

  const history = await recentHistory(context.threadId, context.messageId)

  const result = streamText({
    model: anthropic('claude-opus-5'),
    system: SYSTEM,
    messages: [...history, { role: 'user', content: context.text }],
    tools: toolsFrom(descriptors),
    // The agent runs a tool, sees the result, and decides again. Without this it
    // would stop after the first call and never report what it did.
    stopWhen: stepCountIs(8),
    abortSignal: context.signal,
  })

  // SDK stream part -> thread write. The dropped cases are the point: a
  // `start-step` describes the shape of one library's agent loop, and putting it
  // on the wire would teach Noda's protocol a concept it has no use for.
  let textPartId: string | undefined

  for await (const part of result.fullStream) {
    switch (part.type) {
      case 'text-start':
        textPartId = context.thread.partId()
        break

      case 'text-delta':
        // Appends, not snapshots — the same reason `writer.text` exists.
        await context.thread.text(part.text, { id: textPartId ?? context.thread.partId() })
        break

      case 'error':
        throw part.error instanceof Error ? part.error : new Error(String(part.error))

      // Tool calls already write their own `action` part, because they run
      // through `invoke` with this thread bound. Mapping them again here would
      // render every call twice.
      default:
        break
    }
  }
}

/**
 * The last few turns, as the SDK's message shape.
 *
 * Read from the durable log rather than trusted from the client: the socket is
 * not the database, and a client that sends its own history can rewrite what
 * the model believes was said.
 */
async function recentHistory(threadId: string, exclude: string): Promise<ModelMessage[]> {
  const { runtime } = getNoda()
  const entries = await runtime.threadStore.readFrom(threadId)

  const messages = new Map<string, { role: 'user' | 'assistant'; text: string }>()

  for (const { event } of entries) {
    if (event.type === 'message.started' && event.messageId !== exclude) {
      messages.set(event.messageId, {
        role: event.role === 'user' ? 'user' : 'assistant',
        text: '',
      })
    }
    if (event.type === 'message.part') {
      const message = messages.get(event.messageId)
      const data = event.part.data
      if (message && event.part.name === 'text' && isText(data)) message.text += data.text
    }
    if (event.type === 'message.part.delta') {
      const message = messages.get(event.messageId)
      if (message) message.text += event.delta
    }
  }

  return [...messages.values()]
    .filter((message) => message.text.trim().length > 0)
    .slice(-10)
    .map((message) => ({ role: message.role, content: message.text }))
}

function isText(data: unknown): data is { text: string } {
  return typeof data === 'object' && data !== null && typeof (data as any).text === 'string'
}
