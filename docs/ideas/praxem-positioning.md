# Praxem: The Application Runtime Around AI

> **AI SDKs solve inference. Praxem solves the application around it.**

This may be Praxem's most important differentiator. The mistake would be positioning Praxem as another AI framework competing on model calls, agents, prompts, or provider integrations. Praxem should deliberately refuse to own inference.

## The thesis

Most AI libraries answer:

> How do I call a model?

Praxem answers:

> **How do I build the application around that model call?**

Praxem should own the application concerns currently fragmented and reimplemented in every AI product:

- threads and durable conversation state;
- typed message parts;
- streaming to clients;
- action execution;
- resources and identity;
- realtime subscriptions;
- normalized client state;
- plugin composition;
- human interaction and approvals;
- context propagation;
- framework and server integration;
- reconnect and stream recovery; and
- permissions around AI-accessible work.

Praxem should not own APIs such as:

```text
prompt()
generateText()
streamText()
model("gpt-...")
agent(...)
```

Those belong to whichever AI library the developer prefers.

## Praxem as AI-runtime infrastructure

A plugin can receive whatever inference facility the application chooses.

Using the Vercel AI SDK:

```ts
const ai = createContextProvider(() => ({
  generate: async (...) => generateObject(...),
}));
```

Using TanStack AI:

```ts
const ai = createContextProvider(() => ({
  generate: async (...) => tanstackAI(...),
}));
```

Using Mastra or custom infrastructure:

```ts
const ai = createContextProvider(() => ({
  agent: mastra.getAgent(...),
}));

const ai = createContextProvider(() => ({
  async analyze(document) {
    return internalModelService.analyze(document);
  },
}));
```

Praxem does not need to care which option is used. That is the strength of the boundary.

## Streaming follows the same principle

Praxem should not require model tokens to originate inside Praxem. An external stream can be bridged directly into a thread:

```ts
const result = streamText({ model, prompt })

for await (const delta of result.textStream) {
  ctx.thread.write({
    type: 'text-delta',
    delta,
  })
}
```

Convenience adapters can make common integrations pleasant:

```ts
await ctx.thread.pipe(fromVercelAI(result))
await ctx.thread.pipe(fromTanStackAI(result))
await ctx.thread.pipe(myStream)
```

At the lowest level, Praxem needs only a universal source:

```ts
type StreamSource<T> = AsyncIterable<T>
```

The source of those values is irrelevant.

## Three independent layers

```text
Inference
  Vercel AI SDK · TanStack AI · Mastra
  OpenAI SDK · Anthropic SDK · custom code
                         │
                         ▼
Praxem
  Actions · Threads · Parts · Resources
  Topics · Realtime · Cache · Plugins · Context
                         │
                         ▼
Application framework
  TanStack Start · Next.js · Hono · Remix
  Fastify · custom Node
```

Praxem sits between inference and the application framework. It gives application-level meaning and durability to work initiated by humans, software, workflows, or AI.

## The inconsistency Praxem can solve

Developers building the same product idea—an AI assistant that executes business actions and streams results—commonly produce entirely different architectures:

```text
POST /chat → model → SSE → tool call → database → custom React state

WebSocket → agent runtime → event emitter → Redis → Zustand

Next server action → AI SDK → useChat → arbitrary tool state
```

The AI call itself is increasingly standardized and easy. Everything surrounding it remains messy. That is the problem Praxem can attack.

## The central abstraction is work

Praxem's central abstraction may not be AI at all. It is **work performed inside an AI-capable application**.

```text
Action   = work
Thread   = interaction around work
Resource = things work acts upon
Part     = how work is represented to humans
Topic    = how live state is distributed
Plugin   = a unit of domain capability
Context  = facilities available while work executes
```

AI is merely one possible context facility. A developer might inject `ctx.ai`, `ctx.model`, `ctx.agent`, `ctx.inference`, `ctx.mastra`, or something domain-specific. Praxem does not need to prescribe an `AIContext` interface.

## A durable boundary amid provider churn

If Praxem owns inference, it must continually chase every inference ecosystem. If it owns thread lifecycle, resource synchronization, action execution, typed parts, realtime protocols, and client state, its core concepts remain useful regardless of which model abstraction wins.

## Typed parts, not model tokens

```ts
ctx.thread.write({
  type: 'text',
  delta: 'Hello',
})

ctx.thread.write({
  type: 'todos.progress',
  data: { progress: 0.6 },
})
```

Praxem should not ask which model generated a value. It should ask:

- Which thread does this belong to?
- Which part is changing?
- Who is subscribed?
- How is it persisted?
- How should the client reconcile it?

## Adapters are an ecosystem layer

Optional packages can provide convenience without coupling core to an inference vendor:

```text
@praxem/vercel-ai
@praxem/tanstack-ai
@praxem/mastra
```

```ts
import { pipeTextStream } from "@praxem/vercel-ai";

await pipeTextStream(
  ctx.thread,
  streamText(...),
);
```

The same pattern can adapt Mastra runs, provider SDK streams, or proprietary async iterables.

## Positioning

Short category statement:

> **Praxem is an application runtime for AI-native software.**

Expanded statement:

> **Praxem provides the application primitives around AI: actions, resources, threads, streaming, realtime state, and typed clients. Bring your own model stack.**

The sharpest positioning line remains:

> **AI SDKs solve inference. Praxem solves the application around it.**

## Design invariant

> **Inference is pluggable. Application semantics are not.**

Praxem core must not require OpenAI, Vercel AI SDK, Mastra, LangChain, TanStack AI, or another model stack. The complete Todo application should work with a fake implementation:

```ts
async function fakeAI(prompt: string) {
  return 'done'
}
```

Every other Praxem primitive should remain intact: threads, actions, parts, topics, resources, WebSocket transport, normalized cache, HTTP reads, subscriptions, and plugins.

If this boundary holds, Praxem occupies a distinct and durable layer. Model calls have become easy; building a coherent application around them has not.
