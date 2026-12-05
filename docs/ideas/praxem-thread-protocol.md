# Owning the Thread Protocol

> Praxem defines the frames and the client state machine. Any orchestrator —
> Vercel AI SDK, TanStack AI, Mastra, a raw `fetch` — reaches a thread through an
> adapter, and none of them appears in a Praxem type.

This is the streaming half of "inference is pluggable, application semantics are
not." The alternative — re-export `useChat` and mirror one vendor's chunk union —
makes Praxem a distribution channel for someone else's protocol and hands them the
migration whenever they change it.

Most of this is already built. What follows is what is true, what is missing, and
one measured defect that has to be fixed before any of it carries a real model.

## Already neutral

`ThreadWriter` is the seam and it is already vendor-free:

```ts
pipe(source: AsyncIterable<ThreadWrite<Parts>>): Promise<void>
```

Its own doc comment states the position: _"a Vercel AI SDK stream, a Mastra run
or a hand-rolled generator all reach a thread the same way, and none of them
appear in this type."_ Payloads validate against the part schema before they are
persisted or published. `applyThreadEvent` is a pure reducer with a cursor guard,
so replaying an event already seen is idempotent.

That is the hard part, and it is done.

## Not neutral, and this is where the trap is

The wire format is the easy thing to keep vendor-free. The **message model** is
not, and it is where a naive `useChat` clone would import someone else's
opinions:

| question             | who decides      | Praxem's answer                      |
| -------------------- | ---------------- | ------------------------------------ |
| what is a part?      | Praxem           | `definePart`, schema-validated       |
| what is a message?   | **contested**    | one assistant message per invocation |
| what is a step?      | the orchestrator | should not reach the wire            |
| what is a tool call? | **contested**    | see below — an invocation            |
| what is a turn?      | Praxem           | thread + message lifecycle           |

`start-step` / `finish-step` in the AI SDK's chunk union is the clearest example
of a vendor concept that should not cross into Praxem's protocol. It describes the
shape of _one library's agent loop_. Mastra's loop does not have it, a raw stream
has no steps at all, and a renderer that keys off it breaks the moment the app
switches orchestrator. If step boundaries matter to an application, they are a
plugin part the application defines — not a reserved frame.

## A tool call is an invocation, not a vendor protocol

This is the strongest position available and Praxem already half-implements it.

The AI SDK models a tool call as a _model_ concern: `tool-input-start`,
`tool-input-delta`, `tool-input-available`, `tool-output-available`,
`tool-output-error`, `tool-approval-request`, `tool-output-denied`. Seven frame
types describing how a language model asks for work.

Praxem already has `BuiltinParts.action`:

```ts
action: { actionId: string; callId: string; status: 'running' | 'completed' | 'failed'
          output?: unknown; error?: string }
```

and `runCommand` writes it once and updates it in place, so the client renders
one row transitioning `running → completed` rather than three stacked rows.

**That is the whole thing, and it is better.** A tool call is a model asking
Praxem to invoke an action. Praxem already has an invocation lifecycle, an
idempotency boundary, a commit model and a permission story for exactly that. So
the model's request maps onto the runtime's existing vocabulary instead of
introducing a parallel one.

The consequence is the thesis made visible:

```
human clicks "Complete"   → invoke todos.complete → action part in the thread
agent decides to complete → invoke todos.complete → the same action part
a cron fires              → invoke todos.complete → the same action part
```

One renderer. One audit trail. One permission check. _"The architecture does not
change when AI becomes an actor"_ stops being a slogan and becomes something you
can point at in the UI.

Two things this still needs:

- **Streaming arguments.** A model emits tool input incrementally. Either the
  adapter buffers until the input is complete (simple, adds latency before the
  card appears) or the `action` part gains an optional `input` that fills in.
  Buffering is the right default; a card that appears with a name and a spinner
  is fine, and partial JSON arguments are not information a user can act on.
- **Approval as a part, not a frame.** `tool-approval-request` becomes an
  interaction part on the invocation — which is what `PartCategory: 'interaction'`
  already exists for. It also generalizes: a human approving a mutation the _cron_
  proposed is the same shape, and no vendor protocol covers that.

## The measured defect: text streaming is quadratic

```ts
// runtime.ts — text deltas accumulate server-side, so each event carries a full snapshot
const text = (texts.get(id) ?? '') + delta
return emit(id, 'text', { text })
```

Every delta re-sends the whole accumulated string, and every one is a durable
event in the log:

| response | delta events | bytes on the wire | vs. deltas |
| -------- | ------------ | ----------------- | ---------- |
| 1 KB     | 250          | 126 KB            | 126×       |
| 4 KB     | 1,000        | 2 MB              | 501×       |
| 20 KB    | 5,000        | 50 MB             | 2,501×     |

A single long answer costs 50 MB and 5,000 Redis Stream entries. This is fine for
the Todo spike, where "progress: 0.4" is the only thing that streams, and fatal
the first time a real model writes a document.

**Why it was built this way, and why the reason no longer holds.** A snapshot is
idempotent and order-independent: applying it twice, or out of order, converges.
That matches `applyThreadEvent`'s contract. But the ordering guarantee already
exists — the reducer's first line is `if (state.cursor && cursor <= state.cursor)
return state`, and the log is a cursor-ordered stream. Deltas are safe _given a
cursor_, and Praxem has one. The snapshot is paying quadratic bandwidth for a
guarantee the cursor already provides.

**The fix**, which is also what makes the AI SDK adapter near-identity:

```ts
| { type: 'message.part'; messageId: string; part: MessagePartWire }        // snapshot, unchanged
| { type: 'message.part.delta'; messageId: string; partId: string; delta: string }
```

Snapshots stay the default for every structured part — a progress bar, an action
row, a resource card should keep replacing themselves whole, because that is
genuinely simpler and they are small. Deltas are for append-only text, where the
whole point is that the previous state is a prefix of the next one.

The one case needing care is a client that joins at cursor _N_ without replaying
`0..N`. That is `history-only` resume, where the finished message is read from
durable storage with its text already whole — so it never sees the deltas at all.

## What `useThread` can do that `useChat` cannot

`useChat` has no cache. A resource mentioned in a chat message is a dead snapshot
of whatever it looked like when the model saw it.

Praxem has a normalized entity store, identity topics and automatic projection. So
a `resource` part in a thread can be a **live reference**: render it from the
cache, subscribe to its topic, and it updates when the underlying record changes
— including when something entirely outside the thread changes it.

```
Thread, 10:02   "I've marked the NDA as reviewed."  [NDA · reviewed]
                                                     ▲
                Someone edits the NDA at 10:40 ──────┘  the card updates
```

This is the single most differentiated thing available here and it costs almost
nothing, because `BuiltinParts.resource` is `{ type, id }` — already a
`ResourceRef`, already a cache key, already a topic. The renderer just has to
resolve it through `useResource` instead of treating it as data.

It also makes the thread honest in a way a chat transcript cannot be: the
narrative is a log, but the artifacts it references are current. For a product
where the thread is evidence, "what did it look like then" and "what does it look
like now" are different questions, and this answers the second without pretending
to answer the first.

## What is still missing in the client

`useThread` today returns `{ messages, status, error, send, stop }` — enough to
watch work happen, not enough to be someone's chat surface:

| missing                        | why it matters                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| optimistic user message        | the input clears and nothing appears until the server round-trips                   |
| `transient` parts              | ephemeral status is persisted forever into a durable log                            |
| resume negotiation on the wire | the client cannot tell "tail" from "full replay" from "it is gone"                  |
| per-part status                | `status` is per message; a failed part inside a running message has nowhere to live |
| regenerate                     | needs a message-level identity to replace, which the protocol has                   |
| approval / HITL                | the `interaction` category exists and nothing uses it                               |

`transient` and optimistic send are the two that change what the framework feels
like, and both are small.

## The adapter contract

An adapter is a pure mapper into `AsyncIterable<ThreadWrite>`. Nothing more:

```ts
await ctx.thread.pipe(fromVercelAI(streamText({ model, prompt })))
await ctx.thread.pipe(fromMastra(run))
await ctx.thread.pipe(myOwnGenerator())
```

For the AI SDK the mapping is mostly mechanical:

| their chunk                      | Praxem                                  |
| -------------------------------- | --------------------------------------- |
| `text-delta`                     | `message.part.delta`                    |
| `text-start` / `text-end`        | part open/close, or dropped             |
| `reasoning-*`                    | a reserved `reasoning` part             |
| `tool-input-available`           | buffered → `action` part, `running`     |
| `tool-output-available`          | same part id, `completed`               |
| `tool-output-error`              | same part id, `failed`                  |
| `tool-approval-request`          | an `interaction` part on the invocation |
| `data-<name>`                    | the plugin part of that name            |
| `start-step` / `finish-step`     | **dropped** — a vendor loop detail      |
| `source-url` / `source-document` | a reserved `citation` part              |

The dropped rows are the point. An adapter that maps everything one-to-one is not
an adapter, it is a re-export — and it would drag `start-step` into a protocol
that has no idea what a step is.

## The durable log is one mechanism with four consumers

`ThreadStore` is already "a durable, ordered event log, backed by a Redis Stream
in the Redis adapter" with `append` and `readFrom(cursor)`. Four things need
exactly that, and building it once is the difference between a framework and a
pile of features:

1. **Threads** — replay after reconnect.
2. **Background runners** — an invocation's log survives the worker that wrote it.
3. **The projection outbox** — the missing piece behind _"before commit retry
   work, after commit retry projection"_, which the scoreboard currently marks
   wrong.
4. **Idempotency receipts** — a retried invocation replays its recorded outcome
   instead of re-executing.

The production system studied in the [streaming lessons](./praxem-streaming-lessons.md)
adds the parts a real implementation needs and Praxem's interface does not yet
express: a `seq → stream-id` cursor hash so resume is a lookup rather than a
scan, a leased active pointer with a heartbeat so a dead worker's turn can be
reclaimed without racing a live one, compare-and-set acquisition, and a grace
window so in-flight resumers can drain after a turn ends.

## The risks, stated plainly

**Owning a protocol means owning its migration.** Today a chunk-shape change in
the AI SDK is an adapter edit. That is the trade being made deliberately, and it
is the right one — but only if the adapter stays a mapping. The moment Praxem's
frames start looking like a rename of someone else's, it has taken the cost
without the benefit.

**A persisted log needs schema versioning.** The registry note already raises
this: a suspended approval that a deploy makes unreplayable is a bug in a todo
app and an evidentiary hole in a legal one. Deltas make it slightly sharper,
because a text part is now reconstructed from a sequence rather than read whole.

**Message-model neutrality is a claim that needs a second orchestrator to
verify.** Everything above is reasoned from one adapter against one SDK. Writing
`fromMastra` — even badly, even as a spike — is what turns "vendor-neutral" from
an intention into a tested property, and it is the same argument as needing a
second plugin.

## Order

1. **`message.part.delta`.** Measured, quadratic, blocks any real model. Do it first.
2. **`transient` on parts.** One field; stops the log filling with spinners.
3. **Live `resource` parts through the cache.** The differentiator, and nearly free.
4. **Optimistic send + per-part status.** What makes `useThread` usable as a chat surface.
5. **Resume negotiation on the wire.** Before the Redis backplane, so the backplane implements a decided contract.
6. **`fromVercelAI`, then `fromMastra`.** The second one is the test.
7. **Approval as an `interaction` part.** Where HITL and the legal app's sign-off both land.
