# The execution journal

Status: **decided, not built.** The research below stands; the decision it asked
for is at the bottom, in "The decision" and "The six, answered". Item 6 of
`praxem-api-shape.md` is what implements it.

The proposal: borrow the _semantics_ of transaction systems without owning
storage atomicity. Praxem manages execution state transitions, publishes what
happened, and does not lie about progress — with the promise stated at the only
level a runtime can honour it:

> An invocation advances exactly once for a given accepted attempt outcome, even
> though the attempt itself may have executed more than once.

Not "the domain effect happens exactly once." Praxem cannot promise that and should
stop implying it.

That sentence is the most valuable thing in the proposal. Everything below is
what checking it against the code turned up: a good deal of it already exists,
some of it is a rename, and three parts are genuinely new — one of which unblocks
something already stuck.

## What already exists

**Renewable leases and completion fencing are built for keyed invocations.**
`IdempotencyStore.begin` claims a key with a lease and returns a `token`; the
runtime renews that lease while the Action remains alive, and `complete` reports
whether the token was still current (`packages/core/src/idempotency.ts`). A
refused renewal aborts cooperative work, and a refused completion prevents the
attempt from returning or recording projection intent.

This does **not** make Redis and an application database transactional. The
transaction handle is available to an idempotency store that can join the
application transaction; the Redis adapter cannot. Closing the crash window
between a domain commit and its accepted runtime outcome still requires the
authoritative journal or application outbox described below.

**The record and its transitions are already specified.**
`praxem-runners-and-background-execution.md` defines an `InvocationRecord`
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

**2. ~~`paused` as a first-class state~~ — withdrawn, see below.**

`docs/ideas/praxem-chat-client.md` ends with an open question: does an approval
live in the thread log as a part, or as thread status? Neither answer was
satisfying — a part is replayable but conflates the record with the state
machine, and status is easier to reason about but is lost on reload.

The journal answers it. An approval is an **invocation** that is paused, and the
part in the thread is a _view_ of that state. The durable fact lives where the
execution state lives; the transcript shows it. Reload reads the invocation, not
the transcript. And the same shape covers the case no vendor protocol does: a
human approving what a cron proposed is an invocation paused with no thread in
sight.

> **Withdrawn.** An Action does not wait for a human, and Praxem will not grow a
> state that says it does. `praxem-runtime-boundary.md` reached the same place from
> a survey of adjacent systems — _Actions end; durable continuation stays
> outside them_ — but the deciding argument is narrower and about product scope
> rather than architecture:
>
> **Approval is not an Action concern. It is an AI concern.** A human approving
> something is a property of a model being given the ability to act, not of an
> invocation. It becomes a real design question when Actions are exposed to a
> model _as tools_, and it should be answered there, once, with the tool
> boundary in view — not smuggled into the invocation lifecycle in advance where
> every Action pays for it.
>
> So the lifecycle stays narrow on purpose: an Action runs and ends, and a
> developer who needs a wait composes one out of invocations and whatever
> coordinates them. That is a smaller promise than "the runtime suspends your
> work for you", and it is one that can actually be kept.
>
> Nothing else in this note depends on it — the log-versus-record decision, the
> epoch, and the promise all stand unchanged.

**3. An epoch per invocation, not a token per request key.**

Today's fence is scoped to an idempotency key, so it protects only invocations
that have one. An `executionEpoch` on the invocation itself fences every attempt
at it, including the ones nobody named. `attempt.completed(epoch = 7)` arriving
after a failover to epoch 8 is rejected because the epoch moved, not because a
key was reused.

## The promise, and its two tiers

Worth stating precisely, because Praxem currently implies more than it delivers in
one direction and less in another.

| Level                                              | Guaranteed when                                            |
| -------------------------------------------------- | ---------------------------------------------------------- |
| Runtime advancement happens exactly once           | Always — this is the runtime's own promise                 |
| Advancement and the store's writes commit together | A `TransactionRunner` is configured and the store joins it |
| The external effect happened exactly once          | Never. Praxem cannot know, and should not pretend          |

The middle row is the one the proposal understates. Praxem does have a transaction
boundary, and for a store that participates it can promise more than runtime
fencing alone. For an HTTP call to a payment provider it cannot. The plugin owns
that effect with `ctx.execution.idempotencyKey`, which is stable across retries
and scoped to the principal, action and caller-supplied request key. `attemptId`
changes on takeover and is diagnostic ownership evidence, not an external
idempotency key.

Stating all three is better than picking one, because the difference between rows
two and three is exactly the thing an application author needs to know and
currently has to infer.

## Where a journal has to earn its place

**It must subsume something.** Praxem already keeps a thread log, an outbox, an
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

## What checking the code changed about this note

Two claims here were checked against the implementation rather than assumed, and
one of them was sharper than written.

**The transaction never covered projection intent, in any configuration.**
`Outbox.append(records)` takes no transaction handle at all, and neither
`IdempotencyStore` implementation uses the one its signature offers — memory and
Redis both destructure `{ token, result }` and ignore `tx`. So the middle row of
the promise table above is narrower than stated: a runner rolls back the store,
and nothing else. `runtime.ts` claimed otherwise in a comment for as long as the
boundary has existed; that comment is now corrected.

**It is observable in memory, not only in a deployed system.** With
`projection: 'on-commit'`, an action that writes and then throws appends the
projection for that write while the action is still running, and the memory
runner then rolls the write back. Traced directly: two records appended during
the action, the row gone afterwards, and two invalidations appended behind them
by the repair path. `on-commit` documents publishing "state an invocation may
not reach the end of" as its trade — the finding is that a transaction is not
what prevents it and never was, so `on-success` is carrying that guarantee
alone, by ordering rather than by atomicity.

This strengthens the case for the boundary move rather than weakening it. The
argument in `praxem-services-and-roles.md` was that the promise holds today only
because the reference app keeps everything in memory behind one runner. It does
not hold there either.

## The decision

> **State is a log with a reduction, and the journal replaces `IdempotencyStore`
> rather than sitting beside it.**

The footnote below asked for exactly this, because the runners note and this one
assumed different answers and everything else follows from which is right.

Three reasons, in the order they convinced:

**It meets the bar this note set for itself.** "It must subsume something… a
claim becomes `attempt.started` with a fence, a completion becomes
`attempt.completed`, and `IdempotencyStore` stops existing as a separate port.
If it cannot, the journal is a fourth log wearing a good name." A record with
transitions does not subsume the idempotency store — it _is_ the idempotency
store with more columns, and Praxem would keep five durable structures instead of
four. Only the log version retires a port.

**The runtime already answers this question this way everywhere else.** A thread
is a durable event log projected into messages, and the client reducer is a pure
function over it. `projection-boundary.md` observes that actions, threads and
resources each re-answer the same durable-to-live handoff separately and will
drift. Making execution state the one subsystem that is a mutable record would
guarantee it drifts.

**A record cannot answer the question an operator actually has.** "Why did this
run three times" needs attempt history. A record holds one live token per key,
overwritten on takeover, so the evidence is destroyed by the event that makes
someone want it.

What the runners note got right and this decision keeps: transitions are
conditional and fenced, not unconditional setters. In a log that becomes an
append guarded by the epoch, which is the same rule in a different shape.

### What that commits us to

- `attempt.started` / `attempt.completed` / `attempt.failed` / `cancelled` as
  journal events, reduced into state. No `paused`, no `resumed`: a journal that
  can represent a wait is not the same as a runtime that should offer one.
- An `executionEpoch` per invocation, not a token per request key, so an attempt
  at an invocation nobody named is still fenced.
- `IdempotencyStore` deleted as a port. `begin` becomes an epoch-guarded
  `attempt.started` append; `complete` becomes `attempt.completed`; the cached
  result a repeat reads is a reduction over the log rather than a stored value.
  This is the expensive part and the one that makes the change worth making.
- Journal writes gated by `effect` and execution class: a read that runs inline
  and never pauses writes nothing. Six journal events for `todos.list` is how a
  runtime becomes slower than the work it runs.

### What it does not commit us to

The journal is not the thread log — different audience, retention and
authorization — and it does not make domain state monotonic. The `status:
'running'` bug the runners note records is plugin code projecting from an
uncommitted action, and no invocation state machine catches it. What catches it
is the commit boundary and the rule that a transition is projected from a
committed outcome.

It also does not make two durable systems atomic. Replacing
`IdempotencyStore` removes one mutable execution record; it does not make a
Postgres domain transaction, a Redis journal append, and an outbox write commit
together. Any implementation must choose and document one of these boundaries:

1. the journal and projection intent share one transactional store;
2. the journal is itself the publication source and publishers resume from a
   durable cursor; or
3. a reconciler derives missing intent idempotently from journal events and
   committed domain versions.

Writing `attempt.completed` and then separately writing an outbox record is not
an implementation of the decision. A crash between them recreates the dual
write this design exists to remove. Resource stores living in another database
remain a separate consistency boundary; the journal makes attempts observable
and fenced, not cross-database transactions possible.

## Scenario 1, run

> Numbered against the six below, not against the ad-hoc list this was discussed
> under. `crash-lease.ts` kills a worker before it records an outcome, which is
> scenario 1; `crash-fence.ts` is scenario 2.

`apps/todo-start/crash/crash-lease.ts` runs it: two real processes, one Redis for both
the durable ports and the BullMQ queue, the real claim and lease, and the first
worker ended with SIGKILL so nothing unwinds and no lease is released. Only the
work is faked — an action that sleeps and counts — because a model call would
cost money and prove nothing extra.

    A │ crash.began    run #1  invocationId=inv_mtgyc8dk1  attemptId=att_…4343_1  instance=proc_qp53cz
      │ SIGKILL, group confirmed dead
    B │ crash.job-stalled
    B │ crash.began    run #2  invocationId=inv_mtgycfut1  attemptId=att_…4037_1  instance=proc_eu7gta
    B │ crash.finished run #2
      │ body ran 2 times · job completed · one accepted outcome

Four things it settles.

**Recovery works unattended.** The queue notices the stall, redelivers, and a
replacement worker runs the invocation to completion. Nothing had ever tested
that against a process that stopped existing rather than shutting down.

**The body ran twice, and the promise held anyway.** Attempt 1 executed three of
its twenty seconds before dying; attempt 2 ran fully. One accepted outcome, one
completed job. This is exactly what "runtime advancement exactly once, not effect
exactly once" means, now measured rather than asserted — and it is the reason
the promise has to be stated at that level.

**The lease is what let the replacement in.** Attempt 1's claim lapsed and was
never released, because a killed process releases nothing. Attempt 2's `begin`
found no live claim and took a fresh one, which is the intended path and the
reason the lease exists at all.

**The attempts are now distinguishable.** Same `requestKey` and `traceId`,
different `invocationId`, `attemptId` and `instance`. Before the logging work
these were two interleaved streams of prose with no way to tell which process
wrote which line — the question this test asks could not have been answered from
the evidence.

What it does **not** test is the fence: attempt 1 is dead, so it never returns to
complete over attempt 2. Scenario 2 below — a slow attempt whose lease lapses
while it is still alive — needs two runtimes racing one key rather than a kill,
and is still unrun.

## Scenario 2, run — it found a defect, then verified the fix

`apps/todo-start/crash/crash-fence.ts` runs the scenario 1 could not reach: attempt 1
stays alive and outlives its own lease. Two runtimes, one
Redis, a 1.5s lease and an 8s action.

    attempt-1  returned  { ranBy: 'attempt-1', run: 1 }
    attempt-2  returned  { ranBy: 'attempt-2', run: 2 }
    body ran             3 times
    replayed outcome     { ranBy: 'attempt-2', run: 3 }

Three runs for one request key, and the replay ran the work a third time instead
of returning a stored outcome. The control isolates the cause: the same script
with the action safely inside its lease runs the body **once**, hands attempt 2
attempt 1's stored result, and replays it. The only variable is whether the
action outlives `invocationLeaseMs`.

### The lease is a TTL on the claim, and nothing renews it

`PEXPIRE KEYS[1] leaseMs` in `begin` puts the lease on the claim record itself —
which is elegant, because the key's remaining life answers "is somebody still
running this" without a stored timestamp. But when it lapses the record does not
become stale, it **disappears**. So `complete` does `HGET` on a key that no
longer exists, finds no token, and silently records nothing.

> **An Action slower than `invocationLeaseMs` cannot record its outcome.**
> Idempotency does not degrade for it; it stops entirely, and says nothing.
> Every redelivery re-executes, forever.

`todos.execute` measured 24.5 seconds against a 60-second default, so the
reference app is inside it — with a 2.4× margin, and a three-step Todo runs its
steps sequentially and is not.

### A superseded attempt is not told, and is not stopped

The second half is the requirement scenario 2 states: _it must be rejected by
epoch, and the client must never see its outcome._ The rejection happens —
`complete` returns 0 for a stale token — but nothing acts on it. `complete` is
typed `Promise<void>`, so the runtime cannot tell, and the superseded attempt
returns its result to its caller and publishes its projections exactly as if it
had been accepted. Above, attempt 1 handed back `ranBy: 'attempt-1'` for an
outcome the runtime never accepted.

### What this says about the fix

The turn lease already solves the first half and is the precedent: it is renewed
on a timer, and _a holder that finds its own renewal refused has been taken over
and must abort_. An invocation claim should do the same — renewed while the
attempt is alive, so a long Action keeps its claim and a dead one still loses it.

The two halves have to land together. Making a superseded attempt fail without
renewal would turn every Action slower than its lease from silently
non-idempotent into loudly broken, which is worse. With renewal, the failure is
correct: an attempt that lost its claim genuinely should not report success.

That required a change to `IdempotencyStore`: conditional `renew`, and
`complete` returning whether the fence accepted the outcome, across core and
`@praxem/redis`. Both landed together.

The same real-Redis harness now produces:

    attempt-1  returned  { ranBy: 'attempt-1', run: 1 }
    attempt-2  threw     Request is already in flight
    body ran             1 time
    replayed outcome     { ranBy: 'attempt-1', run: 1 }

The 8-second Action renewed its 1.5-second lease until completion. The second
runtime could not take it over merely because the original TTL interval had
elapsed, and replay returned the accepted result without a second execution.

Unit tests separately force the path elapsed time no longer reaches: renewal or
completion refusal. In both cases the old attempt is marked superseded, cannot
return success, and records no projection intent. That separation matters:
renewal handles healthy slow work; the completion verdict remains the final
authority when a process stalls, loses Redis, or resumes after takeover.

The boundary remains precise. This fence protects Praxem's accepted outcome and
projections. It cannot retract an email, payment, or arbitrary database write an
Action performed before losing ownership. Those effects need their own
idempotency key or a downstream store that checks a fencing token.

## Scenario 5, run — the outbox is a real recovery mechanism

`apps/todo-start/crash/crash-projection.ts` runs it. Worker A's backplane accepts
`publish` and never answers — which is what an unresponsive Redis looks like
from inside a process — so the store write commits, the projection intent is
appended, and delivery is still in flight when A is SIGKILLed. A second process
shares the outbox. The watcher subscribes through its own connection, so
"was it published" is observed from outside both workers rather than inferred
from a queue being empty.

    outcome committed by A          true
    pending after A was killed      2
    published before A was killed   0
    published after B started       1
    pending at the end              0

The prose held. A projection stranded by a dead process is delivered by its
replacement, unattended, because the outbox is a shared index rather than
per-process state and any runtime with projection retries running will drain it.
Reverting worker B's retry interval leaves both records pending forever, which
is the check that the pass means something.

Worth naming what this does **not** show. The gap between committing the domain
write and appending the intent is still open — A died after both, not between
them. That window is the dual write this note has already said an authoritative
journal or an application outbox has to close, and no amount of retrying the
outbox addresses it.

## Crash before the Action begins, run — the claim outlives the process

`apps/todo-start/crash/crash-claim.ts` runs the one case in
`praxem-runtime-boundary.md`'s crash model that none of the others reach. It is
not one of the six above, and that is the point: four of the six are about an
attempt that reached the body, and the two that are not — the double claim, and
the deploy as this branch re-ran it — still leave this one unasked.

The window is narrow and entirely real. `invoke` calls `store.begin`, which
writes a claim with a lease, and only then composes middleware and calls the
Action. A process that dies in between releases nothing — a killed process runs
no `finally` — so the claim stands for the whole of `invocationLeaseMs` with
nothing alive to renew, complete, or release it. Every redelivery in the
meantime is told `in_flight` and refused.

Worker A dies inside app middleware, which is the cleanest place that window is
addressable from outside core: the chain is composed after `begin` returns
`fresh` and called before `action.execute`. (`action.context` at
`runtime.ts:727` sits in the same window and would serve; middleware is
app-level and reads as a policy layer, which is what makes it the honest place
to stage a crash rather than a facility that pretends to build something.) The same crash runs twice, varying
only the lease, because one run cannot distinguish "the runtime recovers" from
"the runtime happened to be configured well".

                                lease 60000ms   lease 2000ms
    claim left by the crash        56000ms         none
    the Action body ran               0             1
    job state                      failed        completed
    job attempts made                 3             1
    at the end               25988ms of lease   stored outcome

The left-hand column is the default `invocationLeaseMs`, which is what an
application that has never thought about this is running. The work was
accepted, claimed, never executed, and the queue gave up — while the claim that
refused it still had twenty-six seconds to live. Nothing is corrupt and nothing
ran twice; the invocation simply did not happen, and the only trace is a
dead-lettered job whose failure reads `is already in flight`.

**Whether the work ever runs is a race between two numbers nobody sets
together.** `invocationLeaseMs` is chosen for how long an Action may run. The
queue's retry budget is chosen for how many times a failure is worth repeating.
They are configured in different files by different reasoning, and their
relationship decides whether a crash in this window costs a few seconds or the
invocation. The right-hand column changes only the lease and the same crash
recovers on the first redelivery.

**The runtime knows this refusal is retryable and has no way to say so.** It
arrives as `RuntimeError('conflict')` (`runtime.ts:604`) and a schema mismatch
as `RuntimeError('validation_failed')` (`runtime.ts:1534`) — two distinct codes,
for two opposite situations. Waiting fixes `in_flight` and cannot fix a
mismatch. But `runJob` rethrows whatever it gets and no runner reads
`error.code`, so both reach the queue as one undifferentiated failure: the
budget is spent on the refusal where patience was the whole answer, and spent
identically on the one where patience is guaranteed to fail. The distinction
already exists in the runtime and dies at the boundary, which is a smaller and
more fixable thing than the missing distinction it looked like. It is the same
gap `praxem-contract-restoration.md` reaches from the other direction.

**The lease is doing two jobs, and renewal already separated them.** It bounds
how long an attempt may hold the key, and it bounds how long a crashed intent
stays blocked. Before renewal landed those had to be one number, and it had to
be generous enough for the slowest Action — which is where a 60-second default
comes from. Renewal removed that constraint: `crash-fence.ts` runs an
eight-second Action under a 1.5-second lease and it completes, because a healthy
attempt extends its own claim. What the default still buys, then, is recovery
latency after a crash and nothing else. Shortening it is the cheap honest fix,
and it is available now only because scenario 2's repair landed first.

## The claim that outlived the process, repaired

Both findings above are fixed, and the cheap fix turned out not to be the one
that mattered.

Shortening the lease was measured first and does not close it. The default
became ten seconds, and the harness's own retry budget — a three-second lock,
then three attempts two seconds apart — is exhausted at about five. A lease
short enough to lapse inside _that_ budget would have to be shorter than several
Actions legitimately take to start. Tuning one number against another that lives
in a different file, chosen by different reasoning, was the defect; picking a
better pair of numbers is not a repair, it is the same race with nicer odds.

What closes it is the second finding. A refusal now says whether repeating it
can help — `retryable` on `RuntimeError`, defaulted per code by
`retryableForCode` in `@praxem/protocol` so the answer lives next to the code
rather than at thirty throw sites, and overridden at the two `conflict` sites
that need it: a reused request key is `false`, a contended one `true`. It also
says _when_, which is what turns advice into an action a queue can take. The
claim is leased, so the refusal has a bound, and `retryAfterMs` carries it.

Three values rather than two, and the third is the one that keeps this from
regressing anything. `false` is terminal, `true` with a bound is deferrable, and
`undefined` — every `action_failed` and every `internal` — is the runtime
declining to guess, so the driver's existing policy stands untouched. Reading
`undefined` as terminal would have dead-lettered every transient failure the app
used to survive.

`deliver` in `apps/todo-start/src/server/jobs.ts` is the whole translation, and
the payoff is in which BullMQ verb each case reaches:

| the runtime says                   | BullMQ               | costs an attempt      |
| ---------------------------------- | -------------------- | --------------------- |
| `retryable: false`                 | `UnrecoverableError` | no — dead-letters now |
| `retryable: true` + `retryAfterMs` | `moveToDelayed`      | **no**                |
| `undefined`                        | rethrow              | yes, as before        |

That middle row is the repair. Waiting out a claim is not a failed attempt, so
the work no longer races the budget — it defers until the claim can have lapsed
and tries again, bounded by `MAX_DEFERRALS` so a key held forever still ends up
somewhere a person will see it.

Re-run, the same crash on the same two leases:

                                  lease 10000ms    lease 60000ms
    claim left by the crash          6006ms          56003ms
    the Action body ran                1                0
    job state                      completed        delayed
    job attempts made               1 of 3           0 of 3
    times deferred                     1                1
    at the end                  stored outcome   25989ms of lease

The right-hand column is the same lease that used to lose the work, and it is
the one worth reading: `failed` became `delayed`, and three attempts of three
became **zero**. Nothing recovered inside the harness's thirty-second window,
because a minute-long claim cannot lapse inside one — but the work is late
rather than gone, which is the only property that was ever in question. The
left-hand column is the new default, where the crash costs one deferral of
latency and nothing else.

`deferrals` is asserted, not just the outcome. A redelivery that happened to
arrive after the lease lapsed would recover too, and would pass a check on "the
body ran once" while proving nothing about the mechanism.

The harness consumes with the app's own `deliver` rather than a second copy of
it, which is the same argument as the runner port: the scenario is about what a
driver does with a refusal, so a private implementation here would measure the
harness. And the mapping is the driver's, not core's — Praxem says whether
repeating is capable of helping, BullMQ owns how many times and how far apart.

One thing this does **not** fix, and should not be read as fixing: a deferral
waits the _configured_ lease rather than what is left of the holder's, because
`begin` reports that a claim is live without reporting when it expires. It
over-waits by up to one lease. Closing that means the idempotency port returning
a remaining time, which touches core and `@praxem/redis` together, and buys
latency rather than correctness.

## The six, answered

The note said: if the design answers all six in prose, it is ready to build.

**1. Attempt 1 executes the domain effect, then dies before recording an
outcome. Attempt 2 takes over.** _(Run — see "Scenario 1, run" above. The
prose held.)_ The invocation advances once, because
advancement is `attempt.completed` accepted at the current epoch and only one
attempt holds it. The domain effect happened twice, and Praxem does not pretend
otherwise — this is the third row of the promise table. What the plugin gets is
the attempt id and the count: `ctx.attempt` carries `{ id, number, epoch }`, so
an action that calls a payment provider can pass an idempotency key downstream
and a first-attempt-only branch is expressible. The runtime's job is to make the
retry _visible_, not to prevent it.

**2. Attempt 1 is slow, its lease lapses, attempt 2 completes, attempt 1
returns.** _(Run twice — see "Scenario 2, run" above. The first run falsified the
design; the second verified the repair.)_ A healthy attempt renews before its
lease lapses, so elapsed time alone cannot produce attempt 2. If ownership is
actually lost, conditional renewal aborts the Action and conditional completion
is the final fence. Projection intent is downstream of that accepted completion,
so the stale attempt neither returns success nor publishes. The future journal
moves the same rule from a keyed token to a monotonic invocation epoch.

**3. An invocation pauses for approval, the app deploys, the input schema
changes.** _(The pause is withdrawn, so this is now "a queued invocation crosses
a deploy". Run — the Action is validated against the installed schema rather
than the accepted one, and the work is dead-lettered. Loud, and wrong.
→ `praxem-contract-restoration.md`)_ Fail loudly, and pin nothing. The journal records the action version
at `attempt.started`; on resume the runtime compares it to the installed version
and, if they differ, appends `resume.refused` with both versions rather than
guessing. Migration is a per-action opt-in (`since` / `migrate` from the plugin
versioning note), not a default — a runtime that silently migrated an approval's
input would be changing what a human approved. Pinning to a worker revision is
rejected: it means keeping every deployed version alive to drain approvals, and
approvals are exactly the thing that sits for days.

**4. An invocation is cancelled while paused.** No longer a scenario for this
design: an invocation is never paused. What remains is cancelling one that is
_running_, which is `cancelled(epoch)` — valid from `running`, terminal, and
authorized against the principal the invocation runs as rather than against
whoever holds the id. A cancel racing a completion is settled by the epoch: one
appends, the other is refused and told why. A wait that a developer built out of
several invocations is cancelled by whatever coordinates them, which is the
same place the wait lives.

**5. A journal write succeeds and its publication fails.** _(Run — see
"Scenario 5, run" above. The prose held.)_ The next reader sees
the same execution state because it reduces the log rather than reading a cache
the publisher was supposed to update. Live delivery is recoverable only if the
publisher tails the journal from a durable cursor, or if projection intent was
written atomically with the event. A separately appended outbox record leaves a
crash window and does not satisfy this scenario. Publication is idempotent by
event id, so replaying from the last acknowledged cursor cannot duplicate a
visible transition.

**6. Two hosts claim the same invocation in the same millisecond.** Exactly one
`attempt.started` is accepted at the current epoch; the append is conditional,
the same way `SET NX` already is. The loser reads the accepted append and learns
which host holds it and at what epoch — it does not guess, and it does not
retry blindly into a lease it cannot win.

Scenario 1 was called the one that decides whether the promise is stated
correctly. It does, and the answer is that the promise must name the _runtime's_
advancement rather than the domain's effect — which is the sentence at the top of
this note, and the reason it is worth building.

## Research behind the lease rule

The implementation follows three independently useful precedents:

- [Redis distributed locks](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)
  requires extension to compare the holder's unique token and explicitly warns
  that long-running work also needs fencing. Renewal supplies liveness for a
  healthy Action; the conditional completion verdict is Praxem's runtime fence.
- [BullMQ's delivery notes](https://docs.bullmq.io/bull/important-notes) describe
  at-least-once processing, periodic lock renewal, stalled recovery, and the
  possibility of double execution. That is why the crash test counts body runs
  separately from accepted outcomes.
- [Restate's architecture](https://docs.restate.dev/references/architecture)
  rejects late work from stale epochs and only returns a result after its result
  event is committed. Praxem borrows that ownership rule without importing
  durable continuation into an Action.

These sources support the mechanics, not a stronger promise. A random ownership
token can fence Praxem's own idempotency transition; it is not automatically a
monotonic fencing token understood by a database, payment provider, or mail
service.

## What this note does not decide

The boundary it sits inside. `praxem-runtime-boundary.md` is the guardrail every
runtime addition has to pass, and it gates this one twice: an execution journal
must have a named durable authority, and the crash model comes before another
API method. Both are compatible with the decision above; neither is satisfied by
it.

## Footnote

This note deliberately does not propose a schema. The runners note already has
one, and the useful next step is not a second draft of `InvocationRecord` — it is
deciding whether state is a record with transitions or a log with a reduction,
because everything else follows from that and the two notes currently assume
different answers.

_Answered above. The runners note's `InvocationRecord` should be read as the
reduction, not the storage._
