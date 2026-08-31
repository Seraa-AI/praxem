# A collaborative blog, designed against Noda as it is

Design note. First written 2026-08-29 against `feat/redis-storage`; revised after
services, runners, roles and the projection contract landed, and after the
execution journal was decided.

The product: a blog where an author writes a post, a second author works on it at
the same time, and an AI works on it alongside both of them — through a
conversation attached to the draft. Posts are created, updated, published,
unpublished and deleted. A schedule generates draft posts unattended and reviews
them before a human sees them. Long-lived background work runs on Temporal.

This is a design, not an implementation. Every claim about Noda points at code in
this repo, and where the design needs something Noda does not have, §18 says so
rather than assuming it.

---

## 0. What changed since the first draft

Five things landed that the first version of this note either worked around or
got wrong. They are listed here because most of the revisions below are
consequences of them.

| Landed                              | What it changes here                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------ |
| `defineService`, `services` on `defineApp` | A Postgres pool has somewhere to live. So does a CRDT server — §10                |
| `runners`, plural, by execution class | Temporal stops being "the queue" and becomes one class beside another — §12          |
| Roles: `start` / `run` / `work` / `mount` | The blog is **one process** on day one. The worker tier is a later entry point — §13 |
| `serves` on a store                 | The row/resource split is compile-checked, so §3 can rely on it rather than hope       |
| The execution journal, **decided**  | The approval gate has a named destination instead of an interim with no future — §16 |

Two things also went the other way. `memoryStore` is gone, so "it works in memory
until you need a database" is no longer available to this design: the reference
app now requires Postgres and fails loudly at boot, and this one should too.
And the invocation-oriented transaction is now the decided boundary — Noda
manages the lifetime of an invocation, not the correctness of a database — which
changes what §11 may assume about atomicity.

---

## 1. What is already true, and therefore not designed here

Most of a collaborative editor is a property of the runtime rather than something
this app writes:

| Need                                                  | Already answered by                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| Two windows see the same record change                | resource projection at the commit boundary (`store.ts`, `runtime.projectChange`) |
| A list refreshes when a record joins or leaves it     | derived collection membership (`resourceStore({ collections })`)                 |
| A store cannot serve less than its resource promises  | `serves` (`store.ts`), compile-checked                                            |
| An AI's edits are ordinary edits                      | `descriptor.call` goes through `invoke` (`tools.ts`, `server/agent.ts`)          |
| A conversation about the work, durable and replayable | threads, cursors, `readFrom` (`thread-runtime.ts`, `session.ts`)                 |
| Streaming without quadratic log growth                | text deltas (`ThreadWriter.text`)                                                |
| Live status that leaves no trace                      | transient parts (`definePart({ transient: true })`)                              |
| Two turns never interleave, across processes          | the turn lease and its fence (`ThreadStore.acquireTurn`, `renewTurn`)            |
| A stop that survives a lost notification              | durable cancellation generation (`requestCancellation`)                           |
| Scheduled work runs as the person who scheduled it    | `Job.principal` captured at schedule time (`jobs.ts`)                            |
| A retried delivery does not run the work twice        | the job id becomes the request key (`idempotency.ts`)                            |
| Who may read or add to a conversation                 | `ThreadAccessPolicy`, enforced by `canObserve` (`session.ts`)                     |
| A pool that opens once and closes once                | `defineService` (`service.ts`)                                                    |
| Which process consumes what                           | the entry point, and nowhere else (`noda.ts`, `ProcessRole`)                     |

So the design work is concentrated in four places: **a document model that
survives two writers**, **a publishing lifecycle with honest delete semantics**,
**two execution classes rather than one queue**, and **an approval that waits for
a person**. Everything else is declaration.

---

## 2. The projection contract, and why a post's body is not a field

Noda's client cache holds **one canonical snapshot per identity**, and a
projection must be a whole resource — a partial payload is dropped rather than
allowed to narrow the record (`cache.ts`, internals §7). There is no field-level
merge, no CRDT in core, and no optimistic layer.

Put the body of a post in one `content` field on one `post` resource and three
things bite at once:

- Two people typing produce two whole-record writes a second apart, and the later
  one silently discards the earlier one's paragraph.
- The AI streaming a rewrite into that field publishes twenty snapshots of a
  half-written document to everyone watching.
- Every keystroke is a server round trip, because there is nowhere honest to put
  an unacknowledged local change.

None of that is a bug. It is the cost of the invariant that makes the cache small
and correct, and the right response is to pick a document model whose grain
matches it.

That invariant now has a name and a rule:

> **A resource schema is a projection contract, not a table definition. The
> store's job is to be a total function from row to resource.**

The row is *meant* to be wider. `serves` on a store makes half of that a compile
error — a store that cannot produce every field its resource promises is rejected
where the mistake is, rather than on a client that can only name the type that
failed validation. A row wider than the schema still compiles, which is the case
the rule exists to permit.
→ `noda-resource-projection-contract.md`

For this app that is not a technicality; it is where four things live that must
never reach a browser (§3).

**Decision.** A post's body is not a field. It is an ordered collection of
**blocks**, each its own resource with its own identity and version, and the
canonical text of a block only ever changes at an action's commit boundary.

Three consequences, each buying back one of the problems above:

- **The unit of conflict becomes a paragraph, not a document.** Two people editing
  different paragraphs never contend. Two people editing the same paragraph
  contend, and are told so (§10) rather than one of them losing work.
- **The AI's in-progress writing lives in the thread, not in the document.**
  Streaming already has a home — the transcript — where half-finished text is
  expected. A proposal becomes canonical only when someone accepts it: one action,
  one commit, one projection.
- **Keystroke-level co-editing, if it is wanted, is a separate system with a
  boundary** — not a change to the cache. §10 takes a position on that, which is
  the largest revision in this note.

---

## 3. Domain model

Four resources. Scoping is bound once in the store factory from the principal —
`orgId` appears at no call site, the way `todos/store.ts` now demonstrates.

The interesting column in each table is the last one: what is on the **row** and
never on the **resource**.

### `post` — the thing that has a URL

| field          | notes                                                                       |
| -------------- | --------------------------------------------------------------------------- |
| `id`           | identity                                                                    |
| `slug`         | unique per org; assigned at create, immutable after first publish           |
| `title`        | one field, one writer at a time — small enough to be last-write-wins        |
| `excerpt`      | optional; generated by a `background` job when absent                       |
| `status`       | `draft \| in_review \| approved \| scheduled \| published \| archived`      |
| `authors`      | userIds who may edit. The access policy reads this and nothing else         |
| `origin`       | `human \| generated` — a generated draft is labelled forever, not just once |
| `threadId`     | the workspace conversation for this draft (§9)                              |
| `publishedAt`  | set once; the public read path keys off it                                  |
| `scheduledFor` | when a scheduled publish will fire — **on the resource**, not in a browser  |
| `runId`        | the durable run currently acting on this post, when one is (§15)            |
| `updatedAt`    | the version. `defineResource` already falls back to it                      |

**On the row, never on the resource:** `orgId`, `deletedAt`, the embedding used
for "related posts", the moderation score, the last exported render hash.

`scheduledFor` and `runId` are on the resource for the reason `todos.schedule`
puts `scheduledFor` on the Todo: *anything a user can observe about a run belongs
to the resource*, so the countdown appears in every open window, survives a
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
| `claimedBy` | optional `{ userId, until }` — a soft claim, §10          |
| `updatedAt` | the version, and what an update is checked against        |

**On the row, never on the resource:** the claim's **token** — the secret that
proves who holds it — the block's embedding, and the CRDT document id if §10's
optional editing service is in play.

That split is the projection contract earning its keep on the first resource that
needs it. The other author must see *that* a paragraph is claimed, which is why
`claimedBy` is on the resource; nobody may see the token that would let them
release someone else's claim, which is why it is not.

**Why `rank` is a string and not an index.** An integer position means an insert
rewrites every sibling below it: a fan-out of updates for one keystroke, and a
guaranteed lost-update race the moment two people insert at the same place. A
fractional index makes an insert a single-row write and a move a single-field
update, which also keeps derived collection membership honest — a block never
changes which collection it belongs to because a neighbour moved.

Collections, declared on the store:

```
blocks: (block) => [`post.blocks:${block.postId}`]
posts:  (post)  => ['posts.all', post.status === 'published' ? 'posts.published' : 'posts.drafts']
```

A post moving from `draft` to `published` invalidates both lists it touches, with
nobody asking — the mechanism `todos.move` already exercises.

### `review` — what a critique found, kept

| field        | notes                                                               |
| ------------ | ------------------------------------------------------------------- |
| `id`         | identity                                                            |
| `postId`     | subject                                                             |
| `verdict`    | `approve \| revise \| reject`                                       |
| `findings`   | `[{ blockId?, severity, message, suggestion? }]`                    |
| `reviewedBy` | `agent:<model>` or a userId — the same field either way, on purpose |
| `createdAt`  |                                                                     |

**On the row:** the model's raw response, the token counts, the prompt version.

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
accept action compares and marks the suggestion `stale` instead (§10).

**No resource embeds another.** A `review` names a post by id, not by containing
one. `returns` extracts named properties one level deep, so an embedded entity
never lands under its own identity and goes stale silently and forever
(`noda-resource-projection-contract.md` §2). Every reference here is a
`ResourceRef`, resolved through the cache the way a `resource` part in a thread
already is — which is also what makes it live.

---

## 4. What this application opens

Three services. The application lists them; the runtime owns when they open and
close, in declaration order, reversed on shutdown.

```ts
// db.ts
export const db = defineService({
  name: 'prisma',
  kind: 'database',
  start: async () => {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set. …')
    const client = new PrismaClient()
    await client.$connect()
    return client
  },
  stop: (client) => client.$disconnect(),
})

// media.ts — images in a post body have to go somewhere
export const media = defineService({
  name: 'r2',
  kind: 'objects',
  start: () => new S3Client({ … }),
  stop: (client) => client.destroy(),
})
```

`kind` is descriptive and open. Core gives special meaning to exactly one —
`runner` — and opens and closes the rest without having heard of them, which is
what lets `kind: 'objects'` read in this application's vocabulary at the
composition root.

**No in-memory fallback, and loud at boot.** The Todo app's `db` service throws
with instructions when `DATABASE_URL` is missing, rather than silently running on
a memory store. This app inherits that: a store that quietly fell back would
reproduce exactly the defect the storage switch was designed to refuse, and the
first thing anyone would notice is a scheduled draft that vanished overnight.

`$connect()` at start rather than lazily on the first query, for the same reason:
a deploy that does not come up is visible; one that comes up broken is not.

The composition root:

```ts
export const app = defineApp({
  plugins: [
    createBlogPlugin({ store: createBlogStore({ db, media }), agent }),
    createEditorialPlugin({ store: createEditorialStore({ db }), inference }),
    publicBlogPlugin,
  ],
  services: { db, media },
  runners: { background, durable },
  defaultRunner: 'background',
  principal,
  middleware: [audit, scope(requireSession, { except: [sessionPlugin, publicBlogPlugin] })],
})

// runtime.ts — what the deployment decides, and nothing else
export const noda = createNoda({ app, storage: redis(process.env.REDIS_URL ?? null), prefix: '/api' })
```

`principal` is on the app because the app's rules are written against what it
produces — `requireSession` reads `userId`, every thread policy takes a principal,
every store scopes by `orgId`. `createNoda({ principal })` remains as a deployment
override for a test harness, the way host middleware wraps application middleware.

**A store is injected, not imported.** `createBlogPlugin({ store })` rather than
the plugin reaching for its own: the store now holds a database client, and which
client that is belongs to the application. The plugin declares what shape it
needs (`StoreFactory<BlogStores>`) and learns nothing about Prisma.

---

## 5. Plugins, and where the boundaries fall

Three plugins plus the existing `session` one.

**`blog`** — posts, blocks, the editing actions, the workspace thread. Owns the
`post` and `block` stores.

**`editorial`** — reviews, suggestions, generation, the approval transition. Owns
the `review` and `suggestion` stores.

**`publicBlog`** — reads of published posts only. No stores; it reads through
`blog`'s actions via `ctx.invoke`.

The third exists because of a detail in `middleware.ts`: `scope(rule, { except:
[plugin] })` exempts **by plugin reference**, not by action id, and the app-wide
`requireSession` rule is written as an exemption precisely so a plugin added next
month arrives protected. An anonymous reader of a published post is a legitimate
exemption; blanket exposure of the `blog` plugin is not.

`when`/`unless` could express the same thing as an action-id predicate, and would
be worse: the list of "which blog actions are public" would live somewhere other
than the plugin whose whole job is being public, and would rot on the first
rename.

Both `blog` and `editorial` bind stores over the **same** `db` service. One pool,
two plugin-owned stores — which is the arrangement `defineService` exists to make
possible, and the reason a store is not itself a service.

---

## 6. Actions

`effect` is declared on every one, because it is what retry policy, the
idempotency requirement, cache reuse and unattended-run eligibility all key off.
The default is `mutate`, so only reads are marked.

### `blog`

| action            | effect | input                                        | notes                                                                |
| ----------------- | ------ | -------------------------------------------- | -------------------------------------------------------------------- |
| `list`            | read   | `{ status?, authorId? }`                     | `returns: 'post'`                                                    |
| `get`             | read   | `{ post: ref }`                              | `errors.notFound`, not a 500                                         |
| `blocks`          | read   | `{ post: ref }`                              | ordered by `rank`                                                    |
| `create`          | mutate | `{ title, origin? }`                         | post + first block + thread id, in one store call — §11              |
| `updateMeta`      | mutate | `{ post: ref, title?, excerpt?, slug? }`     | refuses a slug change once `publishedAt` is set                      |
| `insertBlock`     | mutate | `{ post: ref, after?: blockId, kind, text }` | computes `rank` between neighbours                                   |
| `updateBlock`     | mutate | `{ block: ref, text, expectedVersion }`      | §10                                                                  |
| `moveBlock`       | mutate | `{ block: ref, after?: blockId }`            | one field                                                            |
| `deleteBlock`     | mutate | `{ block: ref, expectedVersion }`            |                                                                      |
| `claimBlock`      | mutate | `{ block: ref, seconds }`                    | soft claim; §10                                                      |
| `publish`         | mutate | `{ post: ref }`                              | its own committed transition; §11                                    |
| `unpublish`       | mutate | `{ post: ref }`                              |                                                                      |
| `archive`         | mutate | `{ post: ref }`                              |                                                                      |
| `delete`          | mutate | `{ post: ref }`                              | refuses while `published`; soft at the store; §11                    |
| `schedulePublish` | mutate | `{ post: ref, at }`                          | writes `scheduledFor`, schedules on the `durable` runner             |
| `reply`           | mutate | `{ text }`                                   | the thread's message action; the agent                               |

### `editorial`

| action             | effect | notes                                                                               |
| ------------------ | ------ | ----------------------------------------------------------------------------------- |
| `generateDraft`    | mutate | Writes a post and its blocks from a brief. The unattended entry point               |
| `review`           | mutate | Produces a `review` resource plus findings; narrates into the workspace thread      |
| `suggest`          | mutate | Creates `suggestion` rows for a block or a range; the AI's normal way to touch text |
| `acceptSuggestion` | mutate | The only path from a suggestion to a block                                          |
| `rejectSuggestion` | mutate |                                                                                     |
| `approve`          | mutate | `in_review → approved`; the human gate                                              |
| `requestChanges`   | mutate | `in_review → draft`, with the review attached                                       |
| `regenerateExcerpt`| mutate | Small, retriable, nobody waits — the `background` class in one action               |

### `publicBlog`

| action      | effect | notes                                                                                  |
| ----------- | ------ | -------------------------------------------------------------------------------------- |
| `bySlug`    | read   | 404 for anything not `published` — including `archived`, so an unpublish is not a leak |
| `published` | read   | the index                                                                              |

Three shapes worth calling out.

**`publish` is its own action, invoked nested, not a status write inside a longer
one.** `todos.start` and `todos.fail` exist for exactly this reason, and the
reason is now the decided transaction boundary: an invocation is the atom, so an
inline write is at the mercy of whatever fails after it. Publishing must survive
the failure of anything that follows it.

**`acceptSuggestion` is the only writer of block text on the AI's behalf.** The
agent gets `suggest` in its tool set and does not get `updateBlock`. That is one
line in the tool filter (`AGENT_ACTIONS` in `server/agent.ts` is the precedent),
and it makes "the AI cannot silently rewrite your paragraph" a property of the
system rather than a prompt instruction.

**`returns` is a promise, and this app has a summary that must not make it.** The
editorial queue wants `{ id, title, status, verdict }` per post — cheaper than a
whole post. That list declares **no** `returns` and stays raw data, because
declaring `returns: 'post'` for a narrower shape produces envelopes that fail
`PostSchema` on the client, are dropped, and leave the cache empty. The action
side of that is still unchecked (§18), so it is a rule someone has to keep.

---

## 7. Parts

| part            | category      | transient | carries                                                            |
| --------------- | ------------- | --------- | ------------------------------------------------------------------ |
| `presence`      | `work`        | yes       | `{ userId, blockId?, state }` — who is where, right now            |
| `thinking`      | `work`        | yes       | a one-line status while a model works                              |
| `draftDelta`    | `content`     | yes       | the AI's text as it streams, before it is a suggestion             |
| `suggestion`    | `interaction` | no        | `{ suggestionId, blockId?, text, rationale }` — with accept/reject |
| `reviewSummary` | `content`     | no        | `{ reviewId, verdict, counts }`                                    |
| `blockChange`   | `work`        | no        | `{ blockId, by, kind: edited \| inserted \| removed }`             |
| `publishNotice` | `content`     | no        | `{ postId, url, at }`                                              |

Presence is transient for the reason the todo progress bar is: a cursorless event
reaches whoever is watching now and is absent from every replay, so a thread read
back in six months does not contain "Ama is typing".

`draftDelta` transient and `suggestion` durable is the same distinction one level
up: the *watching* of a model writing is live-only; the *proposal it produced* is
the record. Reading the thread later should show what was proposed and what was
done with it, not a replay of the typing.

`suggestion` uses `PartCategory: 'interaction'`, which exists and which nothing
currently uses (§18).

---

## 8. The workspace thread

One thread definition, `blog.workspace`, declared on the `blog` plugin:

- **parts** — the seven above, for documentation and client preloading. Not an
  allowlist; child actions from `editorial` legitimately write into it.
- **messages.action** — `blog.reply`, the agent. A message with no command is a
  request in words, and what answers it is a property of the work.
- **access** — `read`, `participate` and `stop` all resolve to "same org, and a
  userId in the post's `authors`". Three separate answers because they are three
  separate questions, and `stop` matters here: cancelling a generation someone
  else started is a real action with a real cost.

**One thread per post, and this one is legitimate.** The rule is that a resource
does not own a thread merely because work can happen on it — but this thread is
*the conversation between two authors and a model about this draft*, which has no
other home and no meaning detached from the post. The post carries `threadId` the
way a Todo does.

The honest caveat: thread `subject` and `runtime.startThread` are still unbuilt,
so the id is minted at create time and stored on the post. When `subject` lands,
`post.threadId` becomes derivable and the field goes away.

**Turn state is now stated, not inferred**, which this design depends on: an
author typing while the model is mid-rewrite sees the thread report `queued`
rather than nothing. In an editor that is the difference between "it's broken"
and "you're behind the model".

---

## 9. Two people and a model on one draft

Five mechanisms, in the order a conflict escalates through them, plus a sixth
that is deliberately optional.

**1. Grain.** Most concurrent editing is two people in different paragraphs, and
at block grain that is not a conflict at all. This does most of the work.

**2. The focused-block rule.** While a caret is in a block, that editor owns its
text: an incoming projection for that block is held, not applied, and shown as a
quiet "updated by X — reload this block" affordance. Outside the focused block,
projections apply immediately.

This is not optimistic layering — nothing unacknowledged enters the cache, so the
one-door invariant in `cache.ts` holds. It is a view refusing to re-render from
canonical state it is actively superseding, which is a decision the *view* is
entitled to make. It is stated as a rule because the alternative is folklore.

**3. Version-checked writes.** `updateBlock` takes `expectedVersion` and compares
it to the block's `updatedAt` inside the invocation. A mismatch is
`errors.conflict`, which the transports already map to 409. The client shows both
texts and asks.

Refusing is the only answer that cannot silently do the wrong thing. Merging needs
a merge algorithm nobody specified; overwriting loses work; last-write-wins is
overwriting with a nicer name.

**4. Soft claims.** `claimBlock` writes `claimedBy` on the block, projected like
any other field, so the other author sees the paragraph is being worked on before
they start. It expires on its own — an expiry, not a release, for the reason the
turn lease has one: whoever walks away must not block a paragraph forever. The
token that proves ownership stays on the row (§3).

Soft, deliberately. `updateBlock` warns about a live claim by someone else but
does not refuse it; the version check is the actual safety, and a hard lock whose
holder closed their laptop is a support ticket.

**5. The model never edits directly.** `editorial.suggest` writes `suggestion`
rows and a `suggestion` part; `acceptSuggestion` compares `basedOn` against the
block's current version and either applies it in one commit or marks it `stale`.
The AI is a third collaborator with the weakest hand at the table, which is the
correct default for a participant that cannot be asked what it meant.

### 6. Keystroke co-editing, as a service — the option this note now has

The first draft of this note said a CRDT was a second synchronization path Noda
does not have and should not grow for one app. That is still true of **core**. It
is no longer true of the **application**: `defineService` manages the lifetime of
things core has never heard of, and `noda-api-shape.md` uses a Hocuspocus server
as its example of exactly that.

So the option is real, and the design should say what it would be rather than
leave it as folklore:

```ts
export const documents = defineService({
  name: 'hocuspocus',
  kind: 'documents',
  start: () => new Hocuspocus({ port: 1234, onAuthenticate: … }),
  stop: (server) => server.destroy(),
})
```

**The boundary, if it is added:** the CRDT holds the *in-flight* text of a block
being co-edited. It is authoritative for keystrokes and for nothing else. On idle
or blur, the block is committed through `blog.updateBlock`, and from that moment
the canonical resource is authoritative again — for publishing, review,
suggestions, search, and every tool the agent can call.

That is the same shape as `draftDelta` versus `suggestion`, one level down: a live
buffer with no durability requirement, and a durable record produced from it at a
commit. Which is the argument for it — it does not introduce a new *kind* of
answer, only a new place the existing answer applies.

**Three things it must not become.** It must not hold the canonical text, because
a Y.Doc is not a projection contract and cannot be validated at both ends. It must
not span blocks, or the grain that makes §9 work is gone. And it must not become
the authorization boundary — `onAuthenticate` asks the same question
`blog.workspace` does, or there are two answers to who may edit a draft.

**Recommendation: not in phase one.** It doubles the number of live systems, adds
a second connection every editor holds, and buys something the product may not
need — two authors are usually in different paragraphs. Build §9.1–9.5, watch
whether real drafts produce real 409s, and add this when they do. What has changed
is that adding it later is a service declaration and an editor component, not an
architecture change.

**Presence** rides the workspace thread as transient parts on a heartbeat either
way. It has no durability requirement and must not have one.

---

## 10. Publishing, unpublishing, deleting

```
draft ──insertBlock/updateBlock──▶ draft
draft ──submit──▶ in_review ──approve──▶ approved ──publish──▶ published
                     │                       │                     │
                     └──requestChanges──▶ draft                    │
                                                                    ├─unpublish─▶ draft
                                                                    └─archive───▶ archived
```

Four decisions.

**Publish is idempotent by request key.** It sets `publishedAt` only if unset, so
a retried publish — from a workflow activity, a double click, a redelivery —
lands once. `publishedAt` records *when it first became public*, and a re-publish
that moved it would silently rewrite history the RSS feed already emitted.

**Delete is soft at the store and refused at the domain.** Two separate rules,
often confused:

- The **store** deletes by writing `deletedAt` and filtering it from every read,
  the way `todos/store.ts` now does. `deletedAt` is a column the resource schema
  does not mention and a client must never see — the row stays, the projection
  stops. That is what makes an accidental delete recoverable by an operator
  rather than by a backup.
- The **domain** refuses `blog.delete` unless the post is `draft` or `archived`.
  Unpublish first, deliberately. A hard-sounding delete of live content is not
  something to do by accident from a chat message, and the client cache writes a
  **tombstone** on a `deleted` change — a tombstone refuses later updates for that
  identity, so delete-then-recreate at the same slug is a class of bug worth not
  inviting.

The agent's tool description says the same thing the todo one does: confirm first.

**Archived is not published, and the public read says 404.** Not 410 — a 410
asserts permanence, and an archived post can be unarchived.

**Scheduled publish** writes `scheduledFor` on the post and schedules on the
`durable` runner (§12). The countdown appears in every open window because the
post changed; `publish` clears the field, so it disappears for the same reason.

---

## 11. What the invocation boundary means for this app

The decided rule: **Noda manages the lifetime of an action invocation. It does not
manage the correctness of a database.** There is no transaction runner spanning an
action, and there should not be — a generation that waits thirty seconds on a
model inside a Prisma interactive transaction either times out or pins a
connection and collapses the pool.

Three consequences this design has to answer for, rather than inherit silently.

**`blog.create` writes a post and its first block.** If the second write fails,
under the invocation boundary the first stands. Here that is fine and needs no
compensation: a post with zero blocks is a valid empty draft, and the editor
inserts one on open. Where it would *not* be fine, the answer is to make both
writes one **store call** — `posts.createWithFirstBlock` — so the store's own
transaction covers them and the runtime never sees it. That is the rule: atomicity
across writes is expressed inside a store call, not around an action.

**`acceptSuggestion` writes a block and marks the suggestion accepted.** Same
shape, and here it does matter — a suggestion marked accepted whose text never
landed is a lie the UI cannot detect. So it is one store call.

**A generation that fails halfway records a failure transition rather than
unwinding one.** `todos.execute` invoking `todos.start` and `todos.fail` as
separate invocations is the precedent, and §14's pipeline follows it: each step is
its own invocation, its own commit, its own projection, and a failed step leaves a
recorded failure rather than a silent rollback.

**Nested invocations are their own atoms**, which under this boundary is what a
nested invocation *is* rather than a leak. That is what makes §14 read at two
levels: the pipeline narrates the sequence, each step narrates its own detail.

---

## 12. Two runners, not one queue

The first draft treated Temporal as "the queue". `runners` makes that wrong in a
useful way: an application declares runners **by execution class**, and a plugin
schedules against a class and never learns which product answers.

```ts
runners: { background, durable },
defaultRunner: 'background',
```

| class        | driver   | what belongs on it                                                              |
| ------------ | -------- | -------------------------------------------------------------------------------- |
| `background` | BullMQ   | excerpt regeneration, link checking, image derivatives, webmention delivery      |
| `durable`    | Temporal | the editorial pipeline, a publish scheduled for next Tuesday, the approval wait  |

**The rule for choosing, stated so it is not vibes:** *must this work survive a
deploy, and does something wait on it for longer than a retry window?* A publish
scheduled for next week must — a queue entry is not a promise that survives four
releases. An excerpt regeneration need not; if it is lost, the next edit
regenerates it.

Schedule sites say the class:

```ts
await ctx.schedule(publish, { post }, { runner: 'durable', delayMs, key })
await ctx.schedule(regenerateExcerpt, { post }, { key })   // default: background
```

`defaultRunner` is required once there is more than one, checked at `defineApp` —
first-declared-wins would mean an app that gained a runner silently kept using the
old one.

### The `durable` driver

`defineRunner` describes both halves in one place, and never captures a runtime:

```ts
export const durable = defineRunner({
  name: 'temporal:noda',

  start: () => Client.connect({ address: process.env.TEMPORAL_ADDRESS }),

  enqueue: (client, job, options) =>
    client.workflow
      .start(RunNodaJob, {
        args: [job],
        taskQueue: 'noda',
        ...spreadIf('startDelay', options.delayMs),
        // The request key becomes the workflow id, so a double-send starts one workflow.
        workflowId: options.key ?? crypto.randomUUID(),
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      })
      .then((handle) => handle.workflowId),

  // `run` arrives from the runtime at the moment this process starts consuming.
  consume: async (client, run) => {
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
```

Note the builder shape: `enqueue(value, job, options)` here becomes
`enqueue(job, options)` on the built `Runner`, because `defineRunner` threads the
started value into each method. A runner is a service with two extra methods — it
inherits the counted starts, the lifecycle ordering and the use-before-start
error rather than copying them.

Using the request key as the workflow id gives the same dedupe BullMQ gets from
`jobId`. And because the same key becomes the invocation's `requestKey`, a
redelivery replays the first outcome rather than publishing twice. Two independent
mechanisms agreeing, which is the point of the key being one value.

### The layering, and the one rule that must not break

| layer             | owns                                                               |
| ----------------- | ------------------------------------------------------------------ |
| Noda action       | one unit of domain work, and every guarantee around it             |
| Temporal workflow | the durable sequence between units, and waiting                    |
| Temporal activity | exactly one `runtime.runJob` / `invoke` call, and nothing else     |

No activity contains business logic; no workflow touches the runtime. That keeps
workflow code deterministic and keeps every guarantee an action has from being
bypassed by the thing scheduling it. **An action returns a result, never a
continuation** — a workflow *is* the continuation, and it lives outside.

The retry rule, because Temporal's defaults would violate "never retry an action
after commit":

- An activity invoking a **read** may retry freely.
- An activity invoking a **mutation** may retry **only when the invocation carries
  a request key**, because that is the only thing that makes replay return the
  first outcome.
- An unkeyed mutation is `maximumAttempts: 1`, and its failure is the workflow's.

`effect` is on every action and reachable from the runtime, so an activity wrapper
can refuse to configure retries for an unkeyed mutation — a better place to find
out than at 3am.

### Cancellation, both directions

Temporal cancellation → activity cancellation → the `AbortSignal` handed to
`invoke`, which actions already check.

The direction that matters more: someone clicks stop in the workspace thread. The
thread's `stop` policy authorizes it and the runtime bumps the **durable**
cancellation generation, which now survives a lost pub/sub notification — the
right property when the holder is a Temporal worker that reconnects. The workflow
still has to be told, which is what `post.runId` is for: the stop path reads the
run id off the post and cancels it.

### Heartbeats and the turn lease

A generation activity that streams for two minutes heartbeats to Temporal *and*
renews the thread's turn lease. One timer, one number: an activity that heartbeats
but lets the lease lapse is precisely the double-execution the lease exists to
prevent, with both processes believing they are the one. If `renewTurn` returns
false the activity stops — it does not finish and write. The log now refuses a
superseded holder's write anyway, but arriving at that refusal is not a plan.

### Schedules

Temporal Schedules replace cron. Two things, both easy to get wrong:

**Only a mutation with an idempotency story is eligible to run unattended.** A
schedule pointing at an unkeyed mutation double-writes on its first retry.

**The principal is captured in the schedule, not invented at fire time.** A
scheduled generation runs as a specific editorial identity whose membership the
access policies will check. A job that ran as "the system" would quietly escalate.

The open risk is unchanged and now sharper, because §14's pipeline can hold one
for days: a captured principal may be revoked before the workflow carrying it
finishes. The mitigation is to re-resolve it in the activity from a durable
subject id rather than trusting the serialized copy — which needs the session
contract that does not exist. Written down rather than assumed.

---

## 13. Process roles: one process, until it is not

The first draft opened with three processes. That was the old API's shape, not
this application's need.

**Day one, one process:**

```ts
// server.ts — TanStack owns HTTP; Noda opens the app mounted inside it
export default await noda.mount(createServerEntry({ fetch: handler.fetch }))
```

`mount` opens everything and consumes local runners without taking the process
loop, which is what an embedded host needs. There is no worker file, no `consume`
flag, and no environment branch inside composition.

**When it splits** — because a generation pins CPU, or because Temporal workers
want their own scaling — it adds one file and changes one call:

```ts
// server.ts stays, but consumes only the fast class
export default await noda.mount(host, { runners: ['background'] })

// worker.ts — the entire content of a worker
await noda.work({ runners: ['durable'] })
```

`work({ runners })` is validated against the app, so an unknown or enqueue-only
class is an error at the entry point rather than a process that starts and
consumes nothing. `noda.role` reports which entry point opened it, for a log line
or a health response.

Nothing above the entry point changes. Plugins, stores, services, storage, runners
and principal are identical, and a plugin cannot tell which process executes it —
which is the property worth protecting, because it is what stops a worker-shaped
code path from drifting.

**The split still needs the shared backplane**, and that part is done:
`@noda/redis` implements the backplane on pub/sub, the thread log on Streams, a
durable outbox and `SET NX` idempotency, verified between two operating-system
processes. A projection published by the Temporal worker reaches a browser
socketed to the web process. Without that, "a schedule generates a draft
overnight" is worthless — the morning's open tab would show nothing until reload.

---

## 14. The editorial pipeline

`GeneratePostWorkflow(brief, principal)`, on the `durable` class:

1. **activity** `editorial.generateDraft` — creates the post (`origin:
   'generated'`, `status: 'draft'`), its blocks, and its workspace thread.
   Narrates into that thread, so the transcript opens with how the draft came to
   exist. Keyed on the brief id, so a retry does not produce two posts.
2. **activity** `editorial.review` — reads the blocks, produces a `review`
   resource with findings and a `reviewSummary` part. Moves the post to
   `in_review`.
3. **decision, in workflow code** — on `revise` and under a revision cap, loop
   back through `editorial.suggest` and step 2. On `reject`, archive and stop,
   with a thread line saying why.
4. **wait for a human** — an `approved` / `changes_requested` signal, timeout in
   days. §16.
5. **activity** `blog.publish`, then a `publishNotice` part with the URL.

Step 4 is where the `durable` class earns its name over `background`: a queue
models "run this later"; it does not model "wait, possibly for a week, for a
person, and survive four deploys in between". A delayed job cannot represent that
state; a row plus a poller can, badly. A workflow *is* that state.

**Two levels of narration.** The pipeline writes to the post's workspace thread —
"drafting", "reviewed, three findings", "waiting on you". Each step's detail goes
into its own message. That is the same two-level readability `todos.execute` gets
from opening a child thread per step, applied to a sequence that spans days.

**`ctx.attempt` is what makes a retried generation safe to look at.** The journal
commits to `{ id, number, epoch }` on the context. `generateDraft` on attempt 2
should not create a second post, and should not pay for a second model call it
already made: the attempt id is what it passes as an idempotency key to the
inference provider, and `attempt.number > 1` is where a "resume from what exists"
branch goes. The runtime's job is to make the retry *visible*, not to prevent it —
so this is an action's decision, taken with information it now has.

---

## 15. Temporal's history and Noda's journal are not the same record

Worth settling now that the journal is decided, because two systems recording
"what is running" is exactly how a product ends up with two answers.

| question                                          | authoritative source        |
| ------------------------------------------------- | --------------------------- |
| Where is this pipeline in its sequence?           | Temporal's workflow history |
| Did this action's outcome advance, and at what epoch? | Noda's execution journal |
| What did the humans and the model actually say?   | the thread log              |
| What is true about the post right now?            | the resource, from the store |

The boundary between the first two is exactly the activity. Temporal knows a
sequence reached step 4; it does not know whether `editorial.review`'s outcome was
accepted at the current epoch or discarded as a superseded attempt. The journal
knows the second and nothing about the first.

Two rules follow, and they are cheap to keep:

- **A workflow never re-derives domain state from its own history.** If it needs
  to know a post's status, it reads it through an activity. Its history is a
  record of what it did, not a cache of what is true.
- **A user-facing surface never reads Temporal.** `post.runId` is a handle for
  cancelling, not a thing the UI polls. What a reader sees comes from the resource
  and the thread, both of which project.

The journal is also not the thread log — different audience, retention and
authorization — and journal writes are gated by `effect` and execution class, so a
read that runs inline and never pauses writes nothing. Six journal events for
`blog.get` is how a runtime becomes slower than the work it runs.

---

## 16. The approval gate, today and after the journal

**The destination is now decided.** An approval is *an invocation that is paused*,
and the part in the thread is a **view** of it. `paused` / `resumed` become
journal events; a reload reads execution state rather than a transcript; and the
same shape covers a human approving what a schedule proposed, with no thread in
sight. That is the answer the first draft of this note could only gesture at.

It also answers, precisely, the failure that worried this design most:

> An invocation pauses for approval, the app deploys, the input schema changes.

The journal records the action version at `attempt.started`; on resume the runtime
compares it against the installed version and appends `resume.refused` with both
versions rather than guessing. Migration is a per-action opt-in, not a default —
a runtime that silently migrated an approval's input would be changing what a
human approved.

**A blog with a week-long approval is the first application shaped like the thing
the journal was designed for.** If it is built before the journal, it is also the
forcing function for it.

**Until then, the interim** — buildable today, and honest about its cost:

- `post.status = 'in_review'` is the durable waiting state.
- An `interaction` part in the thread renders approve / request-changes.
- `editorial.approve` is an ordinary action. It commits the transition, and
  **after** it commits, a signal goes to `post.runId`. Sending inside the
  invocation would be publishing something a rollback then discards.
- The workflow waits on the signal **or** a periodic reconciliation activity that
  re-reads the post's status. Signals can be lost; if the status says `approved`
  and no signal arrived, it proceeds. Same shape as everything else here — when a
  participant cannot know what is true, it asks again rather than guessing.

The cost, stated: the waiting state lives in two places (the post's status and the
workflow's wait), and the reconciliation activity is the price of that. When the
journal lands, the waiting state has one home and the reconciliation goes away.

One thing the journal does **not** buy, and this design must not assume it does:
it does not make two durable systems atomic. Appending `attempt.completed` and
then separately appending an outbox record recreates the dual write the design
exists to remove. That is an open implementation gate, not a solved consequence.

---

## 17. Authorization

Four layers, three of which exist.

- **App middleware.** `requireSession`, exempting `session` and `publicBlog` (§5).
- **Plugin middleware on `blog`.** `requireAuthor`: loads the post named in the
  input and checks `principal.userId ∈ post.authors`. Plugin middleware is typed
  with that plugin's stores precisely so an ownership check can load the record it
  guards, and it runs for `list`/`resolve` too — a check that only guards actions
  leaves discovery reading other people's drafts.
- **Thread access policy.** `read`/`participate`/`stop` against the same authors
  list. Enforced: `topic.join` asks `canObserve`, which loads the thread and
  consults its definition, and a provisional join holds its frames until the
  thread exists rather than admitting them.
- **Resource topics.** Not enforced. Anyone with a socket can join
  `resource/post/<id>` and watch a private draft being written.

That last one is the difference between this design being demonstrable and being
shippable. §18.

If §9.6's document service is added, it gets a fifth layer that must not be a
fifth *answer*: `onAuthenticate` asks the same question the thread policy does, by
calling into the same runtime rather than reimplementing the rule.

---

## 18. What a reader sees when things go wrong

| failure                                        | what happens                                                                                                                            |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Two authors edit one paragraph                 | The second gets a 409 and both texts, and chooses. Nothing is lost silently                                                             |
| A suggestion is accepted after the block moved | Marked `stale`, not applied. The thread says so                                                                                         |
| The generating activity dies mid-stream        | Temporal retries; the turn lease lapsed or was re-acquired, and the log refuses the superseded holder; transient `draftDelta` left no trace |
| `blog.publish` commits, then the workflow dies | The post is published. A retry replays the first outcome through the idempotency store                                                  |
| An action writes, then fails                   | The writes stand — the invocation is the boundary, not the database. `resource.invalidated` goes to the topics so every window re-reads  |
| A post is deleted by accident                  | `deletedAt` is set; the row is recoverable by an operator. The client tombstones and stops rendering it                                  |
| The database is unreachable at boot            | The process does not start, and says which variable to set                                                                              |
| A deploy lands mid-approval                    | Temporal survives it. The **thread log** may not, and the **journal** will refuse the resume rather than guess — §16, and schema versioning below |

---

## 19. What this design needs from Noda that Noda does not have

**Done since the first draft, and load-bearing here:**

- **A shared backplane, durable thread log, outbox and idempotency** —
  `@noda/redis`, verified across two OS processes. §13 depends on it entirely.
- **Cursors ordered by whatever issued them**, so the Redis Stream ids that make
  the log durable do not silently reorder a transcript.
- **Cancellation that survives a lost notification**, and a **leased, fenced
  turn** — §12's Temporal worker is exactly the reconnecting, multi-process holder
  both were built for.
- **Turn state stated rather than inferred** — §8.
- **Services, runners by class, and roles** — §4, §12, §13. The first draft's
  three-process opening was an artefact of the old API.
- **`serves`** — §3's row/resource split is now a compile error rather than a
  convention.

**Blocking.**

1. **Resource and collection topics authorize nothing.** A private draft is
   readable by anyone who can guess a topic name. The shape of the answer exists —
   it is filling in the `canObserve` branch for resources the way threads did,
   plus a read policy on a collection. This is the one that separates a demo from
   a product.
2. **Schema versioning.** An approval that waits days *will* span a deploy. The
   journal's `resume.refused` answers the invocation side; the **thread log** side
   is still open — a part whose schema changed makes a log that fails on replay,
   in a worker, possibly after an irreversible effect.
3. **No session contract.** §12's captured-principal risk has no clean answer
   until one exists, and a week-long approval carries a principal for a week.

**Costly but survivable.**

4. **Runner options are one global type for every driver.** `JobOptions` is
   widened by declaration merging, so this app declaring BullMQ's `priority` and
   `attempts` offers them on a `{ runner: 'durable' }` schedule that cannot use
   them. This was principled while there was one queue; declaring two makes it a
   real hole, and this design declares exactly two. Needs per-runner option types
   threaded through `ctx.schedule`.
5. **No snapshot boundary on resource join.** An edit landing between the HTTP
   read and the topic join is missed, self-healing only on the *next* update. In a
   todo list that is a stale row; in an editor it is a lost paragraph until
   someone touches the block again.
6. **No optimistic layering.** §9.2's focused-block rule is a view-level
   workaround. Honest, but a rule every editor component has to keep rather than a
   property of the client. §9.6 is the other way to answer it.
7. **`returns` is unvalidated against the resource it names.** §6's editorial-queue
   summary is exactly the case that breaks it, and the failure is a console report
   naming a type rather than the action. Wants a development assertion naming the
   action.
8. **No `interaction` part machinery.** §7's `suggestion` and §16's approval
   buttons are a renderer convention rather than a lifecycle.
9. **No per-part status.** A failed review inside a running message has nowhere to
   live, so a partial failure in step 2 reads as either fine or fatal.
10. **The execution journal is decided, not built.** §16's interim exists because
    of this, and §14's `ctx.attempt` is not available yet.
11. **Thread `subject` and `startThread`.** The client invents thread ids and the
    post carries one.

---

## 20. Build order

One process throughout, until step 7. Each step is demonstrable in two browser
windows, which is the test the reference app uses.

1. **Postgres, services, and the `blog` store.** `db` as a service, Prisma schema
   for posts and blocks, `serves` holding both stores to their resource schemas.
   Nothing visible yet; everything after this depends on it.
2. **`blog` plugin, blocks, no AI.** Create, insert, update with version check,
   move, delete. Two windows editing different paragraphs of one post. This proves
   the document model against the cache before anything is layered on it.
3. **Publish lifecycle and `publicBlog`.** Publish, unpublish, archive, delete
   refusals, soft delete at the store, anonymous read of a published slug.
4. **The workspace thread.** Presence, `blog.reply` with the tool set filtered to
   read actions plus `suggest`. Two windows and a model in one conversation.
5. **Suggestions.** `suggest` → `suggestion` part → `acceptSuggestion` with
   `basedOn` checking, in one store call. This is where the AI first changes
   canonical text, and it deserves the most scrutiny.
6. **The `background` runner.** BullMQ, `regenerateExcerpt`, consumed by the same
   process. Proves scheduling with no topology change.
7. **The `durable` runner and the split.** Temporal beside BullMQ,
   `defaultRunner: 'background'`, `schedulePublish` on `durable`. Then
   `mount(host, { runners: ['background'] })` and `work({ runners: ['durable'] })`.
   The observable property: a scheduled publish turns a post live in a window
   nobody is touching.
8. **`GeneratePostWorkflow`.** Generate → review → loop, no human gate yet.
9. **The approval gate**, on the interim of §16.

Steps 1–6 need nothing from §19. Step 7 is where the backplane earns its keep.
Steps 8–9 want the resource authorization item before anything real is written in
them, and step 9 is the one to revisit when the journal lands.

§9.6's document service is deliberately absent from this list. It is a step 10
that should only be taken if step 2 produces real conflicts.

---

## 21. Open questions

- **Is block grain the right grain, or is the section?** A block per paragraph
  makes conflicts rare and lists long. Worth measuring against a real draft before
  the store shape sets.
- **Do suggestions need to span blocks?** "Tighten this section" touches four
  paragraphs, and four independent suggestions means accepting three and leaving
  one incoherent. A suggestion group is probably a resource, not a field.
- **Does the public site read through Noda at all?** A published post is static;
  serving it through an action puts a runtime in the hot path of every anonymous
  reader. Rendering to static output on publish is the other answer, and it
  changes what `publish` is — and gives the `background` runner its most obvious
  second job.
- **Where does the RSS/webmention side effect live?** Outbound, and it must happen
  after commit — which is what the outbox is, and which nothing currently uses for
  application side effects. It is also the case that would tell us whether the
  outbox should stay Noda's own or become something an application can append to.
- **Revision history.** Blocks carry only their current text. History is
  reconstructible from the thread and the suggestions, badly. If history is a
  product feature it is a resource, and it should be designed before the store
  shape sets.
- **Does the editorial pipeline belong in Temporal at all, or in the journal?**
  Once an invocation can pause and resume durably, a large part of what
  `GeneratePostWorkflow` does is expressible as one paused invocation. The honest
  answer today is that Temporal owns sequencing and the journal owns advancement
  (§15) — but the line will be worth re-drawing once the journal exists, and this
  application is where it would be drawn.
