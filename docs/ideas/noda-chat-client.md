# A chat client that belongs to the application

Status: research note, not a decision.

The proposal: **borrow the internals of the AI SDK's chat client and build
Noda's own**, rather than depending on it. Same rules — a thin transport seam, a
part lifecycle keyed by id, a store outside React, an agentic loop the client
half of — plus the thing the SDK's model cannot express: a thread that is
reactive with the rest of the application.

This note is what reading both sides turned up: which internals are worth
copying, which Noda already has, which of the reference system's costs are
avoidable because we own both ends of the protocol, and two defects the
comparison surfaced in Noda itself.

## Why build rather than depend

The SDK's contract is genuinely good, and the temptation to take it whole is
real. Three reasons not to.

**Its message type would become our state model.** `UIMessage[]` is a
transcript: a resource mentioned in it is a dead snapshot of whatever the model
saw. Noda's differentiator is that a resource part is a cache key and a topic —
render it from the normalized store and it updates when the record changes,
including from a mutation nothing in the thread caused. Adopting `UIMessage` as
the client's state gives that up on day one. Adopting it as a _view_ keeps two
part models in the same client, which is worse.

**Vendor-neutrality is the product.** `@noda/react` taking `@ai-sdk/react` makes
the SDK a dependency of every Noda UI, and its message model the thing Noda's
thread events are converted into. The whole positioning is that Noda owns the
application around inference and never imports a model stack.

**We would inherit constraints we do not have.** Most of the reference system's
client complexity exists because a stateless contract is stretched over a
stateful connection. We do not have to stretch anything.

The honest cost of building: the tool-call lifecycle and approval states are
real work the SDK has already done, and no ecosystem renderer will drop into a
Noda thread. Both are acceptable; neither is free.

## What the internals actually are

Stripped of the SDK's naming, the design is six mechanisms.

| Mechanism                      | What it does                                                           | Noda today                                          |
| ------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------- |
| Store outside React            | One `Chat` owns state; components subscribe via `useSyncExternalStore` | Have it — `Client.thread(id)`, `useThread`          |
| Two-method transport           | `sendMessages` / `reconnectToStream` returning a chunk stream          | Have the equivalent, better: cursor + 4-mode resume |
| Parts keyed by id              | Deltas coalesce; structured parts replace in place                     | Have it — `applyThreadEvent`                        |
| Explicit status                | `ready` / `submitted` / `streaming` / `error`                          | **Inferred**, not told — see below                  |
| Auto-continue                  | Re-submit when the turn ended in tool calls or approvals               | Missing                                             |
| Side-effect hook on data parts | `onData` — hydrate stores, open overlays, refetch                      | Missing as a hook; projections cover much of it     |

Plus two smaller ones worth taking: render throttling (`experimental_throttle`
coalesces subscriber renders — Noda re-renders per event, fine for a progress
bar and wrong for token streaming), and an outbound queue that permits one
in-flight message per thread and refuses to advance while a tool sits waiting on
approval.

So most of the shape is already here. What is missing is the part of the
lifecycle that has states rather than content.

## The status field is the one to fix first

`useThread` computes status from the last message:

```ts
// packages/react/src/hooks.ts:265
const status: ThreadStatus =
  last?.status === 'streaming' ? 'running' : last?.status === 'failed' ? 'error' : 'idle'
```

That is the same move that costs the reference system ~700 lines. Its recovery
hook — a ten-state phase enum, an attempt tracker, and resume timers — exists
because `reconnectToStream(chatId)` cannot say _from where_, so the client infers
turn state from stream liveness and error timing, then races its own socket's
reconnect. Hence polling every 50ms for up to 8s to learn whether a dead stream
closed cleanly or failed.

Noda already avoids half of that: `topic.join` carries a cursor, `selectResume`
returns one of four modes, and `topic.ready` reports which one happened, so the
client is told whether to append, rebuild, or reload. But the _turn_ is still
inferred. A thread whose last message is `completed` reads as idle even when the
server is mid-turn on a message this client has not seen yet.

The server knows. It should say so. A thread status — idle, running, waiting on
input, failed — carried on `topic.ready` and updated as it changes, is the single
change that keeps a recovery state machine from ever being needed. Everything
that hook infers, a server that owns its own protocol can simply state.

## The reason to build it: the thread is not an island

This is the part worth being ambitious about, and it already half works.

A tool call in a Noda thread is an invocation. It goes through `runtime.invoke`,
so it is validated, wrapped in middleware, committed at a boundary, and its
ChangeSet is projected to every subscriber. The observable consequence, verified
in two browser windows: ask the assistant to add a todo, and **the todo list
updates in a window that is not watching the thread at all.**

No chat client built on a transcript model can do that, because its message is a
record of what was said rather than a reference to what exists. In Noda the same
projection reaches the thread, the list, a detail page, and a second user's
screen, and the thread is simply one more producer of it.

The client-side consequences worth designing for:

- **A resource part renders from the cache and stays current.** `{ type, id }` is
  already a cache key and a topic. A part that says "the NDA" should resolve
  through `useResource`, not hold a copy.
- **A tool call's effects are visible before its output part arrives**, because
  the projection does not wait for the turn to finish.
- **A collection invalidation from a tool call refetches the list**, so "add
  three todos" reorders a table the thread never mentions.
- **Two threads about the same resource agree**, because neither owns it.

That is the added benefit the proposal is after, and it is not a feature to
bolt on — it is what falls out of parts being typed references into a store the
rest of the application already reads.

## Rules to keep from the reference server bridge

These transfer whole, and Noda already holds most of them:

- **The stream is not the history.** Live chunks over the socket; history as an
  authorized snapshot on join. Never reconstruct history by replaying the stream.
  Noda enforces this in `Session.performJoin`, now with an access check in front.
- **The turn outlives its socket.** Disconnect is not cancel. This one decision
  is what makes tab-close, refresh and multi-device work.
- **Persistence hangs off the turn completing**, not off anyone watching. Already
  true here: events append to the log as they are written.
- **Monotonic sequence plus a cursor index**, so offset resume is a lookup rather
  than a scan.
- **The resume policy is a pure function**, testable without infrastructure —
  `selectResume` already is.

## Two defects the comparison found in Noda

Both are invisible today and become real with the change `TODO.md` calls the one
that makes the runtime multi-process.

**Cancellation does not cross processes.** `ThreadRuntime` keeps its turns in a
process-local `Map` (`packages/core/src/thread-runtime.ts:37`) and `stop()`
aborts a controller found in it. The reference system documents the same hole in
its own abort registry. Today the BullMQ worker shares the web process, so it
works. Move the worker out and `thread.stop` lands on the web instance while the
turn runs on the worker: stop silently stops nothing. Cancellation has to be a
message on the backplane, delivered to whichever process holds the turn.

**Nothing serialises turns across processes.** Turns are ordered per thread by an
in-process promise chain. Two processes have two chains, so one thread can run
two turns at once and interleave a transcript nobody said — the exact failure
`e034c26` fixed within a process. The reference system takes a lease keyed by
thread with a heartbeat and a stale-takeover rule, using a compare-and-set script
rather than read-then-write, because read-then-delete-then-set lets a second
worker's stale delete wipe the first's fresh marker and both proceed. That
reasoning transfers exactly.

Both belong with the Redis backplane, not after it.

## What not to copy

**The recovery hook.** Excellent work for the constraint it is under, and the
constraint is one we do not share. Model turn state explicitly instead.

**Three identities.** The reference design carries `threadId`, `turnId` and
`requestId`, and warns that collapsing any two breaks resume. Noda needs two.
`requestId` exists there because one socket multiplexes N request/response
streams and a routing table maps a stream id to a controller — and a _miss_ in
that table is repurposed as the discovery mechanism for "someone else started a
turn here." Noda multiplexes by topic: everyone in `thread/<id>` receives the
turn because they subscribed, so there is nothing to miss and nothing to
discover. `threadId` scopes membership and persistence; the assistant `messageId`
is the durable execution identity `turnId` exists to be.

**Scattered timing constants.** An 8s resume timeout, an 8s waiting threshold, a
5s abort confirmation, a 100ms tail poll, a 50ms defer poll, across three files.
If Noda acquires timing constants they belong in one place with the reasoning
attached, as `invocationLeaseMs` already does.

## Order

1. **Turn status as a server-stated fact**, on `topic.ready` and on change. Small,
   and it is what removes the need for everything the recovery hook does.
2. **A part lifecycle with states, not just content** — an `action` part already
   carries `running` / `completed`; extend it to the states a tool call actually
   has, including one that outlives its turn: awaiting approval. This is where
   `PartCategory: 'interaction'` finally gets used, and where a human approving
   what a cron proposed is the same shape as a human approving what a model
   proposed.
3. **Auto-continue**, as a declared policy rather than a client callback. The
   thread definition already declares which action answers a message; whether a
   turn that ended in an approval response continues automatically belongs beside
   it, on the server, where it can be enforced rather than requested.
4. **Render throttling and an outbound queue** in `@noda/react`. Mechanical.
5. **Resource parts resolve through the cache** in the default renderer, so the
   reactive thread is what an app gets by default rather than something it has
   to wire.

Steps 1 and 2 are the ones that change the protocol; the rest are client work
that does not.
