---
'@noda/core': minor
'@noda/client': patch
---

`createCaller<App>(runtime, principal, { surface? })` lets server code call actions with the same
tree a client has: `caller.actions.notes.create(input)`, or `caller.actions['notes.create']`, typed
by the app. It's for code that isn't an action, such as a socket gateway, a queue processor or an
agent's tools. Each call meets the same guards, validation and transaction as any other, and
`surface: 'agent'` applies agent-only guards.

Fixed in the client: awaiting a plugin's node, `await client.actions.notes`, called `notes.then` as
an action and never settled. The client's action tree is now built without a type assertion.
