# The execution journal

Status: research note, not a decision.

The proposal: borrow the _semantics_ of transaction systems without owning
storage atomicity. Noda manages execution state transitions, publishes what
happened, and does not lie about progress — with the promise stated at the only
level a runtime can honour it:

> An invocation advances exactly once for a given accepted attempt outcome, even
> though the attempt itself may have executed more than once.

Not "the domain effect happens exactly once." Noda cannot promise that and should
stop implying it.

That sentence is the most valuable thing in the proposal. Everything below is
what checking it against the code turned up: a good deal of it already exists,
some of it is a rename, and three parts are genuinely new — one of which unblocks
something already stuck.

## What already exists

**Leases and fencing are built.** `IdempotencyStore.begin` claims a key with a
lease and returns a `token`; `complete` refuses a token that is no longer current
(`packages/core/src/idempotency.ts`), so an attempt whose lease lapsed cannot
complete over the attempt that took over. The completion is written _inside_ the
invocation's transaction, not after it — closing the window where work committed
and nothing remembered it had. That is points 1–3 of the proposal, already
shipped.

**The record and its transitions are already specified.**
`noda-runners-and-background-execution.md` defines an `InvocationRecord`
carrying action version, input, authority, thread linkage and `state`, plus an
`InvocationStore` with `claim` / `renewLease` / `transition` / `load` and the
rule that transitions are conditional and fenced rather than unconditional
setters. The proposal and that note are describing the same object.

**Publication exists as the outbox.** A transition recorded durably and delivered
outward, retried until it lands — that is `Outbox` plus `ProjectionWorker`. The
fifth primitive is already a component.

**Write-ahead intent exists in two places**: the outbox records what to publish
before it is published, and `projection: 'on-success' | 'on-commit'` decides when
a change becomes visible.

## What does not exist, and the sharpest one first

**Most invocations have no record at all.**

```ts
// packages/core/src/runtime.ts:481
if (!options.requestKey || !store) return this.run(actionId, input, options)
```

No request key, no claim — so no lease, no fence, no attempt identity, no
durable trace that the invocation ever started. Everything the proposal calls
"runtime state" exists today only for invocations a caller chose to deduplicate.
A button press has none of it.

That is the gap that makes the rest of the proposal worth doing, and it reframes
the idempotency store: it is not a deduplication feature bolted to the side, it
is a partial execution journal that only records the invocations someone
remembered to name.

**There is no attempt history.** One live token per key, overwritten on takeover.
`attempt.failed #1 → attempt.started #2` cannot be answered, so "why did this
run three times" has no evidence.

**There is no `paused`.** Nothing in the runtime can represent an invocation that
stopped, on purpose, waiting for something outside it.

**Runtime transitions are never published.** The outbox carries domain
projections and thread events. Nothing tells a client "this invocation is on its
second attempt" or "this one is waiting on you", because there is no such event.

## The three things the proposal adds

**1. State as a projection over a journal, rather than a mutable record.**

The runners note has `state: InvocationState` on a record, moved by conditional
transitions. The proposal has events reduced into state. That is a real
difference, not a presentation choice: a record answers _what is true now_, and a
journal also answers _how it got there_ — which attempt produced the outcome that
advanced it, how many were discarded, whether it was paused and by what.

It also matches how the rest of the runtime already works. A thread is a durable
event log projected into messages; the client reducer is a pure function over
that log. `projection-boundary.md` argues that actions, threads and resources
keep re-answering the same durable-to-live handoff separately. An execution
journal is the fourth subsystem answering it — or the thing that makes them one
answer. Which of those it is depends entirely on whether it _replaces_ the
idempotency store rather than sitting beside it. That is the test.

**2. `paused` as a first-class state — and this unblocks approvals.**

`docs/ideas/noda-chat-client.md` ends with an open question: does an approval
live in the thread log as a part, or as thread status? Neither answer was
satisfying — a part is replayable but conflates the record with the state
machine, and status is easier to reason about but is lost on reload.

The journal answers it. An approval is an **invocation** that is paused, and the
part in the thread is a _view_ of that state. The durable fact lives where the
execution state lives; the transcript shows it. Reload reads the invocation, not
the transcript. And the same shape covers the case no vendor protocol does: a
human approving what a cron proposed is an invocation paused with no thread in
sight.

**3. An epoch per invocation, not a token per request key.**

Today's fence is scoped to an idempotency key, so it protects only invocations
that have one. An `executionEpoch` on the invocation itself fences every attempt
at it, including the ones nobody named. `attempt.completed(epoch = 7)` arriving
after a failover to epoch 8 is rejected because the epoch moved, not because a
key was reused.

## The promise, and its two tiers

Worth stating precisely, because Noda currently implies more than it delivers in
one direction and less in another.

| Level                                              | Guaranteed when                                            |
| -------------------------------------------------- | ---------------------------------------------------------- |
| Runtime advancement happens exactly once           | Always — this is the runtime's own promise                 |
| Advancement and the store's writes commit together | A `TransactionRunner` is configured and the store joins it |
| The external effect happened exactly once          | Never. Noda cannot know, and should not pretend            |

The middle row is the one the proposal understates. Noda does have a transaction
boundary, and for a store that participates it can promise more than "the domain
uses `attemptId` however it wants". For an HTTP call to a payment provider it
cannot, and the plugin owns that with the attempt id it was given.

Stating all three is better than picking one, because the difference between rows
two and three is exactly the thing an application author needs to know and
currently has to infer.

## Where a journal has to earn its place

**It must subsume something.** Noda already keeps a thread log, an outbox, an
idempotency store, and a per-invocation ChangeSet. A fifth durable structure that
merely sits beside them makes the system harder to hold, not easier. The bar: a
claim becomes `attempt.started` with a fence, a completion becomes
`attempt.completed`, and `IdempotencyStore` stops existing as a separate port. If
it cannot, the journal is a fourth log wearing a good name.

**Writes have to be gated.** Six journal events per invocation is a lot of I/O
for `todos.list`. `effect` already separates a read from a mutation, and
execution class already separates inline from queued. A read that runs inline and
never pauses does not need a journal entry — but the rule must be stated, because
"journal everything" is how a runtime becomes slower than the work it runs.

**It is not the thread log.** Different audience, different retention, different
authorization. The thread is what a person reads; the journal is what an operator
and a recovering worker read. Conflating them puts attempt counts in a
transcript and a user's words in an operations tool.

## Where monotonic state stops

The proposal's fourth borrowing — state only moves through valid transitions,
never back to `running` after `completed` — is right for _runtime_ state, and
does not touch the bug it resembles.

The runners note records the real failure: the Todo plugin projected `status:
'running'` from an action that had not committed, so a watcher saw a state the
invocation never reached. That is domain state, written by plugin code, and a
monotonic invocation state machine would not have caught it. What catches it is
the commit boundary and the rule that a transition is projected from a committed
outcome. Worth naming so the two are not confused when this is built.

## The five primitives, checked

| Primitive       | Exists as                                          | Gap                                                    |
| --------------- | -------------------------------------------------- | ------------------------------------------------------ |
| **Invocation**  | An id and a trace; a record only when deduplicated | No durable record for the ordinary case                |
| **Attempt**     | An idempotency token acting as a fence             | No identity of its own, no history, no epoch           |
| **Outcome**     | A returned result or a thrown error                | No `pause`; failure is not a value the runtime records |
| **Transition**  | Implicit in `run()`'s control flow                 | Not named, not validated, not durable                  |
| **Publication** | `Outbox` + `ProjectionWorker`                      | Carries domain and thread events, no runtime events    |

Four of five exist in some form. The work is less "build a new subsystem" than
"give names and durability to transitions the runtime already makes silently."

## The invariant, and how to falsify it

Before any of this is built, write the scenarios that would break the promise and
check the design against each on paper:

1. Attempt 1 executes the domain effect, then the process dies before recording
   an outcome. Attempt 2 takes over. The invocation must advance once. What did
   the domain do twice, and how does the plugin know it was the second attempt?
2. Attempt 1 is slow, its lease lapses, attempt 2 takes over and completes.
   Attempt 1 returns and tries to publish. It must be rejected by epoch, and the
   client must never see its outcome.
3. An invocation pauses for approval, the app deploys, the action's input schema
   changes. What does resume do — migrate, pin, or fail loudly?
4. An invocation is cancelled while paused. Is that a transition, and who is
   allowed to make it?
5. A journal write succeeds and its publication fails. The next reader must see
   the same state the publisher would have described.
6. Two hosts claim the same invocation in the same millisecond. Exactly one
   advances; the other learns why without guessing.

If the design answers all six in prose, it is ready to build. Scenario 1 is the
one that decides whether the promise is stated correctly, and scenario 3 is the
one most likely to be discovered in production instead.

## Footnote

This note deliberately does not propose a schema. The runners note already has
one, and the useful next step is not a second draft of `InvocationRecord` — it is
deciding whether state is a record with transitions or a log with a reduction,
because everything else follows from that and the two notes currently assume
different answers.
