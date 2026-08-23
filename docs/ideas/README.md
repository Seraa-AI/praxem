# Noda Ideas

Working architectural and product ideas. These are design inputs, not frozen specifications.

**Start here:** [Noda thesis](./noda-thesis.md) — plugin-first, AI-native: the umbrella note the rest expand on.

## Product and positioning

- [Noda positioning](./noda-positioning.md) — why Noda should own the application around inference rather than inference itself.
- [Adoption strategy](./noda-adoption-strategy.md) — who adopts, what to ship first, and whether Noda is a framework or a layer.
- [Plugin anatomy](./noda-plugin-anatomy.md) — one primary concept, progressive disclosure, and the plugin as the compression boundary.
- [First migration](./noda-first-migration.md) — the legal collaboration app: coexistence with GraphQL, the content/metadata boundary, and resource envelopes in action output.
- [Action runtime merge](./noda-action-runtime-merge.md) — what merges from the legal app's own action-runtime design, what Noda's version supersedes, and the order it lands in.

## Runtime design

- [Architecture notes](./noda-architecture-notes.md) — risks, validation questions, and the recommended falsification spike.
- [Invocation lifecycle](./noda-invocation-lifecycle.md) — commit boundaries, projection durability, retries, concurrency, and client convergence.
- [Runners and background execution](./noda-runners-and-background-execution.md) — hosted execution, fenced attempts, dispatch durability, and runner portability.
- [Plugin registry and versioning](./noda-plugin-registry-and-versioning.md) — registry integrity, naming rules, a thread registry slot, and schema versioning for replayed logs.
- [Thread protocol](./noda-thread-protocol.md) — owning the frames and the client state machine: tool calls as invocations, the quadratic text defect, live resource parts, and what an adapter is allowed to be.
- [Streaming lessons](./noda-streaming-lessons.md) — what a production turn runtime and the AI SDK already know: the transport seam, chunk lifecycles, durable replay, and the failure modes that only appear in production.
- [Client runtime](./noda-client-runtime.md) — scoped normalized state, race-free reconciliation, ordered threads, overlays, and recovery guarantees.
- [Resource persistence and database schema](./noda-resource-persistence-and-schema.md) — define Resources once, derive ORM artifacts, use normal migrations, and verify deployed schema compatibility.
- [Performance, memory, and load testing](./noda-performance-and-load-testing.md) — representative workloads, budgets, soak and chaos tests, observability, and bounded-resource guarantees.
- [Auth ideas](./auth-ideas.md) — auth as a plugin, portable session contract, host binding, and authorization across every access path.
- [Topic access and filtering](./noda-topic-access-and-filtering.md) — deny-by-default topic exposure, server-owned subscription authorization, optional event filtering, replay safety, and policy freshness.
