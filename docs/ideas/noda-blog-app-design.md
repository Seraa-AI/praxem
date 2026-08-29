# A collaborative blog, designed against Noda as it is

Design note, 2026-08-29. Branch `feat/redis-storage`.

The product: a blog where an author writes a post, a second author works on it at
the same time, and an AI works on it alongside both of them — through a
conversation attached to the draft. Posts are created, updated, published,
unpublished and deleted. A schedule generates draft posts unattended and reviews
them before a human sees them. Background work runs on Temporal.

This is a design, not an implementation. Every claim about Noda points at code in
this repo, and where the design needs something Noda does not have, §14 says so
rather than assuming it.

---

## 1. What is already true, and therefore not designed here

Reading `docs/internals.md` and the reference app, most of a collaborative editor
is already a property of the runtime rather than something this app writes:

| Need                                                  | Already answered by                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| Two windows see the same record change                | resource projection at the commit boundary (`store.ts`, `runtime.projectChange`) |
| A list refreshes when a record joins or leaves it     | derived collection membership (`memoryStore({ collections })`)                   |
| An AI's edits are ordinary edits                      | `descriptor.call` goes through `invoke` (`tools.ts`, `server/agent.ts`)          |
| A conversation about the work, durable and replayable | threads, cursors, `readFrom` (`thread-runtime.ts`, `session.ts`)                 |
| Streaming an AI answer without quadratic log growth   | text deltas (`ThreadWriter.text`)                                                |
| Live status that leaves no trace                      | transient parts (`definePart({ transient: true })`)                              |
| Two turns never interleave in one thread              | the turn lease (`ThreadStore.acquireTurn`)                                       |
| Scheduled work runs as the person who scheduled it    | `Job.principal` captured at schedule time (`jobs.ts`)                            |
| A retried delivery does not run the work twice        | the job id becomes the request key (`idempotency.ts`)                            |
| Who may read or add to a conversation                 | `ThreadAccessPolicy` (`thread-definition.ts`)                                    |

So the design work is concentrated in three places: **a document model that
survives two writers**, **a publishing lifecycle with honest delete semantics**,
and **Temporal as the driver under work that is genuinely multi-step**. Everything
else is declaration.

---

## 2. The one thing Noda does not give us

Noda's client cache holds **one canonical snapshot per identity**, and a
projection must be a whole resource — a partial payload is dropped rather than
allowed to narrow the record (`cache.ts`, internals §7). There is no field-level
merge, no CRDT, and no optimistic layer; `TODO.md` lists optimistic layering as
blocking real use.

Put the body of a post in one `content` field on one `post` resource and all
three of those bite at once:

- Two people typing produce two whole-record writes a second apart, and the later
  one silently discards the earlier one's paragraph.
- The AI streaming a rewrite into that field publishes twenty snapshots of a
  half-written document to everyone watching.
- Every keystroke is a server round trip, because there is nowhere honest to put
  an unacknowledged local change.

None of that is a bug in Noda. It is the cost of the invariant that makes the
cache small and correct, and the right response is to pick a document model whose
grain matches it.

That invariant now has a name and a rule: a resource schema is a projection
contract rather than a table definition, and `returns` is a promise that what it
names are _complete_ resources. A block's row may carry an embedding, a lock
token or a moderation score; the block resource carries what a reader may see.
A summary — a post list that wants titles without bodies — either declares
nothing and stays raw data, or is its own resource type.
→ `noda-resource-projection-contract.md`

That invariant now has a name and a rule: a resource schema is a projection
contract rather than a table definition, and `returns` is a promise that what it
names are _complete_ resources. A block's row may carry an embedding, a lock
token or a moderation score; the block resource carries what a reader may see. A
summary — a post list wanting titles without bodies — either declares nothing and
stays raw data, or is its own resource type.
→ `noda-resource-projection-contract.md`

**Decision.** A post's body is not a field. It is an ordered collection of
**blocks**, each its own resource with its own identity and version, and the
canonical text of a block only ever changes at an action's commit boundary.

Three consequences, each of which buys back one of the problems above:

- **The unit of conflict becomes a paragraph, not a document.** Two people editing
  different paragraphs never contend. Two people editing the same paragraph
  contend, and are told so (§8) rather than one of them losing work.
- **The AI's in-progress writing lives in the thread, not in the document.**
  Streaming already has a home — the transcript — and it is the home where
  half-finished text is expected and where a reader can watch it arrive. A
  proposal becomes canonical only when someone accepts it, which is one action,
  one commit, one projection.
- **Local typing needs a buffer, not a layer.** An editor already owns its text
  while the caret is in it. §8 states the rule precisely so it is not folklore.

This is deliberately **not** real-time character-by-character co-editing. Getting
that means a CRDT and a second synchronization path that Noda does not have and
should not grow for one app. Block-grained editing with visible conflict is what
this runtime can support honestly today, and it is what the product actually
needs: two authors and a model working on a draft, not thirty cursors in a
Google Doc.

---

## 3. Domain model

Four resources. All are org-scoped by the store, as `memoryStore` already is.

### `post` — the thing that has a URL

| field          | notes                                                                       |
| -------------- | --------------------------------------------------------------------------- |
| `id`           | identity                                                                    |
| `slug`         | unique per org; assigned at create, immutable after first publish           |
| `title`        | one field, one writer at a time — small enough to be last-write-wins        |
| `excerpt`      | optional; generated by the review job when absent                           |
| `status`       | `draft \| in_review \| approved \| scheduled \| published \| archived`      |
| `authors`      | userIds who may edit. The access policy reads this and nothing else         |
| `origin`       | `human \| generated` — a generated draft is labelled forever, not just once |
| `threadId`     | the workspace conversation for this draft (§7)                              |
| `publishedAt`  | set once; the read path for the public site keys off it                     |
| `scheduledFor` | when a scheduled publish will fire — **on the resource**, not in a browser  |
| `runId`        | the Temporal workflow currently acting on this post, when one is (§10)      |
| `updatedAt`    | the version. `defineResource` already falls back to it                      |

`scheduledFor` and `runId` are on the resource for the reason `todos.schedule`
puts `scheduledFor` on the Todo: _anything a user can observe about a run belongs
to the resource_, so the countdown appears in every open window, survives a
reload, and disappears because the post changed rather than because a component
knew about a timer.

### `block` — a paragraph, heading, image or code fence

| field       | notes                                                     |
| ----------- | --------------------------------------------------------- |
| `id`        | identity                                                  |
| `postId`    | parent                                                    |
| `rank`      | a fractional-index string (lexorank-style) giving order   |
| `kind`      | `paragraph \| heading \| quote \| code \| image \| embed` |
| `text`      | the content                                               |
| `lockedBy`  | optional `{ userId, until }` — a soft claim, see §8       |
| `updatedAt` | the version, and what an update is checked against        |

**Why `rank` is a string and not an index.** An integer position means an insert
rewrites every sibling below it: a fan-out of updates for one keystroke, and a
guaranteed lost-update race the moment two people insert at the same place. A
fractional index makes an insert a single-row write and a move a single-field
update, which also keeps derived collection membership honest — a block never
changes which collection it belongs to just because a neighbour moved.

Collections, declared on the store the way `todos` declares its two:

```
blocks: (block) => [`post.blocks:${block.postId}`]
posts:  (post)  => ['posts.all', post.status === 'published' ? 'posts.published' : 'posts.drafts']
```

A post moving from `draft` to `published` therefore invalidates both lists it
touches, with nobody asking — the mechanism `todos.move` already exercises.

### `review` — what a critique found, kept

| field        | notes                                                               |
| ------------ | ------------------------------------------------------------------- |
| `id`         | identity                                                            |
| `postId`     | subject                                                             |
| `verdict`    | `approve \| revise \| reject`                                       |
| `findings`   | `[{ blockId?, severity, message, suggestion? }]`                    |
| `reviewedBy` | `agent:<model>` or a userId — the same field either way, on purpose |
| `createdAt`  |                                                                     |

A review is a **resource, not just a thread part**. The thread is where the review
was said; the resource is what the editorial queue is a list of. A finding that
only exists as a part cannot be listed, filtered, or counted, and the queue would
have to re-read every transcript to build a dashboard.

### `suggestion` — a proposed change to one block

| field               | notes                                                |
| ------------------- | ---------------------------------------------------- |
| `id`                | identity                                             |
| `postId`, `blockId` | what it would replace (`blockId` absent = an insert) |
| `text`              | the proposed content                                 |
| `rationale`         | one sentence, shown next to the accept button        |
| `proposedBy`        | userId or agent                                      |
| `status`            | `open \| accepted \| rejected \| stale`              |
| `basedOn`           | the block's `updatedAt` when the suggestion was made |

`basedOn` is what makes a suggestion refusable rather than dangerous: if the block
moved on, accepting would silently overwrite an edit the proposer never saw. The
accept action compares and marks the suggestion `stale` instead (§8).

---

## 4. Plugins, and where the boundaries fall

Three plugins plus the existing `session` one.

**`blog`** — posts, blocks, the editing actions, the workspace thread. Owns the
`post` and `block` stores.

**`editorial`** — reviews, suggestions, generation and review scheduling, the
approval transition. Owns the `review` and `suggestion` stores.

**`publicBlog`** — reads of published posts only. No stores of its own; it reads
through `blog`'s actions via `ctx.invoke`.

The third one exists because of a detail in `middleware.ts`: `scope(rule, {
except: [plugin] })` exempts **by plugin reference**, not by action id, and the
app-wide `requireSession` rule is written as an exemption precisely so that a
plugin added next month arrives protected (internals §8c). An anonymous reader of
a published post is a legitimate exemption; `todos.list`-style blanket exposure of
the `blog` plugin is not. Splitting the public read surface into its own plugin
makes the exemption say exactly what it means:

```
middleware: [audit, scope(requireSession, { except: [sessionPlugin, publicBlog] })]
```

`when`/`unless` could express the same thing as an action-id predicate, and would
be worse: the list of "which blog actions are public" would live somewhere other
than the plugin whose whole job is being public, and would rot on the first
rename.

---

## 5. Actions

Effect is declared on every one of them, because `effect` is what the retry
policy, the idempotency requirement, cache reuse and cron eligibility all key off
(README, "Action effect"). The default is `mutate`, so only reads are marked.

### `blog`

| action            | effect | input                                        | notes                                                                |
| ----------------- | ------ | -------------------------------------------- | -------------------------------------------------------------------- |
| `list`            | read   | `{ status?, authorId? }`                     | `returns: 'post'`                                                    |
| `get`             | read   | `{ post: ref }`                              | `errors.notFound`, not a 500                                         |
| `blocks`          | read   | `{ post: ref }`                              | ordered by `rank`                                                    |
| `create`          | mutate | `{ title, origin? }`                         | creates the post, its first empty block, and its workspace thread id |
| `updateMeta`      | mutate | `{ post: ref, title?, excerpt?, slug? }`     | refuses a slug change once `publishedAt` is set                      |
| `insertBlock`     | mutate | `{ post: ref, after?: blockId, kind, text }` | computes `rank` between neighbours                                   |
| `updateBlock`     | mutate | `{ block: ref, text, expectedVersion }`      | §8                                                                   |
| `moveBlock`       | mutate | `{ block: ref, after?: blockId }`            | one field                                                            |
| `deleteBlock`     | mutate | `{ block: ref, expectedVersion }`            |                                                                      |
| `claimBlock`      | mutate | `{ block: ref, seconds }`                    | soft claim; §8                                                       |
| `publish`         | mutate | `{ post: ref }`                              | its own committed transition; §9                                     |
| `unpublish`       | mutate | `{ post: ref }`                              |                                                                      |
| `archive`         | mutate | `{ post: ref }`                              |                                                                      |
| `delete`          | mutate | `{ post: ref }`                              | refuses while `published`; §9                                        |
| `schedulePublish` | mutate | `{ post: ref, at }`                          | writes `scheduledFor`, starts a workflow                             |
| `reply`           | mutate | `{ text }`                                   | the thread's message action; the agent                               |

### `editorial`

| action             | effect | notes                                                                               |
| ------------------ | ------ | ----------------------------------------------------------------------------------- |
| `generateDraft`    | mutate | Writes a post and its blocks from a brief. The unattended entry point               |
| `review`           | mutate | Produces a `review` resource plus its findings; narrates into the workspace thread  |
| `suggest`          | mutate | Creates `suggestion` rows for a block or a range; the AI's normal way to touch text |
| `acceptSuggestion` | mutate | The only path from a suggestion to a block                                          |
| `rejectSuggestion` | mutate |                                                                                     |
| `approve`          | mutate | `in_review → approved`; the human gate                                              |
| `requestChanges`   | mutate | `in_review → draft`, with the review attached                                       |

### `publicBlog`

| action      | effect | notes                                                                                  |
| ----------- | ------ | -------------------------------------------------------------------------------------- |
| `bySlug`    | read   | 404 for anything not `published` — including `archived`, so an unpublish is not a leak |
| `published` | read   | the index                                                                              |

Two shapes worth calling out because they repeat patterns the reference app
already proved:

**`publish` is its own action, invoked nested, not a status write inside a longer
one.** `todos.start` and `todos.fail` exist for exactly this reason: an inline
write rolls back with whatever failed after it, leaving the read and every
subscriber agreeing the post is still a draft while the CDN has it. Publishing
must survive the failure of anything that follows it.

**`acceptSuggestion` is the only writer of block text on the AI's behalf.** The
agent gets `suggest` in its tool set and does not get `updateBlock`. That is one
line in the tool filter (`AGENT_ACTIONS` in `server/agent.ts` is the precedent),
and it is what makes "the AI cannot silently rewrite your paragraph" a property
of the system rather than a prompt instruction.

---

## 6. Parts

| part            | category      | transient | carries                                                            |
| --------------- | ------------- | --------- | ------------------------------------------------------------------ |
| `presence`      | `work`        | yes       | `{ userId, blockId?, state }` — who is where, right now            |
| `thinking`      | `work`        | yes       | a one-line status while a model works                              |
| `draftDelta`    | `content`     | yes       | the AI's text as it streams, before it is a suggestion             |
| `suggestion`    | `interaction` | no        | `{ suggestionId, blockId?, text, rationale }` — with accept/reject |
| `reviewSummary` | `content`     | no        | `{ reviewId, verdict, counts }`                                    |
| `blockChange`   | `work`        | no        | `{ blockId, by, kind: edited \| inserted \| removed }`             |
| `publishNotice` | `content`     | no        | `{ postId, url, at }`                                              |

Presence is transient for exactly the reason the todo progress bar is: a
cursorless event reaches whoever is watching now and is absent from every replay,
so a thread read back in six months does not contain "Ama is typing". That is not
a workaround; it is what `transient` was built for (internals §4).

`draftDelta` being transient and `suggestion` being durable is the same
distinction one level up: the _watching_ of a model writing is live-only, and the
_proposal it produced_ is the record. Reading the thread later should show what
was proposed and what was done with it, not a replay of the typing.

`suggestion` uses `PartCategory: 'interaction'`, which exists in `part.ts` and
which nothing currently uses. §14 covers what that costs today.

---

## 7. The workspace thread

One thread definition, `blog.workspace`, declared on the `blog` plugin:

- **parts** — the seven above, for documentation and client preloading. Not an
  allowlist; child actions from `editorial` legitimately write into it.
- **messages.action** — `blog.reply`, the agent. A message with no command is a
  request in words, and what answers it is a property of the work
  (`thread-definition.ts`).
- **access** — `read`, `participate` and `stop` all resolve to "same org, and a
  userId in the post's `authors`". Three separate answers because they are three
  separate questions, and the policy for `stop` matters here: cancelling a
  generation someone else started is a real action with a real cost.

**One thread per post, and this one is legitimate.** The runtime's rule is that a
resource does not own a thread merely because work can happen on it — but this
thread is not "work on a post", it is _the conversation between the two authors
and the model about this draft_, which has no other home and no meaning detached
from the post. The post carries `threadId` the way a Todo does today.

The honest caveat: thread `subject` and `runtime.startThread` are unbuilt
(`TODO.md`, "A thread definition's remaining half"), so the thread id is minted at
create time and stored on the post, exactly as `todos.create` does. When `subject`
lands, `post.threadId` becomes derivable and the field goes away.

---

## 8. How two people and a model share a draft

Five mechanisms, in the order a conflict escalates through them.

**1. Grain.** Most concurrent editing is two people in different paragraphs, and
at block grain that is not a conflict at all. This does most of the work, and it
is the reason the model in §2 was chosen over anything cleverer.

**2. The local buffer rule.** While a caret is in a block, that editor owns its
text: an incoming projection for that block is held, not applied, and shown as a
quiet "updated by X — reload this block" affordance. Outside the focused block,
projections apply immediately as they do everywhere else in Noda.

This is stated as a rule because the alternative is folklore. It is not optimistic
layering — nothing unacknowledged enters the cache, so the one-door invariant in
`cache.ts` holds. It is a view refusing to re-render from canonical state it is
actively superseding, which is a decision the _view_ is entitled to make.

**3. Version-checked writes.** `updateBlock` takes `expectedVersion` and compares
it to the block's `updatedAt` inside the invocation. A mismatch is
`errors.conflict` — a vocabulary that already exists (`runtime.ts`, `errors`) and
that the transports already map to 409. The client shows both texts and asks.

Refusing is the only answer that cannot silently do the wrong thing. Merging would
need a merge algorithm nobody specified; overwriting loses work; accepting
last-write-wins is overwriting with a nicer name.

**4. Soft claims.** `claimBlock` writes `lockedBy: { userId, until }` on the
block, projected like any other field, so the other author sees the paragraph is
being worked on before they start. It expires on its own — an expiry, not a
release, for the same reason the turn lease has one: the first process or person
to walk away must not block a paragraph forever.

Soft, deliberately. `updateBlock` warns about a live claim by someone else but
does not refuse it; the version check in (3) is the actual safety, and a hard lock
whose holder closed their laptop is a support ticket.

**5. The model never edits directly.** `editorial.suggest` writes `suggestion`
rows and a `suggestion` part; `acceptSuggestion` compares `basedOn` against the
block's current version and either applies it in one commit or marks it `stale`.
So the AI is a third collaborator with the weakest hand at the table, which is the
correct default for a participant that cannot be asked what it meant.

**Presence** rides the workspace thread as transient parts on a heartbeat. It has
no durability requirement and must not have one.

---

## 9. Publishing, unpublishing, deleting

```
draft ──insertBlock/updateBlock──▶ draft
draft ──submit──▶ in_review ──approve──▶ approved ──publish──▶ published
                     │                       │                     │
                     └──requestChanges──▶ draft                    │
                                                                    ├─unpublish─▶ draft
                                                                    └─archive───▶ archived
```

Three decisions.

**Publish is idempotent by request key.** It sets `publishedAt` only if unset, so a
retried publish — from a workflow activity, a double click, a redelivered job —
lands once. `publishedAt` is the record of _when it first became public_, and a
re-publish that moved it would silently rewrite history the RSS feed already
emitted.

**Delete refuses a published post.** `blog.delete` throws `errors.badRequest`
unless the post is `draft` or `archived`. Unpublish first, deliberately, then
delete. Two reasons: a hard delete of live content is not something to do by
accident from a chat message, and the client cache writes a **tombstone** on a
`deleted` change (`cache.ts`) — a tombstone refuses later updates for that
identity, so a delete-then-recreate at the same slug is a class of bug worth not
inviting.

The agent's tool description says the same thing the todo one does: confirm before
calling.

**Archived is not published, and the public read says 404.** Not 410 — a 410
asserts the resource is permanently gone, and an archived post can be unarchived.
Whether the public site wants a tombstone page is a product decision the read
action does not need to take.

**Scheduled publish** writes `scheduledFor` on the post and starts a workflow
(§10). The countdown appears in every open window because the post changed;
`publish` clears the field, so the countdown disappears for the same reason.

---

## 10. Temporal

### What Temporal is being asked to do, and what it is not

Noda's job port is one method — `enqueue(job, options) → jobId` — and a job is
_a deferred invocation_: an action id, its input, and the principal it runs for
(`jobs.ts`). The runtime deliberately owns validation, middleware, the commit
boundary, idempotency and projection, and deliberately does not own sequencing:
**an action returns a result, never a continuation.**

A workflow _is_ the continuation. So the split is clean:

| layer             | owns                                                               |
| ----------------- | ------------------------------------------------------------------ |
| Noda action       | one unit of domain work, and every guarantee around it             |
| Temporal workflow | the durable sequence between units, and waiting                    |
| Temporal activity | exactly one `runtime.invoke` / `runtime.runJob` call, nothing else |

Nothing but activity code touches the runtime, and no activity contains business
logic. That keeps workflow code deterministic, and keeps every guarantee an action
has from being bypassed by the thing scheduling it.

### The driver: `enqueue` on Temporal

`temporalJobs()` is a job driver declared on the application, not a factory handed
a half-built runtime:

```ts
// jobs.ts
export const jobs = defineJobQueue({
  name: 'temporal:noda-jobs',

  start: () => Client.connect({ address: process.env.TEMPORAL_ADDRESS }),

  enqueue: (client, job, options) =>
    client.workflow
      .start(RunNodaJob, {
        args: [job],
        taskQueue: 'noda',
        ...spreadIf('startDelay', options.delayMs),
        // The request key becomes the workflow id, which is what makes a
        // double-send start one workflow.
        workflowId: options.key ?? crypto.randomUUID(),
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      })
      .then((handle) => handle.workflowId),

  // Called only by the process that runs work. The driver receives a callback
  // into Noda rather than capturing a runtime it was constructed with.
  consume: (client, run) => {
    const worker = await Worker.create({
      taskQueue: 'noda',
      workflows: require.resolve('./workflows'),
      activities: { runNodaJob: (job, jobId) => run(job, jobId) },
    })
    void worker.run()
    return { close: () => worker.shutdown() }
  },

  stop: (client) => client.connection.close(),
})

// app.ts
export const app = defineApp({ plugins: [...], services: { db }, jobs, principal })
```

The queue moved off `createNoda` because `runJob` resolves an action id against
the whole application: a worker consuming any queue executes any action, so a
queue declared per plugin would be declared in one place and used from another.
→ `noda-api-shape.md`

- `enqueue` starts a `RunNodaJob` workflow with `job` as its argument,
  `startDelay: options.delayMs`, and **`workflowId: options.key`** when a key was
  given.
- `RunNodaJob` calls one activity, which calls the `run` callback the driver was
  given — which is `runtime.runJob(job, { jobId: workflowId })`.
- The returned workflow id is the job id.

Using the request key as the workflow id gives the same dedupe BullMQ gets from
`jobId`, through Temporal's workflow-id reuse policy — `RejectDuplicate` while
running, so `blog.schedulePublish` called twice in the same second starts one
workflow. And because the same key becomes the invocation's `requestKey`, a
redelivery replays the first outcome through the idempotency store rather than
publishing twice. Two independent mechanisms agreeing, which is the point of the
key being one value.

The application's `JobOptions` widen, as `todo-start` does today, to whatever the
driver actually accepts — a task queue name, a retry policy, a workflow id reuse
policy — so `ctx.schedule` calls are checked at the keystroke against what this
app's queue takes.

### Retry, and the one rule that must not be broken

`TODO.md`: _before commit, retry work; after commit, retry projection — never the
action._ Temporal's default retry policy would violate that on the first transient
failure.

The rule for activities that call Noda:

- An activity invoking a **read** action may retry freely.
- An activity invoking a **mutation** may retry **only when the invocation carries
  a request key**, because that is the only thing that makes replay return the
  first outcome instead of executing again.
- An activity invoking a mutation without a key is `maximumAttempts: 1`, and its
  failure is the workflow's to handle.

`effect` is already on every action and already reachable from the runtime, so
this is checkable rather than a convention — an activity wrapper can refuse to
configure retries for an unkeyed mutation, which is a much better place to find
out than at 3am.

### Cancellation

Temporal cancellation → the activity's cancellation → the `AbortSignal` handed to
`runtime.invoke`, which is what actions already check (`ctx.signal.throwIfAborted()`
in `todos.execute`).

The other direction matters more for this product: someone clicks stop in the
workspace thread. The thread's `stop` policy authorizes it, and the runtime bumps
the durable cancellation generation (`ThreadStore.requestCancellation`) — but the
generating workflow lives in Temporal and has to be told. Hence `post.runId`: the
stop path reads the workflow id off the post and cancels it. Recording it on the
resource, again, because a run a user can observe belongs to the resource.

### Long generation, heartbeats, and the turn lease

A generation activity that streams for two minutes must heartbeat, and while it
holds the thread's turn it must renew the lease (`ThreadStore.renewTurn`). Those
two intervals should be driven by one timer and one number: an activity that
heartbeats to Temporal but lets the lease lapse is precisely the double-execution
the lease exists to prevent, with both processes believing they are the one.

If `renewTurn` returns false, the activity stops — it does not finish and write.
The lease lapsing means somebody else may already be running this thread.

### Schedules

Temporal Schedules replace cron: a schedule starts `GeneratePostWorkflow` with a
brief and a principal. Two things to state, because both are easy to get wrong:

**Only `effect: 'mutate'` actions with an idempotency story are eligible to run
unattended**, per the README's own table. A schedule pointing at an unkeyed
mutation is a schedule that double-writes on its first retry.

**The principal is captured in the schedule, not invented at fire time.** A
scheduled generation runs as a specific service or editorial user with specific
authors-list membership, and the access policy in §7 will ask. A job that ran as
"the system" would quietly escalate — the rule `jobs.ts` already states.

The open risk: a principal captured at schedule time may be revoked before the
workflow that carries it finishes, and a long human-in-the-loop workflow (below)
can carry one for days. The mitigation is to re-resolve the principal in the
activity from a durable subject id rather than trusting the serialized copy — which
needs the session contract `docs/ideas/auth-ideas.md` describes and `TODO.md`
lists as missing. Until then, this is a known hole, written down.

### Worker topology

Three processes, one app graph:

```
web      createNoda({ jobs: temporalJobs({ consume: false }) })   HTTP + sockets
worker   createNoda({ jobs: temporalJobs({ consume: true  }) })   Temporal worker, same app, same storage
temporal the Temporal service + its own persistence
```

The web/worker split is the one `TodoRuntimeOptions.consume` already models, and
the property worth keeping is the one `server/jobs.ts` names: a plugin cannot tell
which process it is running in, so there is no worker-shaped code path to drift.

**This split requires the shared backplane.** With the in-memory backplane, work
done in the worker projects to nobody: the post changes in the database and no
browser hears about it. That is the single dependency this whole design has on
the branch it is being written on (`feat/redis-storage`), and it is not optional —
"a schedule generates a draft overnight" is worthless if the morning's open tab
shows nothing until a reload.

---

## 11. The flagship workflow: generate, review, gate, publish

`GeneratePostWorkflow(brief, principal)`:

1. **activity** `editorial.generateDraft` — creates the post (`origin: 'generated'`,
   `status: 'draft'`), its blocks, and its workspace thread. Narrates into that
   thread, so the transcript opens with how the draft came to exist. Keyed on the
   brief id, so a retry does not produce two posts.
2. **activity** `editorial.review` — reads the blocks, produces a `review` resource
   with findings and a `reviewSummary` part. Moves the post to `in_review`.
3. **decision, in workflow code** — on `verdict: 'revise'` and under a revision
   cap, loop back to a `editorial.suggest` activity, then step 2 again. On
   `verdict: 'reject'`, archive and stop, with a thread line saying why.
4. **wait for a human.** The workflow waits on an `approved` / `changes_requested`
   signal, with a timeout of days.
5. **activity** `blog.publish`, then a final thread write: `publishNotice` with the
   URL.

Step 4 is where Temporal earns its place over BullMQ, and it is worth being
explicit about why: a job queue models "run this later"; it does not model "wait,
possibly for a week, for a person, and survive four deploys in between". A delayed
job cannot represent that state; a row plus a poller can, badly. A workflow _is_
that state.

**The bridge from the human back to the workflow.** `editorial.approve` is an
ordinary action — it commits the status transition — and _after_ it commits, a
signal goes to `post.runId`. Sending inside the invocation would be publishing
something a rollback then discards, the exact failure the commit boundary exists
to prevent.

Signals can still be lost, so the workflow does not rely solely on one: its wait
is a signal **or** a periodic reconciliation activity that re-reads the post's
status. If the status says `approved` and no signal arrived, it proceeds. That is
the same shape as the rest of this runtime's failure handling — when a participant
cannot know what is true, it asks again rather than guessing.

**Where the approval lives, honestly.** The right answer is the one
`docs/ideas/noda-execution-journal.md` proposes: an approval is _an invocation that
is paused_, and the part in the thread is a view of it. Nothing implements that
yet. So this design uses the interim that works with today's code — a `status` on
the post, an `interaction` part rendering the buttons, and an ordinary action
behind them. It is worth noting what the interim costs: the waiting state lives in
two places (the post's status and the workflow's wait), and reconciliation in step
4 is the price of that.

---

## 12. Authorization

Four layers, three of which already exist.

- **App middleware.** `requireSession`, exempting `session` and `publicBlog` (§4).
- **Plugin middleware on `blog`.** `requireAuthor`: loads the post named in the
  input and checks `principal.userId ∈ post.authors`. Plugin middleware is typed
  with that plugin's stores precisely so an ownership check can load the record it
  guards (internals §8c), and it runs for `list`/`resolve` too — a check that only
  guards actions leaves discovery reading other people's drafts.
- **Thread access policy.** `read`/`participate`/`stop` against the same authors
  list (§7). Enforced today: `topic.join` asks `runtime.canObserve`, which loads
  the thread and consults its definition.
- **Resource topics.** Not enforced. `TODO.md` is explicit: resource and collection
  topics authorize nothing, because no resource declares a read policy for
  `canObserve` to ask. Anyone with a socket can join `resource/post/<id>` and watch
  a private draft being written.

That last one is the difference between this design being demonstrable and being
shippable. §14.

---

## 13. What a reader sees when things go wrong

| failure                                        | what happens                                                                                                                            |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Two authors edit one paragraph                 | The second gets a 409 and both texts, and chooses. Nothing is lost silently                                                             |
| A suggestion is accepted after the block moved | Marked `stale`, not applied. The thread says so                                                                                         |
| The generating activity dies mid-stream        | Temporal retries the activity; the turn lease has lapsed or is re-acquired; partial `draftDelta` parts were transient and left no trace |
| `blog.publish` commits, then the workflow dies | The post is published. A retry replays the first outcome through the idempotency store                                                  |
| A mutation fails after writing                 | `resource.invalidated` to the topics; every open window re-reads rather than only the caller                                            |
| The worker cannot reach the backplane          | Work still happens and commits; nobody sees it live. Loud at boot, not silent                                                           |
| A deploy lands mid-workflow                    | Temporal survives it. **The thread log may not** — see §14, schema versioning                                                           |

---

## 13a. What this application composes to

Written out because the shape is the point: the same declaration runs as one
process or three, and nothing in it says which.

```ts
// db.ts — opened once, closed once, held only by stores
export const db = defineService({
  name: 'prisma',
  start: async () => {
    const prisma = new PrismaClient()
    await prisma.$connect()
    return prisma
  },
  stop: (prisma) => prisma.$disconnect(),
})

// blog/store.ts — the row is wider than the resource, on purpose
export function createBlogStore({ db }: { db: Service<PrismaClient> }): StoreFactory<BlogStores> {
  return ({ principal }) => ({
    posts: prismaPosts({ client: db(), principal }),
    blocks: prismaBlocks({ client: db(), principal }),
  })
}

// app.ts — what this application is
export const app = defineApp({
  plugins: [
    createBlogPlugin({ store: createBlogStore({ db }), inference }),
    editorialPlugin,
    publicBlogPlugin,
  ],
  services: { db },
  jobs, // Temporal, per §10
  principal, // the auth scheme is part of what this app is
})

// runtime.ts — how this deployment runs
export const noda = createNoda({ app, storage: redis(process.env.REDIS_URL) })
```

Three processes, one declaration:

```ts
await noda.run() // dev, and any deployment small enough to be one process
await noda.serve() // the web tier: enqueues, never consumes
await noda.work() // the Temporal worker: consumes, mounts nothing
```

The verb for the middle one is not settled (`noda-api-shape.md`). Everything
above it is unchanged between the three, which is the property that matters: a
blog that starts as one process and grows a worker tier does not recompose.

### What the editing path does _not_ get from a transaction

§8's block edits are several writes — a block's text, its version, sometimes an
ordering change on the post. It is tempting to want those in one database
transaction spanning the action.

They should not be. Noda's boundary is the invocation, not the database: an
action's outcome is accepted once and its projections publish after that, while
isolation belongs to the data layer. A block edit that needs two writes atomic
makes them atomic _inside one store call_. A generation that fails halfway
records a failure transition rather than unwinding one — which §11's gate already
does, and which is the same shape as `todos.fail`.

This matters more here than in a todo list, because §10's long generations are
exactly the case where holding a database transaction open would pin a connection
across an inference call.
→ `noda-api-shape.md`, `noda-services-and-roles.md`

---

## 14. What this design needs from Noda that Noda does not have

Ordered by what blocks the most. Each is already in `TODO.md`; what is new here is
what it costs _this_ app.

**Blocking.**

1. **Resource and collection topics authorize nothing.** A private draft is
   readable by anyone who can guess a topic name. This is the one that makes the
   difference between a demo and a product, and the shape of the answer already
   exists — it is filling in the `canObserve` branch for resources the way threads
   already did, plus a read policy on a collection.
2. ~~**A shared backplane.**~~ **Done** (`feat/redis-storage`). `@noda/redis`
   implements the backplane on pub/sub, the thread log on Streams, a durable
   outbox and `SET NX` idempotency. A projection published by the Temporal worker
   reaches a browser socketed to the web process — verified between two operating
   system processes rather than one talking to itself.
3. ~~**Cursors compared as strings.**~~ **Done.** Ordering lives in one function;
   a cursor is a monotonic sequence token and a store keeps its native ids
   internal. The Redis thread log makes the sequence _be_ the stream id, so
   `XADD key 41-0` yields cursor `41`.
4. **Schema versioning.** A workflow that waits days for an approval _will_ span a
   deploy — that is what it is for. A part whose schema changed underneath makes a
   log that fails on replay, in a worker, possibly after an irreversible effect.
   Temporal moves this from theoretical to certain.

Also done on that branch, and load-bearing for this design:

- **Cancellation crosses processes.** A stop is a durable generation in the store
  with pub/sub as prompt delivery, so a cancellation survives a lost notification
  — which matters here because Temporal workers reconnect, and Redis pub/sub is
  at-most-once. §10's cancellation story now has a mechanism under it.
- **A turn is leased.** Turns were ordered by an in-process promise chain, which
  orders them in one process. Two workers had two chains and could interleave a
  transcript nobody said. The lease makes the ordering a property of the thread,
  and a fence travels with every write so the log itself refuses a superseded
  holder. §8's "two people and a model share a draft" depends on this.
- **Turn state is stated, not inferred.** A message queued behind a long turn used
  to appear twenty seconds later; it now appears immediately, with the thread
  reporting `running` and `queued`. For an editor where a model may be mid-rewrite
  when someone types, that is the difference between "nothing happened" and
  "waiting behind the model".

**Costly but survivable.**

5. **No snapshot boundary on resource join.** An edit landing between the HTTP read
   and the topic join is missed, and self-heals only on the _next_ update. In a
   todo list that is a stale row; in an editor that is a lost paragraph until
   someone touches the block again. The fix has the same shape as the thread join
   boundary that already exists.
6. **No optimistic layering.** §8's buffer rule is a view-level workaround, and it
   is honest, but it is a rule every editor component has to keep rather than a
   property of the client.
7. **No `interaction` part machinery.** `PartCategory: 'interaction'` exists and
   nothing uses it, so accept/reject buttons are a renderer convention rather than
   a lifecycle. Works; drifts.
8. **No per-part status.** A failed review inside a running message has nowhere to
   live, so a partial failure in step 2 of the workflow reads as either fine or
   fatal.
9. **Thread `subject` and `startThread`.** The client invents thread ids and the
   post carries one; `subject` would make it derivable (§7).
10. **No session contract.** The captured-principal risk in §10 has no clean answer
    until one exists.

---

## 15. Build order

Each step is demonstrable on its own, in two browser windows, which is the same
test the reference app uses.

1. **`blog` plugin, blocks, no AI.** Create, insert, update with version check,
   move, delete. Two windows editing different paragraphs of one post. This proves
   the document model against the cache before anything else is layered on it.
2. **Publish lifecycle and `publicBlog`.** Publish, unpublish, archive, delete
   refusals, anonymous read of a published slug.
3. **The workspace thread.** Presence, `blog.reply` with the tool set filtered to
   read actions plus `suggest`. Two windows and a model in one conversation.
4. **Suggestions.** `suggest` → `suggestion` part → `acceptSuggestion` with
   `basedOn` checking. This is where the AI first changes canonical text, and it
   should be the step with the most scrutiny.
5. **Temporal driver.** Swap `todoJobs` for `temporalJobs`; `schedulePublish`
   through it, in-process worker first. Nothing else changes — that is the test.
6. **Split the worker out.** Requires the shared backplane. The observable
   property: a scheduled publish turns a post live in a window nobody is touching.
7. **`GeneratePostWorkflow`.** Generate → review → loop, no human gate yet.
8. **The approval gate.** Signal plus reconciliation, and the interim status model.

Steps 1–4 need nothing from §14. Step 6 needs the backplane. Steps 7–8 want the
authorization and schema-versioning items before anything real is written in it.

---

## 16. Open questions

- **Is block grain the right grain, or is the section?** A block per paragraph
  makes conflicts rare and lists long. Worth measuring against a real draft before
  committing the store shape.
- **Do suggestions need to span blocks?** A "tighten this section" suggestion
  touches four paragraphs, and modelling it as four independent suggestions means
  accepting three and leaving one incoherent. A suggestion group is probably a
  resource, not a field.
- **Does the public site read through Noda at all?** A published post is static;
  serving it through an action is convenient and puts a runtime in the hot path of
  every anonymous reader. Rendering to static output on publish is the other
  answer, and it changes what `publish` is.
- **Where does the RSS/webmention side effect live?** It is outbound and must
  happen after commit — which is what the outbox is, and which nothing currently
  uses for application side effects.
- **Revision history.** Blocks carry only their current text. A post's history is
  reconstructible from the thread and the suggestions, badly. If history is a
  product feature it is a resource, and it should be designed before the store
  shape sets.
