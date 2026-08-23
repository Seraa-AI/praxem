# Noda TODO

Everything known-not-done, in one place. The session task list disappears when a
session does; this does not.

Each item says what it is and where the reasoning lives. Ordered within each
section by what blocks the most.

---

## Blocking real use

**Durability is in-memory.** The outbox, idempotency store, thread log, backplane
and Todo store are all interfaces with memory implementations. Delivery is
retryable within a process, not across a restart, and nothing is multi-process.
Redis makes them real without changing a caller — that is what the interfaces are
for. → `docs/ideas/noda-invocation-lifecycle.md`

**Authorization has no session behind it.** `Principal` is resolved by the host
and nothing verifies it. There is no session contract, no host binding, no
`SessionPort`. Middleware can enforce rules against whatever principal arrives,
which is only as good as the thing that produced it. → `docs/ideas/auth-ideas.md`

**Topic joins authorize nothing.** `topic.join` subscribes anyone to any topic.
Topic names are routing keys, not capabilities, and a resource-level `canRead`
has to gate both the join and the replay. This is the one that costs a client
rather than a rebuild. → `docs/ideas/auth-ideas.md`, `noda-architecture-notes.md` §7

**Schema versioning.** A suspended thread plus a deploy produces a log whose parts
no longer validate — failing during replay, in a worker, possibly after an
irreversible effect. Plugins need a version, parts need `since`/`migrate`, and
the replay path needs a documented answer per case.
→ `docs/ideas/noda-plugin-registry-and-versioning.md` §4

---

## Correctness gaps

**No snapshot cursor.** The HTTP-read-then-join handoff has a window: a mutation
landing between the read and the join is missed. Per-entity versions make it
self-healing on the next update rather than permanent, but the race is real.
→ `docs/ideas/noda-client-runtime.md`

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

**Route handlers instead of a Vite plugin.** Functions a host mounts in its own
route file — GET and POST taking a `Request` — so Noda works in a TanStack Start
server route, a Next route handler, a Hono route or a Nest controller with no
bundler plugin. The Vite plugin becomes one example rather than the way in.

**Streaming and thread management.** Text deltas rather than accumulated
snapshots where it matters, thread lifecycle (list, archive, resume), a thread
handler slot so a message without a command has somewhere to go, and backpressure
for fast producers.

**Tools.** `runtime.tools({ principal, thread })` returning format-neutral
descriptors — Standard Schema values, not JSON Schema, since Vercel AI SDK and
Mastra both take schema objects. Deliberately last: the shape should be decided
with a real agent on the other end, not guessed.

**A thread registry slot.** Threads have no declaration, so a `run()` handler,
subject reference and part subset have nowhere to live — which is what blocks the
handler above. → `docs/ideas/noda-plugin-registry-and-versioning.md` §3

---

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
- Versions are `0.0.0` across all five packages.
- `repository` currently points at a guessed URL; there is no git remote.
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
