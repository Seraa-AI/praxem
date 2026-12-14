---
'@praxem/client': minor
'@praxem/react': minor
---

Report failed actions once. `createClient({ onActionError })` is called for every action call that fails, with the error and the action and input, and the call still throws. A caller that words its own message passes `handled: true`, or uses `.result()`, now on every caller, which resolves to `{ ok: true, data }` or `{ ok: false, error }` instead of throwing. Neither is reported, nor is a call its own `signal` aborted or one a principal change overtook, whether it failed or came back after. Reads (`useRead`, collections) keep their own `error`. An error that isn't an `Error` arrives wrapped, with the original as `cause`. `useAction` gains `run(input, { handled: true })` and `result(input)`. New exported type: `ActionResult`.

Breaking: `ActionCaller` is now an interface with a `result` method, and `UseActionResult` has a required `result`, so a function or a hook result built by hand (a test mock of `useAction`, say) needs one.
