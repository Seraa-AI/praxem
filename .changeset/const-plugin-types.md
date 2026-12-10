---
'@praxem/core': minor
---

Actions in a plugin declared in its own `const`, such as a plugin in its own file, are typed like any other. An action there with no input schema had its input typed `any`, so calling it with nothing failed to compile; one with no output schema had its output typed `any`, so mistakes with the result compiled; and in the object form (`actions: { … }`) its `ctx` accepted facilities it never declared. Now no input means it can be called with nothing, the output is what `execute` returns, and `ctx` holds what the action composed. Code that relied on that `any` may now report type errors it was hiding.

Praxem's types now need TypeScript 5.4 or later, declared as an optional peer dependency of `@praxem/core`.
