# Todo V2

This is the executable compression prototype described in
[`docs/ideas/noda-todo-compression-redesign.md`](../../../../../docs/ideas/noda-todo-compression-redesign.md).

It is intentionally not registered in the demo application yet. The current
`todos` plugin remains the compatibility fixture while `todos-v2` shows the
desired domain-facing shape.

Notable differences:

- a Todo no longer permanently owns a Thread;
- `start`, `finish`, and `fail` are explicit domain transitions;
- child Todo execution inherits the current causal Thread;
- inference remains an application-provided facility;
- projection and collection invalidation remain store/runtime concerns;
- lifecycle transitions use typed Action-object invocation without output casts;
- recursive self-invocation remains the one temporary string boundary.

Scheduling is intentionally absent. The current runtime cannot atomically
commit a scheduled Invocation and the Todo's scheduled state. Adding the old
two-write flow would make V2 simpler-looking but incorrect. Scheduling should
return after the durable invocation record and domain transition cross one
commit boundary.

V2 can replace the current plugin only after the runtime supplies:

1. a typed recursive/self Action reference;
2. durable child invocation identity and retry behavior;
3. atomic domain mutation, invocation state, and projection intent;
4. semantic Part retention such as `latest`;
5. durable atomic scheduling.
