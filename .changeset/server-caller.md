---
'@noda/core': minor
---

`createCaller<App>(runtime, principal, { surface? })` lets server code call actions, typed by the
app the way a client is: `caller.invoke('notes.create', input)` checks the action id, the input and
the output. It's for code that isn't an action, such as a socket gateway, a queue processor or an
agent's tools. Each call meets the same guards, validation and transaction as any other, and
`surface: 'agent'` applies agent-only guards.
