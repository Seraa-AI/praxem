---
'@praxem/core': minor
---

Action contracts: `actionRef(id, { input, output, effect, describe })` declares an action without implementing it. The owning plugin implements it with `action({ ref, execute })`, which takes every schema from the contract. Any plugin calls it with `ctx.invoke(ref, input)` or `ctx.schedule(ref, input)`, typed by the same schemas. Plugins that call each other no longer degrade to `any`, and nested results need no `z.parse`. `execute` must return what the output schema accepts. An implementation can't restate the contract's schemas, must be registered under the contract's id, and a second contract declared with the same id is refused at runtime. Calls through a contract go through the usual guards, validation and transaction.
