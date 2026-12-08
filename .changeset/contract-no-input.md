---
'@praxem/core': minor
---

An action whose contract takes no input is called the way an inline action without input always was: with nothing, `undefined` or `{}`, through `ctx.invoke`, `ctx.schedule`, a caller or the client. Before, its input was exactly `void`, so `run({})` stopped compiling the moment an action moved to a contract. An object with properties is still refused. Exported as `NoInput`.
