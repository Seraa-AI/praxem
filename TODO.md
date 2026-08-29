# Noda TODO

Everything known-not-done, in one place. The session task list disappears when a
session does; this does not.

Each item says what it is and where the reasoning lives. Ordered within each
section by what blocks the most.

---

## Blocking real use

**Optimistic layering.** Now that a failed mutation tells clients what to
re-read, an optimistic write has somewhere honest to land: apply it to a layer
above the canonical map, and drop that layer on the invalidation rather than
trying to reverse it.

**The protocol trusts what it is sent.** Frames are cast after checking for a
string `t`: no structural validation, no version negotiation, no size limit. The
server still returns raw internal exception text to clients, though a
`RuntimeError` now keeps its code instead of arriving as `internal`. And nothing
is bounded — replay buffers live frames without a ceiling, `node-ws` ignores socket
backpressure, and the client's outbound queue can grow without limit.

**Cursors are compared as strings.** Both `session.ts` and the client reducer use
plain `<=`, which holds for the padded in-memory cursor and breaks for Redis
Stream ids. Cursors should be opaque, compared by whatever produced them.

**The worker has no production entry.** `pnpm worker` runs `worker.ts` through
`tsx`, from source, which is a development convenience. `pnpm build` emits only
the web output, so there is no built artifact a container could run as a worker
— the multi-process split is real in the runtime and dev-only in the app. It
needs a second build entry, and until it has one the deployment story is one
process.

**Durability is in-memory.** The outbox, idempotency store, thread log, backplane
and Todo store are all interfaces with memory implementations. Delivery is
retryable within a process — and now actually retried on an interval, which it
was not — but not across a restart, and nothing is multi-process.

`@noda/redis` is the seam: `storage: redis(process.env.REDIS_URL ?? null)`, with
`null` returning memory and a URL throwing rather than pretending. Filling it in
is thread log on Streams, backplane on pub/sub, a durable outbox and `SET NX`
idempotency — and it is where the cursor defect below has to be fixed, because
that is the change that introduces Stream ids.
→ `docs/ideas/noda-invocation-lifecycle.md`

This now has a concrete first customer: **jobs work, but only in-process.** The
BullMQ driver is real and a scheduled run projects to live browsers — because
the worker shares the web process. Move the worker out and the projection stops
at the process boundary until the backplane is shared. That is the single change
that makes the whole runtime multi-process.

**Authorization has no session behind it.** `Principal` is resolved by the host
and nothing verifies it. There is no session contract, no host binding, no
`SessionPort`. Middleware can enforce rules against whatever principal arrives,
which is only as good as the thing that produced it. → `docs/ideas/auth-ideas.md`

**Resource and collection topics authorize nothing.** Topic names are routing
keys, not capabilities: knowing a `ResourceRef` must never imply permission to
observe it.

Threads are done. `topic.join` asks `runtime.canObserve(principal, topic)`,
which loads the thread and consults its definition's `read` policy before
anything is subscribed or replayed; `participate` gates a send, `stop` gates a
cancellation, and a refused create persists nothing. A provisionally joined
thread id holds its frames until the thread exists, then releases or refuses
them against the real definition. The transport asks; it does not decide.

Resources and collections still admit anyone, because no resource declares a
read policy for `canObserve` to ask. That needs the per-resource `canRead` the
auth note describes, plus a read policy on a collection — and it is the same
shape as the thread answer, so it is filling in a branch rather than designing
one. This is the one that costs a client rather than a rebuild.
→ `docs/ideas/auth-ideas.md`, `noda-architecture-notes.md` §7

**Schema versioning.** A suspended thread plus a deploy produces a log whose parts
no longer validate — failing during replay, in a worker, possibly after an
irreversible effect. Plugins need a version, parts need `since`/`migrate`, and
the replay path needs a documented answer per case.
→ `docs/ideas/noda-plugin-registry-and-versioning.md` §4

---

## Correctness gaps

**Resource topics have no synchronization boundary.** Threads now have one: a
join buffers live frames until the replay finishes, then flushes what the replay
did not cover. Resources have no replay at all, so the HTTP-read-then-join
handoff keeps its window — a mutation landing between the read and the join is
missed, and versions make that self-healing on the _next_ update rather than
recovered.

The fix has the same shape as the thread one: on join, send the canonical
snapshot and its version, then live projections after it, with `topic.ready`
marking the boundary. Then a resource topic is a coherent live projection rather
than a feed you have to have separately bootstrapped.
→ `docs/ideas/noda-client-runtime.md`

**Resume from an expired cursor replays everything.** Correct — a silently wrong
offset is worse than a re-send — but a long-lived thread is eventually tens of
thousands of events, and full replay is not a recovery strategy at that size.
Needs a thread snapshot at a cursor: resume becomes `snapshot@N + events after
N`, reaching the same materialized state without the history.

**`send` cannot exert backpressure.** `send(frame): void` has no way to say "not
yet", so a replay of a large thread pushes every frame into socket memory at
once. The transport should be able to accept a frame under its own buffering
policy — `send(frame): Promise<void>`, awaited during replay — which is the same
reason the client transport is a stream factory rather than a socket.

**No garbage collection.** Entities live until the page reloads. Needs a
reachability model — active subscriptions, collection refs, threads, explicit
retain — before it can be built. The one-door write path is what makes it
possible later.

**No optimistic layering.** An optimistic write must not enter the canonical map,
so this needs a layer above it: base plus overlays, resolved on acknowledgement.
→ `docs/ideas/noda-client-runtime.md`

**Plugin ids are never checked for uniqueness.** One `Set` in `defineApp`. Latent
today; a real last-write-wins bug the moment anything is keyed by plugin id,
which schema versioning introduces.
→ `docs/ideas/noda-plugin-registry-and-versioning.md` §1

**Custom topics can shadow identity topics.** The naming rule (identity and
routing names are global, behaviour names are namespaced) is real but
undocumented and unguarded. Needs stating, plus reserved prefixes.
→ same note, §2

---

## Asked for, not yet built

**Streaming and thread management.** Deltas, transient parts, live resource
parts, optimistic send and resume negotiation are done, and `textStream` maps a
vendor stream into thread writes so an adapter is a filter rather than a loop.
Still open from
`docs/ideas/noda-thread-protocol.md`: per-part status (a failed part inside a
running message has nowhere to live); thread lifecycle (list, archive,
regenerate); open/close part lifecycle, if renderers need to know which part is
live; backpressure for fast producers; and `fromVercelAI` then `fromMastra` — the
second being what turns vendor-neutrality from an intention into a tested
property.

**Turn lifecycle versus part lifecycle.** The production runtime studied in the
streaming lessons hit an infinite replay loop by treating a terminal-looking
chunk as the end of a turn, when it was a nested stream's own finish. Noda will
meet this the moment one action's stream contains another's — which the Todo app
already does, since `todos.execute` invokes `todos.start`. Write the rule down
before it presents as a loop. → `docs/ideas/noda-streaming-lessons.md`

**A second orchestrator.** `fromVercelAI` exists in the Todo app and works
against a real model. Vendor-neutrality stays an intention until a second
adapter — even a bad one — proves the message model isn't shaped by the first.
→ `docs/ideas/noda-thread-protocol.md`

**Approval as an `interaction` part.** The `PartCategory: 'interaction'` exists
and nothing uses it. This is where HITL lands, and where a human approving a
mutation a _cron_ proposed is the same shape — which no vendor protocol covers.

Where the waiting state lives is now an open design question with a proposed
answer: an approval is an **invocation that is paused**, and the part in the
thread is a view of it — so a reload reads execution state rather than a
transcript, and the cron case works with no thread in sight.
→ `docs/ideas/noda-execution-journal.md`

**A thread definition's remaining half.** `threads:` exists on a plugin now, with
parts, an access policy and the action that answers a message. Still missing from
`docs/ideas/noda-thread-definition-migration.md`: `input` and `subject` (Phase 3),
`runtime.startThread` and the HTTP start route, `thread: required | optional |
none` on actions (Phase 4), thread status, and the typed
`client.threads.x.start()` (§15). Until those land the client still invents
thread ids and every thread in the reference app is a conversation.
→ `docs/ideas/noda-plugin-registry-and-versioning.md` §3

---

## The concept this keeps pointing at

> Written up properly in `docs/ideas/projection-boundary.md`.

The same problem has now appeared three times in different clothes:

| where     | durable side    | live side          |
| --------- | --------------- | ------------------ |
| actions   | store mutations | projection         |
| threads   | event log       | topic subscription |
| resources | HTTP read       | resource topic     |

Each is the question **how do you hand off from durable truth to live observation
without a gap or an overlap?** Actions answered it with a commit boundary.
Threads now answer it with a join boundary. Resources have not answered it.

Three answers built separately will drift, and the third is where a subtle one
would be hardest to see. This probably deserves to be one internal primitive —
a _projection boundary_ — that each subsystem uses rather than reimplements. Not
something plugin authors see; something runtime maintainers can point at.

## Ergonomics and hygiene

- `_types` is a phantom field that reads as a real one. Brand it, or it will be
  read at runtime and return `undefined`.
- Duplicate resource types intersect at the type level and only throw at boot.
  A `DetectDuplicates` conditional would put a readable error at `defineApp`.
- No type-check performance budget. A synthetic twenty-plugin app plus
  `tsc --extendedDiagnostics` in CI turns a slow drift into a failing build.
- The Todo store's `list` filter is applied before paging, and paging is an
  offset. Fine for a demo, wrong for a real dataset.

---

## Before publishing

- `npm login`, and claim the `@noda` scope (claiming is free and separate from
  publishing).
- Versions are `0.0.0` across all six packages — `@noda/redis` joined them.
- `repository` points at `github.com/LanteiRaph/noda`; the remote is
  `github.com/Seraa-AI/noda`. One of the two is wrong.
- The copyright holder in `NOTICE` reads "The Noda Authors" — replace with a
  person or a company if this is going commercial.
- Publish with `pnpm publish` rather than `npm publish`, or `workspace:*` deps
  are not rewritten.

---

## Decided, deliberately not doing

- **Field-level merge in the cache.** Projections are complete resources and the
  client validates them, which is what lets Noda skip the machinery GraphQL
  caches need.
- **Automatic collection membership.** Resource values reconcile; membership
  invalidates and refetches. No query engine.
- **Inferring tool formats.** Adapters belong outside core, once someone needs
  one.
- **Retrying actions automatically.** Before commit, retry work; after commit,
  retry projection — never the action.
