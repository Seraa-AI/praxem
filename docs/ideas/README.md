# Noda Ideas

Working architectural and product ideas. These are design inputs, not frozen specifications.

**Start here:** [Noda thesis](./noda-thesis.md) — plugin-first, AI-native: the umbrella note the rest expand on.

## Product and positioning

- [Noda positioning](./noda-positioning.md) — why Noda should own the application around inference rather than inference itself.
- [Adoption strategy](./noda-adoption-strategy.md) — who adopts, what to ship first, and whether Noda is a framework or a layer.
- [Plugin anatomy](./noda-plugin-anatomy.md) — one primary concept, progressive disclosure, and the plugin as the compression boundary.
- [First migration](./noda-first-migration.md) — the legal collaboration app: coexistence with GraphQL, the content/metadata boundary, and resource envelopes in action output.
- [Action runtime merge](./noda-action-runtime-merge.md) — what merges from the legal app's own action-runtime design, what Noda's version supersedes, and the order it lands in.
- [Action-object invocation migration](./noda-action-object-invocation-migration.md) — moves plugin code from string IDs to typed Action references while retaining IDs at protocol and persistence boundaries.
- [A collaborative blog](./noda-blog-app-design.md) — two authors and a model on one draft: block-grained documents against a whole-resource cache, two execution classes, and an approval that waits days.

## Runtime design

- [Contract restoration](./noda-contract-restoration.md) — a durable invocation is bound to the contract under which it was accepted; what a deploy does to queued work today, measured.
- [Noda's runtime boundary](./noda-runtime-boundary.md) — research-backed guardrails for what Noda owns, what remains outside core, and how to test new runtime primitives.
- [Architecture notes](./noda-architecture-notes.md) — risks, validation questions, and the recommended falsification spike.
- [Architecture correction guide](./noda-architecture-correction-guide.md) — restores the Resource/Action/Thread/Part compression boundary and identifies runtime mechanics that must move out of plugin code.
- [Todo plugin compression redesign](./noda-todo-compression-redesign.md) — rewrites the reference Todo plugin in domain terms and maps the simpler API to the runtime guarantees required to make it correct.
- [The execution journal](./noda-execution-journal.md) — borrowing transaction semantics without owning storage atomicity: attempts, epochs, a paused state, and the promise a runtime can actually make.
- [Invocation lifecycle](./noda-invocation-lifecycle.md) — commit boundaries, projection durability, retries, concurrency, and client convergence.
- [Invocation reconstruction](./noda-invocation-reconstruction.md) — the `prepare → transport ID → reconstruct → run` model for safely executing and resuming Actions in Temporal, BullMQ, SQS, or custom hosts.
- [Runners and background execution](./noda-runners-and-background-execution.md) — hosted execution, fenced attempts, dispatch durability, and runner portability.
- [The API, as decided](./noda-api-shape.md) — the whole composition surface after the capability, role and invocation-boundary decisions, in one picture.
- [Services and process roles](./noda-services-and-roles.md) — lifecycle-managed database and queue services, a one-process default, and an entry-point-only path to dedicated workers.
- [Plugin registry and versioning](./noda-plugin-registry-and-versioning.md) — registry integrity, naming rules, a thread registry slot, and schema versioning for replayed logs.
- [Thread protocol](./noda-thread-protocol.md) — owning the frames and the client state machine: tool calls as invocations, the quadratic text defect, live resource parts, and what an adapter is allowed to be.
- [Thread definition migration](./noda-thread-definition-migration.md) — adds plugin-declared kinds of interactive work, separates definitions from instances, and migrates Todo without introducing a Workflow abstraction.
- [A chat client that belongs to the application](./noda-chat-client.md) — borrowing the AI SDK's internals instead of depending on it, and the reactive thread that a transcript model cannot express.
- [Streaming lessons](./noda-streaming-lessons.md) — what a production turn runtime and the AI SDK already know: the transport seam, chunk lifecycles, durable replay, and the failure modes that only appear in production.
- [What a resource is, and what the cache will accept](./noda-resource-projection-contract.md) — a resource schema is a projection contract, not a table; and the three ways the cache is currently lied to.
- [Client runtime](./noda-client-runtime.md) — scoped normalized state, race-free reconciliation, ordered threads, overlays, and recovery guarantees.
- [Resource persistence and database schema](./noda-resource-persistence-and-schema.md) — define Resources once, derive ORM artifacts, use normal migrations, and verify deployed schema compatibility.
- [Performance, memory, and load testing](./noda-performance-and-load-testing.md) — representative workloads, budgets, soak and chaos tests, observability, and bounded-resource guarantees.
- [Auth ideas](./auth-ideas.md) — auth as a plugin, portable session contract, host binding, and authorization across every access path.
- [Topic access and filtering](./noda-topic-access-and-filtering.md) — deny-by-default topic exposure, server-owned subscription authorization, optional event filtering, replay safety, and policy freshness.

- **[The Projection Boundary](./projection-boundary.md)** — the same problem in
  actions, threads and resources: handing a client from durable truth to live
  observation without a gap or an overlap. Two answers exist, they were written
  separately, and the third subsystem has no answer at all.

## Comparative

- [Lessons from DeepSeek Harness](./deepseek-harness-lessons.md) — what an agent
  harness a layer above Noda already knows: asserted log invariants, compaction
  that releases its lock last, capability seams, and why Cordis's dynamic plugin
  tree would cost Noda its type spine.
