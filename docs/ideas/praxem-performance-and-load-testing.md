# Praxem Performance, Memory, and Load Testing

Performance and memory behavior are architecture concerns, not late-stage optimization tasks. Praxem introduces stateful runtimes, normalized caches, replay buffers, subscriptions, thread reducers, Invocation records, dispatchers, and projection workers. Each can accumulate work or retain memory invisibly unless it has explicit bounds and tests.

> **Praxem's resource usage must be proportional to active work and intentionally retained projections—not cumulative historical activity.**

Every queue, buffer, cache, stream, subscription, tombstone, completed record, and retry loop needs a bound or retention policy.

## Goals

The performance program should answer:

- What overhead does Praxem add to an otherwise empty Action?
- How does throughput change under mixed HTTP, Invocation, and realtime traffic?
- How much memory is retained per connection, topic, Resource, Collection, Thread, and Invocation?
- Does released state become garbage-collectable?
- Can the system recover from bursts and outages without an expanding backlog?
- Does replay remain cheaper than snapshot replacement at realistic sizes?
- Are slow clients isolated from healthy clients?
- Do background workers and projection consumers converge after failure?
- Does the client avoid excessive reducer work and UI rendering during high-frequency streams?
- Do performance characteristics remain understandable as plugins are added?

The goal is not one impressive requests-per-second number. It is a set of representative workloads with explicit budgets and reproducible baselines.

## Workload model

Praxem should maintain a small workload catalog rather than one generic load test.

```ts
type Workload = {
  id: string
  description: string
  setup: WorkloadSetup
  traffic: TrafficProfile
  duration: number
  assertions: PerformanceAssertion[]
}
```

Each workload should state:

- concurrency;
- arrival pattern;
- payload size distribution;
- resource and Thread cardinality;
- expected hot and cold keys;
- failure injection, if any;
- warm-up and measurement periods;
- cleanup and retention expectations; and
- pass/fail budgets.

## 1. Invocation throughput

Benchmark Actions with deliberately different profiles:

```text
no-op Action
context-resolution-only Action
CPU-light store Action
Redis-backed Resource mutation
streaming AI-shaped Action with a fake executor
background Runner Invocation
multi-Resource commit
version-conflict failure
output-validation failure
```

The no-op Action is essential because it reveals Praxem's own overhead without database, model, or application work hiding it.

Measure:

- Invocations per second;
- p50, p95, and p99 end-to-end latency;
- queue wait time;
- context resolution time;
- Action execution time;
- output validation time;
- commit time;
- projection-intent persistence time;
- allocations and retained memory per Invocation;
- Redis operations per Invocation;
- event-loop utilization and delay; and
- failure-classification overhead.

Invocation timing should be phase-aware:

```ts
type InvocationTimings = {
  queueWaitMs?: number
  claimMs?: number
  contextResolutionMs: number
  executionMs: number
  validationMs: number
  commitMs: number
  projectionIntentMs: number
  totalMs: number
}
```

## 2. Realtime fan-out

Exercise different subscription shapes:

```text
one Resource → many subscribers
many Resources → one subscriber
one Thread → many subscribers
many Threads → many subscribers
one socket → many topics
many sockets → one hot topic
```

Example test points:

```text
1,000 clients × 10 topics
10,000 clients × 2 topics
1 Resource update × 10,000 subscribers
1,000 concurrent streaming Threads
```

Measure:

- event-to-frame latency;
- p50, p95, and p99 delivery latency;
- frames and bytes per second;
- memory per connection;
- memory per topic membership;
- topic join/leave throughput;
- projection-consumer lag;
- delivery retry rate;
- per-client output-buffer size;
- dropped or disconnected slow consumers; and
- CPU spent encoding the same event for many clients.

A slow browser must never create an unbounded server buffer. The transport needs explicit per-connection byte and frame limits with a documented recovery behavior.

## 3. Thread streaming

Threads are likely to become a major CPU and memory pressure point because they combine durable history, replay, typed parts, and high-frequency updates.

Test:

- small progress events;
- high-frequency text deltas;
- replaceable progress parts;
- large structured result parts;
- long-running Threads;
- many simultaneous Thread streams;
- reconnect with small and large replay ranges;
- replay cursor expiry and snapshot replacement; and
- one Thread with a very large durable history.

Measure:

- bytes retained per active Thread;
- bytes retained per inactive cached Thread;
- allocation per event;
- reducer time per event;
- snapshot construction time;
- replay events per second;
- replay bytes per second;
- client notification batches per second;
- React renders per second; and
- time to interactive after Thread hydration.

Compare equivalent content delivered as:

```text
10,000 tiny text deltas
1,000 moderate deltas
100 batched deltas
```

This reveals protocol and reducer overhead that payload-throughput metrics alone hide.

## 4. Client-runtime memory

The normalized client must be tested in a real browser or browser-like runtime with garbage-collection and heap inspection support.

Workloads should include:

```text
navigate through 10,000 Resources
open and close 1,000 Threads
mount and unmount overlapping subscriptions
invalidate and refetch Collections continuously
disconnect and reconnect repeatedly
switch tenants or authenticated subjects
create, confirm, and reject optimistic overlays
hydrate and dispose multiple page states
```

Inspect retained:

- unreferenced entities;
- Collection refs and generations;
- Thread messages and parts;
- Resource tombstones;
- optimistic operations;
- topic subscription entries;
- event listeners;
- reconnect timers;
- decoded protocol frames;
- selector closures; and
- framework component references.

Peak memory is not enough. The critical test is whether memory returns toward an expected baseline after views, subscriptions, and operations are released.

## 5. Resource and database workloads

Test persistence behavior with:

- many installed plugins and generated Resources;
- large generated schemas;
- startup schema-fingerprint calculation;
- compatibility checks;
- bulk Resource reads and writes;
- indexed and intentionally unindexed Collection queries;
- Resource-version conflicts;
- transaction contention;
- projection-outbox growth; and
- migration generation time.

Praxem readiness must not inspect every table row or perform database work proportional to application data size. Schema checks should be proportional to installed definitions and database metadata.

## 6. Background Runner workloads

Exercise the first durable Runner under:

- sudden queue bursts;
- steady sustained traffic;
- duplicate Runner delivery;
- competing workers;
- worker crashes before execution;
- worker crashes during execution;
- expired leases;
- stale fenced Attempts;
- retries before commit;
- crashes immediately after commit;
- cancellation storms;
- dispatch-worker failure;
- queue submission failure; and
- projection backlog.

Measure:

- dispatch-intent backlog;
- time from Invocation creation to Runner submission;
- time from submission to claim;
- lease-renewal overhead;
- Attempts per Invocation;
- stale-commit rejections;
- duplicate authoritative commits, which must remain zero;
- recovery time after worker loss;
- dead-letter volume;
- retained memory for completed Invocations; and
- cleanup throughput under retention policies.

## 7. Failure and recovery load

Healthy-state benchmarks are insufficient. Inject failures while traffic continues:

- Redis latency and disconnection;
- WebSocket process restart;
- repeated worker termination;
- slow projection consumers;
- delayed HTTP snapshots;
- partial network partitions;
- malformed or oversized frames;
- temporary authorization failures;
- replay retention expiry; and
- mass client reconnect.

Recovery must not create an uncontrolled herd of:

```text
topic rejoins
Thread replays
Collection refetches
lease claims
dispatch retries
projection retries
```

Measure backlog growth and drain rate. The system has not recovered merely because it accepts new traffic; accumulated work must converge toward zero.

Backoff, jitter, admission limits, and recovery concurrency should be observable and configurable by the host.

## Traffic profiles

Use multiple arrival patterns:

### Constant

```text
fixed request rate for baseline comparison
```

### Step

```text
increase load in defined stages until a budget fails
```

### Burst

```text
large short spike followed by recovery period
```

### Diurnal

```text
gradually rising and falling load over a compressed interval
```

### Hot-key

```text
disproportionate traffic on one Resource, Collection, or Thread
```

### Mixed

```text
HTTP reads + Action execution + streaming + background work + reconnect
```

The mixed profile should resemble the complete Todo product rather than an artificial isolated endpoint.

## Memory testing

Memory validation needs three distinct forms.

### Short allocation benchmark

Run a fixed operation many times:

```text
1,000,000 Resource projections
100,000 Thread events
100,000 Invocation transitions
100,000 topic join/leave cycles
```

Measure allocated bytes and CPU per operation. This exposes repeated schema compilation, unnecessary object cloning, serialization overhead, and avoidable intermediate buffers.

### Heap-retention test

```text
record baseline heap
        ↓
create 10,000 subscriptions
        ↓
release all subscriptions
        ↓
force GC in the controlled test process
        ↓
record retained heap and object counts
```

Set an allowable retained-memory delta. Repeat for entities, Collections, Threads, optimistic operations, and reconnect cycles.

### Long soak test

Run a mixed workload for hours:

```text
create → execute → stream → commit → project
subscribe → navigate → unsubscribe
disconnect → replay → refetch
dispatch → claim → cancel/retry → complete
```

Graph:

- process RSS;
- JavaScript heap used and committed;
- external and Buffer memory;
- Redis memory;
- active handles;
- event-listener count;
- cache entry counts;
- topic memberships;
- replay buffers;
- Invocation and projection backlog;
- event-loop delay; and
- garbage-collection frequency and pause time.

A slow upward slope under stable cardinality is a likely leak even if the process never reaches an out-of-memory failure during the test.

## Cardinality accounting

Every stateful subsystem should expose counts and estimated bytes:

```ts
type RuntimeCardinality = {
  activeInvocations: number
  retainedInvocations: number
  activeAttempts: number
  pendingDispatches: number
  pendingProjections: number
  connections: number
  topicMemberships: number
  activeThreads: number
}

type ClientCardinality = {
  entities: number
  tombstones: number
  collections: number
  threads: number
  threadParts: number
  activeTopics: number
  pendingFrames: number
  optimisticOperations: number
}
```

Memory graphs are far easier to interpret when correlated with these counts.

## Performance budgets

Benchmarks without budgets produce numbers but not decisions. Initial budgets may be provisional, but they must exist.

Budget categories should include:

```text
no-op Invocation overhead
Resource projection application
Thread-event reduction
socket memory per connection
topic membership memory
maximum output buffer per connection
maximum pending frame count
client memory per retained entity and Thread
unsubscribe and eviction recovery
schema-check startup time
reconnect recovery time
projection backlog drain rate
```

Avoid publishing exact performance claims until representative baselines exist. Internally, record the environment with every result:

- commit and app revision;
- Node and browser versions;
- machine or container resources;
- operating system;
- Redis and database versions;
- network topology;
- workload seed and configuration; and
- cold versus warm state.

## Saturation and overload behavior

Each benchmark should continue past the comfortable operating point to identify saturation.

Observe whether overload produces:

- increasing latency with stable memory;
- bounded rejection;
- growing queues;
- runaway memory;
- event-loop starvation;
- retry amplification;
- reconnect amplification; or
- cross-tenant interference.

Praxem should prefer explicit bounded degradation:

```text
admission rejected
slow consumer disconnected
replay replaced by snapshot
Collection refetch delayed
Runner submission throttled
```

over unbounded buffering and eventual process failure.

## Instrumentation boundaries

Instrumentation should be available from the runtime without leaking a metrics product into plugin code.

Useful server spans:

```text
invocation.create
dispatch.submit
attempt.claim
context.resolve
action.execute
output.validate
invocation.commit
projection.deliver
thread.append
topic.fanout
```

Useful client spans:

```text
snapshot.fetch
snapshot.hydrate
topic.join
frame.decode
resource.apply
collection.invalidate
thread.reduce
replay.recover
selector.notify
```

Every load-test result should correlate latency with errors, retry counts, queue depth, event-loop delay, and memory—not report throughput alone.

## Benchmark layers

```text
Microbenchmarks
→ schemas, codecs, reducers, normalization, key construction

Component load tests
→ InvocationStore, dispatcher, commit adapter, projection worker, socket fan-out

Browser benchmarks
→ cache retention, subscriptions, selectors, React rendering

End-to-end load
→ HTTP + Invocation + commit + Redis + WebSocket + client

Soak and chaos tests
→ leaks, retries, failover, backlog convergence
```

Microbenchmarks help find implementation regressions. Only end-to-end and failure workloads validate the architecture.

## Todo reference workload

The first representative workload should exercise the complete Todo path:

```text
HTTP list read and normalization
        ↓
resource and Thread topic joins
        ↓
background todos.execute Invocation
        ↓
typed progress stream
        ↓
fenced Redis commit
        ↓
full Resource projection
        ↓
Collection invalidation and HTTP refetch
        ↓
Thread completion
```

Use a fake executor with configurable behavior:

```ts
type FakeExecutorProfile = {
  durationMs: number
  progressEvents: number
  resultBytes: number
  failureRate: number
  jitterMs: number
}
```

This keeps the workload deterministic and avoids measuring an external model provider instead of Praxem.

Test matrices should vary:

- concurrent users;
- Todos per user;
- active Threads;
- progress events per execution;
- subscribers per Resource;
- background workers;
- client reconnect frequency;
- Redis latency; and
- result payload size.

## Client rendering measurements

The client can reconcile frames quickly while React still performs poorly. Measure separately:

- reducer/application time;
- notification batching time;
- selector execution count;
- component render count;
- commit duration;
- dropped frames or long tasks; and
- time from server event to visible UI.

The acceptance target should not be one render per text token or progress frame. Replaceable events may be coalesced for rendering while durable cursor order remains correct internally.

## Regression testing

Store baseline results as versioned artifacts:

```text
benchmarks/results/
  baseline.json
  current.json
```

Continuous integration should run stable short benchmarks and fail on statistically meaningful regressions rather than tiny noisy differences.

Long soak, high-concurrency, and chaos suites can run on scheduled or dedicated infrastructure.

Compare:

- median across repeated trials;
- confidence or variance;
- p95 and p99 latency;
- allocation per operation;
- retained heap after cleanup; and
- maximum backlog and recovery time.

## Questions the benchmarks must answer

- Does schema parsing dominate full-snapshot projection cost?
- Does context composition allocate excessively per Invocation?
- Do Thread reducers copy entire message arrays for each delta?
- Do selectors preserve referential stability?
- Do Collection refs prevent entity garbage collection indefinitely?
- Do tombstones and completed Invocation records grow without bounds?
- Does one multiplexed socket outperform many sockets as expected?
- What happens when one subscriber cannot consume frames quickly enough?
- At what replay size is HTTP snapshot replacement cheaper?
- Can projection workers drain a backlog faster than normal traffic creates one?
- Does the dispatch layer become a bottleneck before the Runner?
- Does schema compatibility checking remain cheap with hundreds of plugins?
- Does tenant-local overload affect unrelated tenants?
- Does recovery traffic amplify the original failure?

## Acceptance criteria for the first spike

The initial spike should not claim production scale, but it should demonstrate:

1. A repeatable workload harness committed with the codebase.
2. Phase-level Invocation timing and cardinality metrics.
3. Bounded per-connection and replay buffers.
4. Reference-counted subscriptions that release memory after unmount.
5. Entity and Thread eviction that returns memory toward baseline.
6. Duplicate delivery without duplicate authoritative commits.
7. Reconnect storms with bounded concurrency and jitter.
8. Projection backlog convergence after a temporary Redis or socket outage.
9. Stable client rendering under batched progress streams.
10. Stored baseline results with documented hardware and configuration.

## Core invariants

1. **Resource usage is proportional to active work and configured retention, not historical activity.**
2. **Every buffer, cache, queue, stream, retry loop, and durable record has a bound or retention policy.**
3. **Overload produces explicit bounded degradation rather than unbounded memory growth.**
4. **Performance is measured across latency, throughput, memory, backlog, recovery, and UI responsiveness.**
5. **Failure recovery must converge; accepting new traffic alone is not recovery.**
6. **Benchmarks use deterministic fake domain and inference work when measuring Praxem itself.**
7. **Performance budgets and workload definitions are versioned alongside the architecture they validate.**

## Final position

> **Praxem should earn its abstractions under load. The Todo spike must prove not only correctness, but bounded memory, understandable saturation, recoverable backlogs, and stable client behavior under representative mixed workloads.**

Performance results should feed architecture decisions. If a supposedly elegant abstraction causes excessive allocations, replay amplification, unbounded retention, or pathological tail latency, the spike should treat that as evidence against the abstraction rather than something to hide behind future optimization.
