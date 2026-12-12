# Praxem TODO

Everything known-not-done, in one place. The session task list disappears when a
session does; this does not.

Each item says what it is and where the reasoning lives. The tracker below
ranks them; the sections after it hold the reasoning, tagged with the same ID.

---

## Tracker

IDs are stable: re-ranking moves a row, it never renames it. When an item
lands, set its status to `done` here and strike its entry below, rather than
deleting it.

- **P0, the v0.1 release.** Nothing else ships until these are done.
- **P1, before Seraa runs it in production.** Correctness or contract gaps a
  real deployment will hit, or that get expensive once clients exist.
- **P2, before 1.0.** Public API that should settle before people depend on it,
  and limits that matter at scale.
- **P3, parked.** Waiting on evidence of need, or deliberately deferred.

Size: **S** is about a day, **M** a few days, **L** needs a design note first.
Status: `open`, `partial` (some of it has landed; the entry says what),
`parked`, `done`.

| Rank | ID  | Item                                                              | Pri | Size | Status  | Why here                                                                             |
| ---- | --- | ----------------------------------------------------------------- | --- | ---- | ------- | ------------------------------------------------------------------------------------ |
| 1    | N1  | Claim the `@praxem` npm scope                                     | P0  | S    | done    | `@noda` belongs to another account; packages publish as `@praxem/*`                  |
| 2    | N2  | Bench PR (`feat/bench`)                                           | P0  | M    | open    | The release states numbers; they should come from the published workspace            |
| 3    | N3  | v0.1.0 "Version packages" PR                                      | P0  | S    | open    | Merging it publishes                                                                 |
| 4    | N4  | First manual publish of all ten packages, then trusted publishing | P0  | S    | open    | Trusted publishing needs the packages to exist                                       |
| 5    | N5  | Protocol version handshake                                        | P1  | S    | done    | Cheap now; every client released without it can never be told it is too old          |
| 6    | N6  | Write down the turn vs part lifecycle rule                        | P1  | S    | open    | A loop waiting to happen: `todos.execute` already nests `todos.start`                |
| 7    | N7  | Thread definition's remaining half (`startThread`, `input`)       | P1  | L    | partial | Until then every client invents thread ids                                           |
| 8    | N8  | Idempotency outcome joins the transaction                         | P1  | M    | partial | Last hole in the invocation boundary; a Postgres store in `@praxem/prisma` closes it |
| 9    | N9  | Schema versioning for queued work and suspended threads           | P1  | L    | partial | A deploy can invalidate work already accepted                                        |
| 10   | N10 | Session contract behind `Principal`                               | P1  | L    | open    | Authorization is only as good as an unverified principal                             |
| 11   | N11 | Plugin extensions step 6, and the Seraa adapter                   | P1  | M    | partial | The adoption path itself                                                             |
| 12   | N12 | Per-runner option types on `ctx.schedule`                         | P2  | M    | done    | Public type shape; wrong options reach the wrong runner                              |
| 13   | N13 | Reserved topic prefixes                                           | P2  | S    | open    | A naming rule nothing enforces                                                       |
| 14   | N14 | Development assertion for `returns`                               | P2  | S    | partial | A silent empty cache with nothing to explain it                                      |
| 15   | N15 | Brand `_types`                                                    | P2  | S    | open    | A phantom field that reads as real                                                   |
| 16   | N16 | Type-check performance budget in CI                               | P2  | S    | open    | Turns slow drift into a failing build                                                |
| 17   | N17 | Know when access changed, not only when asked                     | P2  | M    | partial | A revoked share stays live until the next check                                      |
| 18   | N18 | Backpressure policy for producers                                 | P2  | M    | open    | The outbox grows without bound under sustained overload                              |
| 19   | N19 | `send` that can say "not yet"                                     | P2  | M    | partial | Bounded by paging and the buffer ceiling, not solved                                 |
| 20   | N20 | Resume from a thread snapshot                                     | P2  | L    | partial | Full replay does not scale to long threads                                           |
| 21   | N21 | Per-part status, thread lifecycle, vendor adapters                | P2  | L    | partial | Asked for; part of the thread protocol                                               |
| 22   | N22 | A second orchestrator adapter                                     | P2  | M    | open    | Proves the message model is vendor-neutral                                           |
| 23   | N23 | Catch a `resourceType` typo                                       | P3  | M    | open    | Needs a real answer, not an obvious one                                              |
| 24   | N24 | Snapshot vs live-frame order for unversioned records              | P3  | M    | open    | Declaring a version avoids it today                                                  |
| 25   | N25 | Optimistic creation                                               | P3  | M    | open    | Wants client-generated ids first                                                     |
| 26   | N26 | Client cache garbage collection                                   | P3  | L    | open    | Needs a reachability model first                                                     |
| 27   | N27 | One projection-boundary primitive                                 | P3  | L    | open    | Refactor for maintainers; no user-visible change                                     |
| 28   | N28 | Readable duplicate-resource error at `defineApp`                  | P3  | S    | open    | Already fails at boot                                                                |
| 29   | N29 | Persistent thread message list                                    | P3  | M    | parked  | Measured: not needed below tens of thousands of messages                             |
| 30   | N30 | Todo demo: cursor paging, filter after                            | P3  | S    | open    | Demo only                                                                            |
| 31   | N31 | Approval as an `interaction` part                                 | P3  | L    | parked  | Deliberately deferred until a tools surface exists                                   |
| —    | D1  | Lease renewal for slow actions                                    | —   | —    | done    | Kept below for the history                                                           |
| —    | D2  | Retryable refusals with `retryAfterMs`                            | —   | —    | done    | Kept below for the history                                                           |
| —    | D3  | Unique plugin ids                                                 | —   | —    | done    | Kept below for the history                                                           |

---

## Blocking real use

**[N5] ~~The protocol negotiates no version.~~ Fixed.** A socket's first frame is
`hello`, with the protocol version and an optional bearer token, and the server
answers `welcome` before it reads anything else. A version outside
`[MIN_PROTOCOL_VERSION, PROTOCOL_VERSION]` closes the socket 4426, and a refused
principal closes it 4403. On either, the client stops as `incompatible` or
`unauthorized` instead of reconnecting forever. Doing this also fixed a bug:
frames sent while the principal was still resolving reached no listener and
were lost, so the first joins of a connection with a slow resolver never became
ready.

**[N10] Authorization has no session behind it.** `Principal` is resolved by the host
and nothing verifies it. There is no session contract, no host binding, no
`SessionPort`. Middleware can enforce rules against whatever principal arrives,
which is only as good as the thing that produced it. → `docs/ideas/auth-ideas.md`

**[N17] Live sockets are re-checked only when asked.** Partly answered: a resource
declared `grantsAccess` re-checks live sockets whenever an action writes one, recorded in
the same transaction as the change. Writes outside actions still have to ask. Every kind of topic is
authorized on join: a thread by its definition's `read` policy, a record by
whether `resolve` would hand it to the caller, a list by the resource type that
owns its name, and an app-declared topic by the definition whose `parse` claims
it and whose `access` admits the caller. `Session.revalidate` re-runs those
checks, dropping what is now refused and telling the client which topic so it
can forget what it held. `node-ws` asks the host's `validateSession` on a timer
and on demand, and `runtime.revalidateSessions({ orgId?, userId? })` reaches
every process. What Praxem does not do is know _when_ access changed: an app that
revokes a share or changes a role must call `revalidateSessions`, or wait for
the next periodic check. A record a socket is watching stays delivered between
those points.
→ `docs/ideas/auth-ideas.md`

**[N9] Schema versioning.** A plugin now has a `version`, every job records it,
and a process older than a job's version refuses it as retryable. Still open: migrating
an older job's input forward, and the same for thread parts. What happens today is tested (`schema-drift.test.ts` in core and client) and written up on the guarantees page. Measured for queued invocations: a job accepted under one
input schema is validated against whatever is installed when it runs, so a
deploy can retroactively invalidate accepted work. Loud, dead-lettered, and
unrecoverable in place. → `docs/ideas/praxem-contract-restoration.md`

The same gap on the other durable surface: a suspended thread plus a deploy
produces a log whose parts no longer validate — failing during replay, in a
worker, possibly after an irreversible effect. Plugins need a version, parts
need `since`/`migrate`, and the replay path needs a documented answer per case.
→ `docs/ideas/praxem-plugin-registry-and-versioning.md` §4

---

## Correctness gaps

**[N18] Nothing pushes back on a producer faster than delivery.** Projections are
recorded in the outbox and delivered as fast as the backplane and sockets
allow, and the drain now yields to other work between passes so a burst
cannot hold the event loop. But a producer that keeps outpacing delivery
grows the outbox without bound, and every frame waits behind the backlog.
Measured on one process (memory backplane): about 240k frames/s fanned out,
with delivery p99 rising from ~75 ms to ~800 ms once writers saturate it. A
bound needs a policy: refuse new mutations with `overloaded`, coalesce
updates to the same record, or drop to invalidations. Each changes what a
client sees, so none is the default yet.

**[N29] The client's thread reducer copies the message list per event.** Each event
replaces the thread's `messages` array, so its cost grows with the thread.
Measured: 5,000 streamed deltas cost 0.5 µs each in a 10-message thread and
8 µs each in a 5,000-message one, 41 ms in total. A model streams tens of
tokens a second, so this is not worth a persistent data structure yet.
Revisit if a client holds threads of tens of thousands of messages.

**[N8] A Redis idempotency outcome can outlive a failed commit if the process dies.**
`complete` records the outcome inside the invocation's transaction, and when
the commit fails the runtime releases it, so a retry executes instead of
replaying rolled-back work. A store that joins the transaction (`tx` on
`complete`, such as a Postgres one) has no window at all. Redis cannot join it,
so a process that dies between the failed commit and the release leaves an
outcome for work that never committed, until the TTL expires. Closing it needs
reconciliation (checking the domain write before trusting the outcome) or a
store in the same database. Moving completion after the commit would only swap
this for the opposite window: committed work with no recorded outcome.

**[N24] An unversioned record has no order between its snapshot and a live frame.**
A resource join now sends the record's current value before `topic.ready`,
inside the same buffered boundary threads use, and a list read waits for its
topic's join to be acknowledged. So a write between a read and a subscription
is no longer missed. Ordering the snapshot against a live frame that raced it
relies on the client's version guard, so a resource with no version falls back
to last-write-wins in that one window. Declare a version.
→ `docs/ideas/praxem-client-runtime.md`

**[N20] Resume from an expired cursor replays everything.** Correct — a silently wrong
offset is worse than a re-send — but a long-lived thread is eventually tens of
thousands of events, and full replay is not a recovery strategy at that size.
Replay is paged now (1,000 events at a time, yielding between pages, #34), so a
long one no longer holds the process; it still sends the whole history.
Needs a thread snapshot at a cursor: resume becomes `snapshot@N + events after
N`, reaching the same materialized state without the history.

**[N19] `send` cannot exert backpressure.** `send(frame): void` has no way to say "not
yet". Two things now bound the damage: replay is paged with a yield between
pages (#34), and `node-ws` drops a socket whose unsent backlog passes
`maxBufferedBytes` (8 MiB), which then reconnects and resumes. Neither lets a
transport say "wait". The transport should be able to accept a frame under its own buffering
policy — `send(frame): Promise<void>`, awaited during replay — which is the same
reason the client transport is a stream factory rather than a socket.

**[N26] No garbage collection.** Entities live until the page reloads. Needs a
reachability model — active subscriptions, collection refs, threads, explicit
retain — before it can be built. The one-door write path is what makes it
possible later.

**[N25] Optimistic creation.** Updates and removals are overlays now
(`optimistic` on an action call); creating a record optimistically is not,
because a temporary identity has to be renamed across keys, membership,
subscriptions and pending operations. Wants a client-generated id the server
accepts. → `docs/ideas/praxem-client-runtime.md`

**[N8] The invocation transaction is not the boundary it claims to be — half fixed.**
The outbox half is done: `Outbox.append` takes the transaction handle, and an
outbox that declares itself `transactional` (`@praxem/prisma`) commits projections
and scheduled jobs with the data (#54, #55). What remains: neither
`IdempotencyStore` implementation uses the `tx` its signature offers, so an
outcome is still not atomic with the work (see the Redis window above), and with
a non-transactional outbox `projection: 'on-commit'` can still publish for writes
that rolled back, repaired by invalidations arriving behind them.

`action({ transaction: false })` now lets one action leave the boundary: no
transaction around its body, each call and write committing on its own. On that
path the window runs the other way: its work has committed when `complete` runs
with no transaction, so a crash before `complete` leaves committed steps and no
outcome, and a retry runs the body again. Steps keyed by their work
(`requestKey` on `ctx.invoke`) are what keep that safe.

Measured rather than argued, now that the store is real: `todos.execute` took
**24.5 seconds** in the worker. A runner spanning the invocation would have held
a Postgres connection for all of it — past Prisma's five-second interactive
transaction timeout, and pinning a connection under any concurrency. That is the
case for moving the boundary, in one number.

The execution-state design is decided: state is a log with a reduction and the
journal replaces `IdempotencyStore` as a port, with no `paused` — an Action runs
and ends. The publication boundary remains
an implementation gate, not a solved consequence: publication must tail the
journal from a durable cursor, join the journal append atomically, or be
reconstructed by an idempotent reconciler. A separate journal append followed
by an outbox append retains the same crash window. Retiring the durable port
touches core and `@praxem/redis` together.
→ `docs/ideas/praxem-execution-journal.md`, item 6 of `praxem-api-shape.md`

**[D1] ~~An Action slower than its lease is silently not idempotent.~~ Fixed.** Kept
because it is the sharpest thing the crash tests have turned up and because two
items below now rest on it.

The lease was a TTL on the claim record itself and nothing renewed it. When it
lapsed the record did not go stale, it disappeared — so `complete` found no
token and stored nothing, and every redelivery of that request key executed the
work again. Measured by `crash-fence.ts`: three runs for one key, where the same
script with the action inside its lease ran it once. Second half of the same
defect: `complete` was typed `Promise<void>`, so a superseded attempt was never
told, and it returned its result and published its projections as though it had
been accepted.

Both halves landed together in `2739165`, because refusing without renewing
would have turned every slow Action from quietly non-idempotent into loudly
broken. `maintainClaimLease` renews on a timer and aborts a holder whose renewal
is refused; `complete` now reports whether the fence accepted the outcome.
→ `docs/ideas/praxem-execution-journal.md`

All five of the crash scenarios are run and recorded. Scenario 1, a worker killed
mid-run: redelivery works, the body executes twice, exactly one outcome is
accepted. Scenario 2, an attempt outliving its lease: found the defect above,
now fixed and re-verified. Scenario 5, a process dying between an accepted
outcome and its publication: the replacement drains the stranded projection
unattended.

Scenario 3, a queued invocation crossing a deploy, is also run. It fails loudly
— nothing half-executes, the job is dead-lettered, and the log names the action
and the missing field — and it is still wrong: the invocation is validated
against the installed contract rather than the one it was accepted under, so a
deploy retroactively invalidates work the runtime had already taken
responsibility for. → `docs/ideas/praxem-contract-restoration.md`

The last one, a crash _before_ the Action begins, is run and closes the set.
`invoke` writes the claim and then calls the Action, and a process killed in
between releases nothing — so the claim stands for the whole of
`invocationLeaseMs` and every redelivery is refused `in_flight`. Whether the
work ever runs is decided by a race between two numbers nobody sets together:
the lease, chosen for how long an Action may run, and the queue's retry budget,
chosen for how many times a failure is worth repeating. At the default 60s
lease the job is dead-lettered with the body never having run and 26s still on
the claim; changing only the lease, the same crash recovers on the first
redelivery.

**[D2] ~~Both things that fell out of it.~~ Fixed.** A refusal now says whether
repeating it can help — `retryable` on `RuntimeError`, defaulted per code by
`retryableForCode` and overridden at the two `conflict` sites that need it: a
reused request key is terminal, a contended one is not. It also says _when_, via
`retryAfterMs`, because the claim is leased and so the refusal has a bound.

Three-valued, and the third value is why nothing regressed: `undefined` on every
`action_failed` and `internal` is the runtime declining to guess, so a driver's
existing policy stands. `deliver` maps the three onto `UnrecoverableError`,
`moveToDelayed` and a plain rethrow — and `moveToDelayed` does not spend an
attempt, which is the actual repair. Work refused by a dead process's claim waits
it out instead of racing the retry budget.

Shortening the lease was the cheap fix and was not the one that mattered. The
default is ten seconds now, but the harness's own budget is exhausted at about
five, so the race was never winnable by tuning — re-measured at the _unchanged_
60s lease, `failed` became `delayed` and three attempts of three became zero.
Kept in the file because the two findings were the sharpest thing scenario 4
turned up, and because the deferral is bounded rather than solved: it waits the
configured lease rather than what is left of the holder's, since `begin` says a
claim is live without saying when it expires.
→ `docs/ideas/praxem-execution-journal.md`

**[N12] ~~Runner options are one global type for every driver.~~ Fixed:** `RunnerOptions` declares options per runner name, and `ctx.schedule` takes them only with that runner named. `JobOptions` is widened
by declaration merging, so an app that declares BullMQ's `priority` and
`attempts` offers them on every `ctx.schedule` — including one routed to a
runner that cannot use them. This was a known imperfection while there was one
queue per process and the api-shape note said to revisit it "only if a second
queue shape appears". `runners` makes that shape reachable, so it is now a real
hole rather than a principled one. The fix is per-runner option types threaded
through `ctx.schedule`.
→ `docs/ideas/praxem-api-shape.md`

**[N14] `returns` is unvalidated against the resource it names.** An action declaring
`returns: 'todo'` whose output is a summary produces envelopes that fail
`TodoSchema` on the client, are dropped, and leave the cache empty — so a later
`useResource` misses and nothing explains why except a console report naming a
type. A store can no longer be narrower than the resource it serves, which
closes the other half of this; the action side is still open, and wants a
development assertion naming the action.
→ `docs/ideas/praxem-resource-projection-contract.md` §1

**[N23] A typo in `resourceType` is silent.** It becomes `change.ref.type` and projects
under a topic nobody is subscribed to. Catching it at boot means instantiating
every store with a synthetic principal, which is its own hazard — so it needs a
real answer rather than an obvious one.

**[D3] ~~Plugin ids are never checked for uniqueness.~~ Fixed.** One `Set` in
`defineApp`, reusing the one the middleware scope check already built. It also
made three guards below it unreachable through the public API — duplicate action,
part and thread ids are all `${pluginId}.${key}`, so unique plugin ids are what
makes them unique. They are kept as defence rather than deleted, and the test
that used to reach the thread one now asserts that the plugin id is caught first.
→ `docs/ideas/praxem-plugin-registry-and-versioning.md` §1

**[N13] Custom topics can shadow identity topics.** The naming rule (identity and
routing names are global, behaviour names are namespaced) is real but
undocumented and unguarded. Needs stating, plus reserved prefixes.
→ same note, §2

---

## Asked for, not yet built

**[N21] Streaming and thread management.** Deltas, transient parts, live resource
parts, optimistic send and resume negotiation are done, and `textStream` maps a
vendor stream into thread writes so an adapter is a filter rather than a loop.
Still open from
`docs/ideas/praxem-thread-protocol.md`: per-part status (a failed part inside a
running message has nowhere to live); thread lifecycle (list, archive,
regenerate); open/close part lifecycle, if renderers need to know which part is
live; backpressure for fast producers; and `fromVercelAI` then `fromMastra` — the
second being what turns vendor-neutrality from an intention into a tested
property.

**[N6] Turn lifecycle versus part lifecycle.** The production runtime studied in the
streaming lessons hit an infinite replay loop by treating a terminal-looking
chunk as the end of a turn, when it was a nested stream's own finish. Praxem will
meet this the moment one action's stream contains another's — which the Todo app
already does, since `todos.execute` invokes `todos.start`. Write the rule down
before it presents as a loop. → `docs/ideas/praxem-streaming-lessons.md`

**[N22] A second orchestrator.** `fromVercelAI` exists in the Todo app and works
against a real model. Vendor-neutrality stays an intention until a second
adapter — even a bad one — proves the message model isn't shaped by the first.
→ `docs/ideas/praxem-thread-protocol.md`

**[N31] Approval as an `interaction` part.** The `PartCategory: 'interaction'` exists
and nothing uses it.

Deliberately unanswered, and deliberately not answered in the invocation
lifecycle. Approval is a property of giving a _model_ the ability to act, not of
an Action — an Action runs and ends. The question becomes real when Actions are
exposed to a model as tools, and belongs there, once, with the tool boundary in
view. Building a waiting state into the runtime first would make every Action
pay for a case only AI has, and would freeze a shape before the surface that
needs it exists.

So `interaction` stays unused until there is a tools surface to design it
against, and a developer who needs a wait today composes one from invocations
and whatever coordinates them.

`apps/incident-desk` is that composition worked through: the approval is a
durable resource, the conversation carries a `content` part naming it, and the
decision is a guarded action the agent is never offered. It needed no runtime
waiting state, which is evidence for leaving `interaction` unbuilt.
→ `docs/ideas/praxem-runtime-boundary.md`

**[N7] A thread definition's remaining half.** `threads:` exists on a plugin now, with
parts, an access policy and the action that answers a message. Still missing from
`docs/ideas/praxem-thread-definition-migration.md`: `input` and `subject` (Phase 3),
`runtime.startThread` and the HTTP start route, `thread: required | optional |
none` on actions (Phase 4), thread status, and the typed
`client.threads.x.start()` (§15). Until those land the client still invents
thread ids and every thread in the reference app is a conversation.
→ `docs/ideas/praxem-plugin-registry-and-versioning.md` §3

---

## [N27] The concept this keeps pointing at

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

**[N11] Plugin extensions, step 6.** Metadata, validation and public projection are in
core, and so is step 5: `serverBinding` for per-plugin server halves, and host
adapters contributing guards, middleware and `onStart`/`onStop` through
`ExtensionHost`. Still open: extension contract versions for persisted or
client-bound payloads, and the Seraa integration adapter itself. → `docs/ideas/praxem-plugin-extensions.md`

## Ergonomics and hygiene

- **[N15]** `_types` is a phantom field that reads as a real one. Brand it, or it will be
  read at runtime and return `undefined`.
- **[N28]** Duplicate resource types intersect at the type level and only throw at boot.
  A `DetectDuplicates` conditional would put a readable error at `defineApp`.
- **[N16]** No type-check performance budget. A synthetic twenty-plugin app plus
  `tsc --extendedDiagnostics` in CI turns a slow drift into a failing build.
- **[N30]** The Todo store's `list` filter is applied before paging, and paging is an
  offset. Fine for a demo, wrong for a real dataset.

---

## Before publishing

- **[N1]** Done: `@noda` belongs to another npm account, so the packages publish under
  the `@praxem` org.
- **[N4]** npm trusted publishing is configured per package and needs the package to
  exist, so 0.1.0 goes out once with an `NPM_TOKEN` secret (or the packages are
  created by hand), and is linked to `release.yml` after. That is every package
  in the changesets `fixed` group: `core`, `protocol`, `client`, `react`,
  `node-ws`, `redis`, and the four added since, `vite`, `nest`,
  `tanstack-start` and `prisma`.
- **[N2]** The bench PR: `feat/bench` holds a benchmark workspace for the
  runtime, HTTP, Redis and socket fan-out. The numbers this file quotes should
  come from it.
- **[N3]** Versions and publishing are otherwise the release workflow's: merging the
  "Version packages" PR publishes. → `.changeset/README.md`

---

## Decided, deliberately not doing

- **Field-level merge in the cache.** Projections are complete resources and the
  client validates them, which is what lets Praxem skip the machinery GraphQL
  caches need.
- **Automatic collection membership.** Resource values reconcile; membership
  invalidates and refetches. No query engine.
- **Inferring tool formats.** Adapters belong outside core, once someone needs
  one.
- **Retrying actions automatically.** Before commit, retry work; after commit,
  retry projection — never the action.
