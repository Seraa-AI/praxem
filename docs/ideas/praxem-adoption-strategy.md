# Praxem Adoption Strategy

Where the positioning note argues what Praxem should own, this one argues what Praxem should _ship_, and to whom. The two are not the same decision, and the difference is worth making deliberately rather than by default.

> **As a full framework, adoption odds sit in the same low band as any new full-stack framework. As a layer — durable threads, typed realtime state, the part protocol — usable inside a Next or TanStack app tomorrow, they are meaningfully higher.**

## The case against, taken seriously

Full-stack frameworks with their own primitives face a brutal bar: they must win the boring eighty percent, not the exciting twenty. Meteor, Redwood, and Blitz each stalled or pivoted at exactly that line. Convex cleared it by owning the database — the one move Praxem explicitly rules out.

"Bring your own auth, database, jobs, inference, and host framework" sounds like freedom. In practice it means:

- **the adapters become the product**, and adapter surface is unbounded maintenance;
- **Praxem cannot guarantee its own headline properties.** Durable suspension needs a durable executor. Version-based reconciliation needs somewhere to keep a version. A framework whose core promises depend on which adapter the user chose is hard to document and harder to trust.

The larger cost is that adoption reads as all-or-nothing. Resources, actions, and the normalized client arrive as a set. Nobody rewrites a working application for realtime hygiene, however correct the hygiene is.

## The case for

The problem is real, expensive, and currently hand-rolled at every team building agentic product. Stream/state duality, resumability, identity for model output, gated execution — everyone hits all four, everyone solves them badly, and no solution is portable. That is the textbook pre-framework condition.

The specific wedge has no direct competitor:

| Existing tool                 | Where it stops                                        |
| ----------------------------- | ----------------------------------------------------- |
| AI SDK                        | at the stream boundary                                |
| Convex                        | reactivity, but no thread semantics or approval gates |
| Temporal                      | durability, no client story                           |
| Replicache / Zero / LiveStore | sync, no AI model                                     |

The intersection — durable typed threads over a normalized cache, where agent writes go through the same authorized actions as button clicks — is unoccupied.

Type inference is also a proven adoption engine. tRPC won on a ninety-second demo. If `App['_types']` delivers real end-to-end inference with no codegen step, that demo exists here too.

## Who adopts

Not the team bolting a chat sidebar onto an existing SaaS. They should use the AI SDK, and they will.

The fit is greenfield teams of two to eight building products where agents write to domain state and humans must see it, gate it, and resume it: ops copilots, agentic CRMs, review tools in legal and finance, coding agents with real UI. Plus platform teams inside larger companies already building a worse version of this in-house and aware of it.

## Four things that decide it

1. **Layer one must be cheaper than tRPC + TanStack Query.** If plain CRUD costs more lines than the incumbent, nobody ever reaches the threads. This is the number-one risk and it is measurable today.
2. **Incremental adoption.** Can one plugin live inside an existing Next application and own one feature, with everything else untouched? If yes, the blast radius of trying Praxem drops from "rewrite" to "an afternoon" — probably worth more than any technical decision in the codebase.
3. **A default stack.** `npx create-praxem` should pick a database, a job runner, and an auth provider. Pluggability is the escape hatch, not the onboarding path. The pitch currently leads with the escape hatch.
4. **Lead the documentation with the scheduled agent that asks permission and survives a deploy** — not a todo app. The todo app is the right stress test and the wrong advertisement; it makes the framework look like ceremony around a checkbox.

## The positioning consequence

"AI-first application runtime" is abstract enough that a developer cannot tell whether it is for them.

> **Durable, resumable threads and typed realtime state for agents that write to your database.**

That tells them in one line. If the unbundled layer is the product, the README's first sentence should be this one.

---

## Review commentary

Three notes from implementation, since this doc is a bet and bets should be checked against what exists.

### The layer-one cost test is runnable this week

The claim in §1 is falsifiable now. Build the non-AI todo — list, create, complete, delete — twice: once on Praxem, once on tRPC + TanStack Query, same UI. Then compare two numbers, not one:

- lines of application code;
- **concepts a reader must learn before the code makes sense.** Praxem's count today is resource, action, part, topic, context, plugin, app, collection source. tRPC's is router and procedure. That gap is the real adoption tax, and it is larger than the line-count gap.

If Praxem loses on lines, layer one has a problem. If it wins on lines but loses badly on concepts, the API needs collapsing before anything else gets built.

### Incremental adoption is closer than this note assumes

Worth recording, because it changes what §2 costs. Three of the four pieces already hold:

- `createHttpHandler` takes Portable `Request`/`Response` and a path prefix, so it mounts inside any host at any route;
- `@praxem/node-ws` exposes `handleUpgrade` separately from `attach`, so it can share a server it does not own;
- the client is an ordinary object with no global state, so it coexists with an existing query client.

What actually blocks a single-feature adoption is narrower: `defineApp` wants the whole plugin set, and the React provider assumes one client for the tree. Neither is deep. Someone should try mounting the Todo plugin inside a stock Next app and record the friction — that is a day of work and it either validates §2 or produces the list of what to fix.

### This doc and the registry doc pull in opposite directions

Tonight's other note recommends threads become a fifth plugin registry slot (`threads: { execution }`), so a thread's run handler, subject, and part subset have somewhere to be declared and authorized.

This note argues the durable thread log is the standalone product — the piece usable in a Next app tomorrow, without adopting plugins at all.

Both cannot be fully true. If threads are only reachable through `definePlugin`, the unbundled layer does not exist; if threads are standalone, their declaration cannot live exclusively in the plugin registry.

The reconciliation is probably that the thread runtime takes a **part registry** rather than an app: a plain map of part names to schemas, which `defineApp` supplies automatically when someone uses plugins, and which a standalone user passes by hand. That keeps the registry slot as sugar over a lower-level API instead of the only door. Worth settling before either piece is built, because it decides whether `@praxem/core` can be split.
