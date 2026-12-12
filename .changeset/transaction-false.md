---
'@praxem/core': patch
---

An action can run without a transaction, for work that waits on a model, a provider or a person: `action({ transaction: false })`.

- Its body holds no transaction. Each `ctx.invoke` it makes commits on its own and is delivered when it does, so a long run shows its progress while it waits. A failed step can be caught and the action carries on. One that isn't caught fails the action, and the steps that committed stay committed.
- Each `ctx.store` write commits alone, together with its projection.
- `ctx.schedule`, `ctx.unschedule` and `ctx.event.emit` are persisted at the call, through the outbox where there is one, before the action's outcome, failed or not, and kept whatever the action does next. One that can't be persisted fails the action. Each attempt is its own intent: give a schedule its own `key` if a retry must not queue it twice. An emit takes none, so a retried action emits again. `ctx.tx` is `undefined`.
- Its result's `changes`, and its error's `invalidate`, name everything its steps and writes committed, once each, a failed step's included, so a client without a socket stays current.
- Guards, validation, the principal, the request key and tracing are unchanged.
- Called with `ctx.invoke` from an action that has a transaction, it is refused, before any thread turn opens for it: schedule it, or set `transaction: false` on the caller too.
- `ctx.invoke(action, input, { requestKey })` names a step's work, from a `transaction: false` action. A retried action runs its body again, and a step whose key already committed returns its stored outcome instead of running twice. The same key with different input is refused. It needs the idempotency store `createPraxem` has by default. A `requestKey` on a call that joins its caller's transaction is refused.

`InvokeFromActionOptions` is now exported.

Nothing replays or resumes a retried action, and keys don't make a provider's side effect happen once: pass the step's key to the provider's own idempotency API where it has one.
