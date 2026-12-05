# Streaming Lessons From a Production Turn Runtime

What the legal app's chat runtime and the Vercel AI SDK already know about
streaming work to a client, and what Praxem should take from each.

Praxem's spike proved reconnect-and-replay works. The system below has been
carrying real turns, which means its shape is mostly a record of things that
went wrong once. Read it as a list of failure modes with fixes attached.

## The whole transport seam is two methods

The AI SDK's `ChatTransport` is the entire extension point:

```ts
sendMessages(options): Promise<ReadableStream<UIMessageChunk>>
reconnectToStream(options): Promise<ReadableStream<UIMessageChunk> | null>
```

That is all. Message state, part assembly, reconciliation, status, regeneration
and rendering stay with the SDK. Swapping HTTP for a WebSocket is a 128-line
class, and its own comment is the point: _"the transport is intentionally thin —
all agent logic lives server-side, the same path the HTTP transport hits."_

**For Praxem:** its realtime boundary should be a _stream factory_, not a socket
interface. If `RealtimeTransport` ever grows a method that is not "give me an
ordered stream of frames" or "tell me when you reconnected", the abstraction has
started leaking. The prize is that a Praxem app can be moved from WS to SSE to
long-poll by writing one small class, and nothing above it notices.

A second, easily missed decision: the client sends **only the newest message**,
never the thread. The server loads canonical history from its own store. Same
instinct as Praxem's "HTTP reconstructs truth" — the socket is not the database,
and it is not the request body either.

## Chunks are a lifecycle keyed by an id, not a blob

Every streamed thing follows `start(id) → delta(id)* → end(id)`:

```
text-start / text-delta / text-end                         id
reasoning-start / reasoning-delta / reasoning-end           id
tool-input-start / tool-input-delta / tool-input-available  toolCallId
tool-output-available / tool-output-error                   toolCallId
data-<name>                                                 id?, transient?
start / finish / abort, start-step / finish-step            envelope
```

Three properties are doing real work, and Praxem has one of them:

| property                   | meaning                                                | Praxem today                  |
| -------------------------- | ------------------------------------------------------ | ----------------------------- |
| `id` present               | reconcile in place — later writes **replace** the part | has it (`{ id: progressId }`) |
| `id` absent                | append a new part                                      | has it                        |
| `transient: true`          | stream it, never persist it                            | **missing**                   |
| explicit `-start` / `-end` | the part is open, and later closed                     | **missing**                   |

`transient` is the cheap one and worth adding first. Right now every Praxem part
write is durable, so ephemeral status ("connecting…", "thinking…", a spinner
label) permanently pollutes a thread that gets replayed as evidence. In a legal
product that is not a tidiness problem.

The open/close lifecycle earns its place differently: it lets a renderer show a
caret on the _currently open_ text part and stop when it closes, without
inferring liveness from "is this the last part and is the stream still running".
The legal app leans on that inference (`isLastPart && isStreaming`) and it is the
kind of thing that misreads the moment a second part opens concurrently.

Here is the actual authoring pattern, worth copying wholesale — one stable id,
three writes, status carried in the payload:

```ts
const id = generateId()
writer.write({
  type: 'data-webSearchTool',
  id,
  data: { status: 'started', message: 'Searching the web…' },
})
writer.write({
  type: 'data-webSearchTool',
  id,
  data: { status: 'completed', message: `Found ${n} results`, results },
})
writer.write({
  type: 'data-webSearchTool',
  id,
  data: { status: 'error', message: `Search failed: ${reason}` },
})
```

## Emission order is the structure

The wire carries a **flat ordered sequence**. Nesting is reconstructed on the
client by a fifty-line state machine: a `tool-*` part opens a group, following
`data-*` parts drain into it, and a `tool-*` / `text` / `step-start` boundary
closes it.

Its comment states the rule that keeps this honest:

> Server emission order is the source of truth. No client-side allowlist of
> "meta" data part types.

**For Praxem:** resist putting hierarchy in the protocol. A flat ordered log with
ids is replayable, diffable, resumable from a cursor and trivially persisted. A
nested one is none of those. Derive the tree at the edge.

The corollary is a real obligation: if order is structure, then **the buffer must
preserve order exactly**, and any fan-out that reorders is a correctness bug, not
a performance detail.

## The outcome is read from the result, never declared by the caller

A tool returns its data plus `runtime: { actions, createdArtifacts,
discoveredResources, citationSources }`. The renderer picks a card from
`outcomeCategory()` — `created > mutated > read > none`. The caller never says
which card to draw.

Two details worth stealing:

- **Tolerant per-field parsing.** Each field `safeParse`s independently and falls
  back to `[]`, so one malformed field cannot discard the valid ones. A partial
  outcome renders; it does not blank.
- **No legacy branch.** A tool with no `runtime` yields all-empty arrays →
  category `none` → generic render. Old and new tools coexist with no version
  check anywhere.

This is Praxem's `ChangeSet` with a UI vocabulary on top. The two should probably
be the same object: `ChangeSet` already knows what was updated, deleted and
invalidated, which is the same question `outcomeCategory` answers.

## Four layers, and the transport is the thin one

The legal app names its split explicitly, and the naming is what keeps it clean:

| layer                     | owns                                                      | analogue in Praxem                      |
| ------------------------- | --------------------------------------------------------- | --------------------------------------- |
| **Transport** — gateway   | auth, rooms, frame routing, abort registry                | `@praxem/node-ws`                       |
| **Thread** — policy       | verb-level authorization (`send`, `read`)                 | _missing — `topic.join` checks nothing_ |
| **Turn** — stream service | turnId, active pointer, durable buffer, heartbeat, replay | partially, in-memory                    |
| **Agent**                 | reasoning                                                 | the app's, correctly                    |

> The gateway is just a different sink for the same UIMessage stream.

That sentence is the test. If Praxem's `node-ws` package ever knows what a part
means, the layering has collapsed.

**The Thread layer is the gap Praxem should close first.** Authorization on join is
not a feature to add later — it is the difference between a topic and a leak.

## Durability: the part Praxem has not built

This is the most valuable thing in the codebase, and it is ~440 lines. The shape:

```
{env}:chat:turn:active:{threadId}          → ActiveTurnSnapshot JSON, EX 180
{env}:chat:turn:{threadId}:{turnId}        → Redis Stream, one XADD per chunk
{env}:chat:turn:cursor:{threadId}:{turnId} → HASH seq → streamId
{env}:chat:turn:terminal:{threadId}:{turnId} → terminal snapshot, EX 300
```

**The cursor hash is the trick.** A per-turn monotonic `seq` rides on every live
frame _and_ is stored beside the chunk. On resume the client sends its highest
`seq`; the server looks up the matching Redis Stream id in one `HGET` and
`XRANGE`s from `(streamId` — no scan, no re-send. Praxem's spike replays from a
cursor; this makes the cursor O(1) and survives a buffer that has partly expired.

**Everything mutating is a Lua script, for one reason each:**

- `begin` is a compare-and-set. The comment explains why the obvious version is
  wrong: read-then-del-then-`SET NX` lets a second worker's stale `del` wipe the
  first's fresh marker and _both proceed_ — double execution of a turn.
- `append` re-checks that the turn is still the active one and errors
  `TURN_NOT_ACTIVE` otherwise, so a zombie worker cannot write into a buffer that
  has moved on.
- `touchActive` deliberately **does not** rewrite `lastSeq` or `status`. Those
  belong to `append`, which runs concurrently; a read-modify-write here would
  rewind them to a snapshot read milliseconds earlier.

That last one is the kind of bug that shows up as "the progress bar occasionally
jumps backwards" and takes a week to find.

**Crash recovery is a lease, not a lock.** 180s lease, 30s heartbeat, 90s stale
threshold — three missed beats. A re-run takes over _its own_ dead turn; a live
worker's fresh heartbeat still blocks a concurrent begin.

**A finished turn lingers 300s** so in-flight resumers can drain, then expires.
Bounded growth with no reaper to write and forget to run — the same argument the
mutation-semantics plan makes for keeping idempotency records in Redis.

### The one that would have cost a week

> Turn-end is signalled **only** by the active pointer clearing. We do NOT end on
> a buffered `finish` / `error` / `abort` chunk: those can appear MID-turn (a
> recovered tool error, a sub-agent stream's own finish), and ending there made
> the resume emit `done` early — the client then re-resumed and replayed the turn
> in a loop.

An infinite replay loop, caused by trusting a chunk that looks terminal but is
not. **Turn lifecycle and part lifecycle are different state machines**, and the
tail must read the former. Praxem will hit this the moment one action's stream
contains another's, which is the second plugin.

Also: the tail **polls** `XRANGE` every 100ms rather than `XREAD BLOCK`, on the
grounds that resume is short-lived and rare, and blocking holds a connection.

## Resume is a negotiation, not a replay

The server decides what kind of resume the client gets and **says so in a frame
before sending any chunks**:

```
offset        → buffered chunks after lastSeq, then tail
full-replay   → the whole turn from seq 0, then tail
history-only  → nothing live; the finished turn is in the join snapshot
expired       → the turn is gone; reload history and stop pretending
```

Two things make this trustworthy:

- `selectResumeResolution` is a **pure function**, extracted from the service and
  unit-tested. All four modes plus the edge cases are exercised without Redis.
- Before honouring an offset the server checks `hasResumeCursor` — that the
  client's `lastSeq` is actually in the cursor hash. If it is not, it falls back
  to full replay rather than resuming from the wrong place. **A silently wrong
  offset is worse than a re-send.**

**For Praxem:** the resume decision belongs on the wire. A client that cannot tell
"you are getting the tail" from "you are getting everything" from "it is gone"
cannot render honestly, and will either duplicate content or spin.

## The failure modes that only appear in production

Every one of these is a fix in the code, not a hypothetical.

**The socket does not await your auth.** socket.io dispatches messages without
waiting for an async `handleConnection`, so a fast client `send` races the JWT
verify. Fix: start auth synchronously, stash the promise on `socket.data` _before
any await_, and have every handler await it first.

**A turn must outlive its socket.** `handleDisconnect` deliberately does nothing.
The turn keeps running, keeps buffering, and persists; only an explicit abort
cancels. If disconnect killed the turn, closing a laptop lid would destroy work
the user is paying for.

**Abort must be server-confirmed before the replacement send.** The client holds
a `pendingAborts` map and `emitSend` awaits all of them, with a 5s escape hatch.
Without it, a stop-then-resend races the old turn's teardown and the new turn
fails to reserve the thread.

**Concurrent joins to one thread must dedupe, not supersede.** The chat panel and
the canvas both join the active thread. An implementation where the second join
rejects the first breaks whichever component mounted earlier.

**A resume can stall silently forever.** The server reported an active turn at
join time, but the buffer TTL'd or the lease expired before the reconnect
arrived, so no chunks ever come and no error ever fires. Fix: an 8s "no chunk
yet" timer per resume that errors the stream and triggers recovery.

**Recovery can eat the message it was recovering.** A live room chunk arriving
while a resume is already open must _not_ trigger recovery — reloading history
mid-resume wipes the in-flight message and re-streams it from the start. But the
suppression has to check that the resume stream is _actually still open_, or a
stale resume target permanently suppresses recovery instead.

**Reconnect while the SDK still thinks it is streaming → defer.** A disconnect
errors the old stream _asynchronously_. If the socket returns first and you
replace messages with persisted history, you drop the not-yet-persisted assistant
response from the UI. Keep it, wait for the SDK to release the stream, then
resume.

**One recovery attempt per (thread, turn, mode).** React effects re-subscribe;
the tracker deliberately outlives them. Otherwise a flapping connection starts a
new replay cycle each time.

**The auth token is not ready on first paint.** Cookie-based clients work
immediately; a socket needing an access token does not, because the token store
hydrates asynchronously. Fix: poll briefly rather than failing the connection.

## What Praxem should take, in order

1. **`transient` on parts.** One field. Stops ephemeral status polluting a
   durable thread. Do it before anyone builds a progress indicator.
2. **The resume decision on the wire**, with the selector as a pure function.
   Praxem's spike replays; it does not tell the client what kind of replay.
3. **Authorization on `topic.join`.** The Thread layer, missing entirely.
4. **The seq → stream-id cursor**, when the Redis backplane lands. It is the
   difference between resume being O(1) and being a scan.
5. **Turn lifecycle read from the active pointer, never from a terminal-looking
   chunk.** Write the rule down before nested action streams exist, because
   afterwards it presents as an infinite loop.
6. **Lease + heartbeat + CAS acquire** for anything that can run twice. This is
   the same machinery the mutation-semantics work needs, so build it once.
7. **Open/close part lifecycle**, if renderers start needing to know which part
   is live.

## Where Praxem is already ahead

Worth stating, because the list above is long.

**Resource projection has no counterpart here.** In the legal app a non-participant
sees a turn's effects only by being in the thread room and reading chunks. Praxem
projects `resource.updated` to anyone subscribed to the identity topic, so a
second window watching a Todo sees `pending → running → completed` without
joining the thread at all. That is a genuinely better model, and it is the thing
the legal app would have to build next anyway.

**Parts are schema-validated at both ends.** The legal app validates tool output
tolerantly on the server, but `data-*` payloads reach the client renderer
unchecked — which is why there is an `OrphanDataPart` fallback poking at
`data.message` with `typeof` guards. Validating at the trust boundary removes a
whole category of "renders nothing, says nothing".

**One socket, many logical topics** is the same multiplexing idea as `requestId`,
but generalized past chat. The legal app multiplexes turns; Praxem multiplexes
anything.

## The through-line

Everything above reduces to one distinction the legal app learned the hard way
and Praxem should start from:

> **The live path and the durable path are different systems that must agree.**

The socket is an optimization over "reconstruct from the log". Every bug in this
document is a place where the two disagreed: a chunk fanned out but not buffered,
a buffer that expired while a client thought it was live, a terminal marker in
one that was not terminal in the other, a client resuming from an offset the
server could no longer locate.

Design the log first, make the socket a projection of it, and give the client a
way to ask which one it is currently reading.
