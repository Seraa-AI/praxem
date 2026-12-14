---
'@praxem/client': minor
'@praxem/react': patch
---

Report failed actions once. `createClient({ onActionError })` is called for every action call that fails, with the error and the action and input, and the call still throws. A caller that words its own message passes `handled: true`, or uses `.result()`, now on every caller, which resolves to `{ ok: true, data }` or `{ ok: false, error }` instead of throwing. Neither is reported, nor is a call its own `signal` aborted or one a principal change overtook. `useAction` gains `run(input, { handled: true })` and `result(input)`. New exported type: `ActionResult`.

Breaking: `ActionCaller` is now an interface with a `result` method, so a function written by hand where an `ActionCaller` is expected needs one.
