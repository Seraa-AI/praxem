# Lessons from DeepSeek Harness

Status: comparative analysis and recommended actions, not an implementation
specification.

## Provenance

Read on 2026-08-24 from [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness)
at `master` (~190k stars, last pushed 2026-08-21): the README, `docs/architecture.md`,
`docs/cordis-primer.md`, and the `session`, `compaction`, and `workflow` subsystem
documents.

One framing correction first, because it decides what is worth copying.
**DeepSeek Harness (`dsh`) is an agent harness — a product** you run with
`npx @deepseek-ai/dsh web`. It sits a layer above Praxem: where Praxem is a library
whose output is a typed application, dsh is an application whose output is an
agent session. Borrow its mechanisms. Do not borrow its positioning, and do not
read its package list as a roadmap.

---

## 1. Where the current corrections land

The corrections in [architecture correction guide](./praxem-architecture-correction-guide.md),
[Todo compression redesign](./praxem-todo-compression-redesign.md),
[thread definition migration](./praxem-thread-definition-migration.md) and
[action-object invocation migration](./praxem-action-object-invocation-migration.md)
cohere around one rule:

> If the developer is making a domain decision, keep it explicit. If they are
> making a coordination decision required to preserve that domain decision, Praxem
> should absorb it.

That rule is operational rather than aspirational. It keeps `start`, `finish`
and `fail` as separate Actions — work began, work ended — while deleting the
comment that explains why nesting them creates a commit boundary. The
"APIs that deserve suspicion" list is the right guardrail, because the tempting
fix (`ctx.afterCommit`, `ctx.newTransaction`) would expose the runtime more
cleanly while still exposing it, moving Praxem toward a coordination toolkit
rather than a framework that owns coordination.

[The projection boundary](./projection-boundary.md) is sharper than the earlier
TODO entry, and the sharpening carries weight: **overlap silently becomes loss.**
Because every client refuses anything at or below the cursor it has applied, one
early live frame advances past the replay and the replay vanishes as it lands.
That turns "gap versus overlap" from two symmetric bugs into one bug with two
doors, which is what justifies a shared primitive rather than three tidy
implementations.

### The tension the new documents have not resolved

The compression redesign's phases amount to a durable invocation graph:
deterministic child keys for retry deduplication, phase-aware resume, and
scheduling that commits atomically with the domain transition it belongs to.
That is a substantial portion of a durable executor, built in-house.

[Adoption strategy](./praxem-adoption-strategy.md) argues the opposite constraint:
Praxem cannot guarantee headline properties it does not own, and durable
suspension needs a durable executor.

So the compression boundary is now **demanding the exact capability the
positioning says not to own**. Both documents are internally consistent and they
have not met. This should be settled deliberately before Phase 3 commits the
implementation, not discovered during it.

dsh is one data point on the question: it runs workflow scripts in worker
threads it owns, but keeps that capability optional, off the agent-loop spine,
and exposed as a tool rather than as architecture.

---

## 2. What transfers

Ranked by value to Praxem specifically.

### 2.1 "Model-visible means logged," enforced by a runtime invariant

The strongest idea in dsh, and it is a pattern rather than a feature:

> Anything that reaches a model request must be reconstructable from the log,
> and a runtime invariant asserts it.

Praxem has the exact analogue and states it only in a doc comment:

> A write that does not go through a bound store is invisible to Praxem.

Today that is tribal knowledge. The day someone reaches past the tracked wrapper
to the raw `impl`, the write lands, nothing projects, and no test fails. The same
applies to the client half — client-visible means projected.

Promoting both to development-mode assertions is cheap, and the projection
boundary note supplies the argument for urgency: **both instances of the
durable/live bug found so far were found by review, not by tests or by use.** A
class of bug that only review catches is a class of bug that deserves an
assertion.

### 2.2 Compaction, and releasing the lock last

dsh's compaction seam is what [TODO.md](../../TODO.md) asks for when it says full
replay is not a recovery strategy at scale and wants a thread snapshot at a
cursor. Two details are worth taking outright.

**Compaction is itself logged.** `compaction/start` → `compaction/summary` →
`compaction/end` are appended to the same event log they compact, so the
operation is replayable and auditable rather than a mutation that erases its own
evidence.

**The lock brackets the whole operation and releases last.** A crash
mid-compaction therefore leaves a detectable orphaned `start` rather than an
`end` that falsely claims the work finished.

That second discipline generalizes directly to the compression redesign's
requirement to resume parent finalization after a crash. Record the phase, close
it last, and a crash becomes _detectable_ rather than _ambiguous_ — the same
instinct as "guessing is worse than asking."

### 2.3 Capability seams: definition, provider, consumer

dsh's rule:

> A seam has three roles — a Service Definition declaring the interface, a
> Service Provider implementing it, and a Consumer using it. A package may
> combine roles, but one role alone is not a seam; adding a capability means
> designing all three.

This is a concrete answer to the adoption note's fear that the adapters become
the product with unbounded maintenance surface. Requiring an interface, an
implementation, and a real consumer to be designed together is what stops an
adapter surface sprawling.

`TransactionRunner` already follows the rule accidentally — definition in core,
`createMemoryTransactionRunner` as provider, the store factory as consumer.
Naming the rule would make the next several adapters consistent by construction
rather than by luck.

### 2.4 Make composition inspectable

`dsh --profile web --dump-config` prints the plugin tree the machine actually
boots, and any row it prints can be replaced by a patch.

`defineApp` is opaque by comparison. Middleware ordering — host, then app, then
plugin, then action — is invisible at runtime, and ordering bugs in middleware
are among the most miserable to diagnose because nothing is wrong at any single
site. A `runtime.describe()` emitting actions, resources, parts, topics, and the
resolved middleware chain per action is roughly a day of work and pays back
permanently.

### 2.5 Turn and step, and recording the attempt

dsh closes a turn durably **even when it spent no step**: a rejected or empty
first claim still writes `turn/start` and `turn/end` with a `TurnEndReason`, so
the log records that something was attempted and refused.

Praxem's `message.failed` carries an error, but there is no vocabulary for "this
turn was correctly declined." Once thread access policy lands
([thread definition migration](./praxem-thread-definition-migration.md) §5), that
distinction is exactly what a denied `create` or `send` needs — a refusal is not
a failure, and a transcript that cannot tell them apart is a transcript that
reads dishonestly.

### 2.6 Convergent validation on retention

dsh's todo event is annotated:

> Whole-list snapshot; latest write wins on replay. Log-only UI state; never
> derived history.

That is precisely the reasoning behind the proposed `retention: 'latest'` in the
compression redesign, and behind the existing split where structured parts send
snapshots while text sends deltas. Two teams reached the same distinction
independently, from different problems. That is about as much external
confirmation as a design decision of this kind can get.

### 2.7 Workflow: dsh corroborates the refusal

This looked like a counterexample and is not. dsh ships a `workflow/` package,
but it is a _dynamic-workflow capability family_ that runs **model-authored**
orchestration over subagents, exposed to the model through `ctx.tools`, and
explicitly not part of the agent-loop spine. It is not domain orchestration.

So the position in the thread definition migration — _Actions orchestrate
Actions; no Workflow abstraction_ — is not contradicted by the largest agent
harness in the world. It is corroborated: they kept workflow optional, off the
spine, and consumer-facing.

---

## 3. What does not transfer

### Cordis's dynamic plugin tree would cost Praxem its type spine

Cordis composes a plugin tree at boot from profiles, bundles and patch files.
Services claim a stable `ctx.<key>`; `inject` makes a plugin wait until the
services it names exist, so load order is expressed as requirements rather than
boot sequencing; and registrations are reversible effects installed through
`ctx.effect()` so unload unwinds them.

That directly addresses Praxem's second adoption blocker — `defineApp` wants the
whole plugin set — and it is genuinely elegant.

Note what it costs them. `ctx.tools` is a **runtime registry keyed by string.**
There is no `AppActions<Plugins>` intersection, no typed client without a
codegen step, and no compile error for calling a capability that was never
mounted. Praxem's entire inference story depends on the plugin set being a static
tuple known to the compiler.

**Dynamic composition and end-to-end static typing are in genuine tension.** dsh
chose dynamism because it is a product that must be reconfigurable from a YAML
patch by an end user. Praxem is a library whose selling point is that the compiler
knows everything. Copying the mechanism would trade away the thing tRPC proved
people adopt for.

The transferable half is narrower and still valuable: **separate registration
from composition**, so one plugin can be mounted inside an existing application
without that application owning the whole set, while the statically-known case
keeps its typed path. That is a much smaller change than adopting Cordis, and it
is what incremental adoption actually requires.

### Reversible effects, however, should be taken

Praxem has no teardown story at all. That is why the reference app keeps its
runtime on `globalThis.__praxemRuntime` — a workaround for a missing disposer, not
a dev-server quirk. Any future story for hot reload, runtime plugin installation,
or test isolation needs registrations that unwind.

---

## 4. Recommended actions

Two cheap, two structural.

|            | Action                                                               | Why now                                                             |
| ---------- | -------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Cheap      | Assert the invisible-write invariant in development mode             | The bug class is only caught by review today                        |
| Cheap      | Add `runtime.describe()` for the composed graph and middleware order | Middleware ordering is currently undebuggable                       |
| Structural | Adopt the seam rule before writing more adapters                     | Prevents the adapter surface the adoption note fears                |
| Structural | Resolve compression-versus-executor in the docs                      | Phase 3 otherwise commits to building a durable executor by default |

---

## Open questions

- Should the invariant assertions be development-only, or should a production
  runtime also refuse an untracked write? Refusing is safer and would break
  applications that reach past the wrapper deliberately.
- Does `runtime.describe()` become a protocol surface — a client asking the
  server what it can do — or does it stay a local debugging affordance? The
  manifest already exists and overlaps.
- Where does compaction sit relative to
  [the projection boundary](./projection-boundary.md)? Both want "state as of
  position N, then events after N," which suggests a compacted thread and a
  resource join handshake are the same primitive with a materialized start
  rather than a replayed one.
- If registration separates from composition, what carries the type information
  for a plugin mounted at runtime — and is an untyped mount an acceptable
  second-class path, or a hole in the guarantee?
