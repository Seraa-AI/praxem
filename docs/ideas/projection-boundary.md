# The Projection Boundary

> Every subsystem in Praxem eventually asks the same question: **how do you hand
> off from durable truth to live observation without a gap or an overlap?**

Three subsystems have now asked it independently, and two have answered it
separately. The third has not answered it at all. Three separate answers will
drift, and the drift will be invisible — each failure mode is silent by
construction.

## The same shape, three times

| where     | durable side    | live side            | answer today    |
| --------- | --------------- | -------------------- | --------------- |
| actions   | store mutations | projection to topics | commit boundary |
| threads   | event log       | topic subscription   | join boundary   |
| resources | HTTP read       | resource topic       | **none**        |

In each case something is true and written down, something else is watching, and
a client has to be handed from one to the other exactly once.

## The two failure modes, and why they are not symmetrical

There are only two ways to get it wrong, and they are not equally survivable.

**Overlap** — the live stream starts before the durable read finishes, so events
arrive twice or out of order. This _sounds_ like the benign one. It is not,
because every Praxem client refuses anything at or below the cursor it has already
applied — which is exactly what makes at-least-once delivery safe. So one early
live frame advances the cursor past the replay, and the replay then **vanishes
as it lands**. Overlap silently becomes loss.

**Gap** — the durable read finishes before the live stream starts, so whatever
happened in between is never delivered at all. Straightforwardly loss, and
permanent until an unrelated event happens to overwrite the same record.

Both are invisible without a boundary. Neither throws.

## What each subsystem does now

**Actions** answered it with a transaction. The store's writes, the versions
they produce and the projection intent they justify commit together, and
delivery happens only after the commit returns. The failure it prevents:
publishing something a transaction then rolls back, or writing something nobody
is ever told about.

**Threads** answered it with a held buffer. A join subscribes but holds live
frames, reads history, then flushes the held frames minus anything the history
already carried. Neither obvious order works alone — subscribe-then-replay
overlaps, replay-then-subscribe gaps — so the boundary is explicit and the ack
(`topic.ready`) marks it.

**Resources** have not answered it. A resource topic has no replay, so the
sequence

```
GET /todo/123  →  reads v7
                  todo becomes v8
                  client joins resource/todo/123
```

leaves the client on v7 with nothing to correct it. Per-entity versions make
that self-healing on the _next_ update rather than recovered — the client stays
wrong for as long as the record stays quiet, which for most records is most of
the time.

## The primitive

Each answer above is the same three steps in a different costume:

1. **Establish a position** — a cursor, a version, a transaction — that
   separates "already true" from "not yet".
2. **Deliver everything up to it** from the durable side.
3. **Forward everything after it** from the live side, dropping anything step 2
   already covered.

A shared primitive would name that position and own the handoff, so a subsystem
declares what its durable side and live side _are_ rather than reimplementing
the dance. Something like:

```
join(topic, { since }) ->
  boundary  = establish()            // cursor, version, or snapshot marker
  history   = durable.read(since, boundary)
  live      = subscribe(after: boundary)
  deliver(history, then live)
```

The interesting design work is what "position" means per subsystem — a log
cursor for threads, a resource version for resources, a transaction for actions
— and whether one type can carry all three honestly.

## Why it is worth naming

Not for elegance. Three reasons, in order of how much they cost:

**It is the same bug three times.** Both instances found so far were found by
review, not by tests or by use, because both are silent. A third will be too.

**The answers are diverging already.** Threads use a cursor and an explicit ack
frame. Actions use a transaction and a post-commit delivery. Resources will need
a version handshake. Nothing today makes those agree, and nothing would notice
if they stopped.

**It is where the durable adapters land.** A Redis thread store answers "give me
everything after this cursor" natively; Postgres answers "commit these together"
natively. The primitive is the seam those adapters plug into, so getting it
wrong now means porting the mistake into every adapter later.

## What this is not

Not a plugin-facing concept. An application author should never write
`projectionBoundary` — they write an action, or a resource, or a thread, and the
handoff is the framework's problem. This is a rule for whoever maintains the
runtime, of the same kind as "delivery happens after the commit, never inside
it": a thing that must be true everywhere, stated once so it can be checked.

## Open questions

- Can one position type serve all three, or is the honest answer an interface
  with three implementations that share only the algorithm?
- Where does a **snapshot** fit? Thread resume from an expired cursor and the
  resource join handshake both want "state as of position N, then events after
  N" — which is the same primitive with a materialized start rather than a
  replayed one.
- Does the boundary belong to the runtime or to the session? Actions establish
  theirs inside the runtime; threads establish theirs inside a session. That
  asymmetry may be real or may be an accident of where each was written.
