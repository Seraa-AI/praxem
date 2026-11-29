---
'@noda/core': minor
---

Options per runner. An app declares each runner's own options in `RunnerOptions`, under the name it
has in `runners`. `ctx.schedule` then takes them only with that runner named:
`{ runner: 'background', priority: 1 }` type-checks, and `{ runner: 'durable', priority: 1 }`,
`{ priority: 1 }` or an undeclared runner name don't. A driver reads its own options typed with
`defineRunner<Value, RunnerOptionsOf<'background'>>`. `JobOptions` remains for options every runner
accepts. While no `RunnerOptions` are declared, nothing changes.
