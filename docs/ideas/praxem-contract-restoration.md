# Contract restoration

Status: design argument with the failing case measured. Not built.

> **A durable invocation is bound to the contract under which it was accepted.**
>
> Not: a durable invocation is valid if the latest deployment happens to accept
> it.

The second sentence is what Praxem does today, and it means the past can change.
A deploy that tightens an input schema retroactively invalidates work the
runtime had already taken responsibility for.

This is not a validation problem wearing a versioning costume. It is the other
way round.

## The measurement

`apps/todo-start/crash/crash-schema.ts` enqueues a job carrying `{ title }` — what the
installed Action accepted at the time — then deploys an Action requiring
`{ title, priority }` and lets a worker running that version consume it.

    the Action body ran            0 time(s)
    job state                      failed
    job failure                    priority: Required
    worker said "validation"       true
    worker named the action        true
    worker named the missing field true

Two things are true at once, and separating them is the whole point.

**The observability is good.** Nothing is silent. The body never half-ran, the
job is dead-lettered rather than dropped, BullMQ records the reason, and the
structured log names the action, the job and the missing field. The question
this scenario was written to ask — loud or quiet — has a good answer.

**The behaviour is still wrong.** Praxem accepted that work under a contract where
`{ title }` was sufficient, and then refused it because of a deploy the work had
nothing to do with. The invocation did not become invalid; the runtime changed
its mind about a promise it had already made.

And the work is unrecoverable in place. An operator can see the failure but
cannot re-run it without redeploying the old schema or hand-editing the payload.

One secondary observation: validation failure is not retryable, and nothing says
so. With `attempts: 3` this job would fail identically three times, burning a
retry budget on something that cannot succeed.

## Three cases, and only one is open

### 1. Already committed — settled, and correct today

    invoke → execute → commit → crash before projection

Schema evolution is irrelevant here, and the code already agrees. A completed
claim returns from `invoke` before `run` is ever called, so the stored outcome is
replayed without the input meeting the installed schema at all. Nothing to do.

### 2. Accepted but not yet executed — the live gap

    10:00  schedule todos.create, validated against v1
    10:30  deploy v2
    11:00  the job executes

At 10:00 the runtime said _I have accepted this as `todos.create@1`_. At 11:00 it
should execute against v1 semantics. `Job` carries `actionId`, `input`,
`principal`, `trace` and `thread` — and no version, so it cannot.

### 3. Paused across a deploy — dissolved

This was the hardest case, and Praxem no longer has it. `paused` was withdrawn
because approval is an AI concern rather than an invocation one: an Action runs
and ends. Without a pause there is no continuation state, no checkpoint and no
partially-produced effects to carry across a deploy.

Which retires a distinction that would otherwise have been necessary — between
migrating an _input_ and migrating a _continuation_, because input compatibility
does not imply execution compatibility. That remains true, and it now has no
subject in Praxem. If a pause ever returns, the distinction returns with it.

## What to persist, and what not to

Not the schema. An invocation carrying a serialized Zod object is the wrong
abstraction and ties durable data to a validator's internal representation.

Persist contract _identity_:

```ts
{
  actionId: 'todos.create',
  actionVersion: 2,
}
```

Optionally a fingerprint of the declared input, which guards a different
mistake — changing a contract without bumping its version:

    Action "todos.create@3" has changed its contract.
      recorded fingerprint AAA
      installed fingerprint BBB
    Increment the action version.

That guard is worth wanting and is not free: comparing a fingerprint _across
deploys_ means somewhere durable that remembers version 3 was AAA, which is a
registry. `praxem-plugin-registry-and-versioning.md` §1 already notes that plugin
ids are never checked for uniqueness and that this becomes a real
last-write-wins bug the moment anything is keyed by them. A fingerprint registry
is exactly such a thing, and should not be built before that is.

## Two validation moments, deliberately different

**At the boundary**, a new invocation resolves the currently active version,
validates against it, and records it. The version becomes part of the
invocation's durable identity, not a lookup performed later.

**At restoration**, the runtime resolves the _persisted_ version — or migrates
from it — rather than asking whether today's schema happens to accept yesterday's
input.

Calling the second one "recovery" or "validation" is what makes it easy to write
`action.input.parse(job.input)` and feel finished. It is neither. It is
restoring a contract, and the vocabulary should say so.

## The mechanism already exists in another note

`praxem-plugin-registry-and-versioning.md` §4 proposes `version` plus `since` and
`migrate: { 1: v1ToV3 }` for **part schemas in a persisted thread log**, with a
table that already says: migrate forward through the declared chain; refuse a log
newer than the running code; fail loudly at claim time when no migration is
declared, before any effect runs.

That is this design, on a different durable surface. The note even says
`runners.md` "already establishes that action and context versions must be
checked before a queued invocation executes" — and nothing does.

So this is not new machinery. It is one mechanism applied to the second place
Praxem keeps durable data, and three notes arriving at the same shape
independently is the strongest argument for it.

## Where the boundary falls

```text
plugin owns    the schema, its evolution, its migrations, domain behaviour
Praxem owns      recording the accepted version, detecting a mismatch,
               deciding whether replay is legal, running declared migrations,
               validating the migrated input, refusing unsafe restoration,
               and journaling all of it
```

Which fits what the invocation already is. It captures what work was requested,
who requested it, and under which trace — and should also capture the version of
the contract under which Praxem accepted responsibility.

## What it costs

- Actions gain a `version`, which every existing action has to acquire.
- `Job` gains `actionVersion`, and `schedule` records the version in force.
- The runtime resolves an action _by version_, so more than one version of an
  action has to be reachable at once — which is a registry question, not a
  validation one, and the largest hidden cost here.
- A migration chain per action, and somewhere to declare it.

## What to do first

Not any of the above. The measurement says today's behaviour is loud and wrong,
so the cheapest honest improvement is to stop the loss without inventing a
version system: a validation failure on a queued invocation is not retryable and
should say what happened rather than burning a retry budget.

Then decide whether `version` belongs on the action or the plugin —
`praxem-plugin-registry-and-versioning.md` §4 lists that as open, and answering it
once serves both surfaces.

→ `praxem-plugin-registry-and-versioning.md` §4, `praxem-execution-journal.md`,
`praxem-runtime-boundary.md`
