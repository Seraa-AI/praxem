---
'@praxem/vite': minor
'@praxem/core': patch
---

After a dev server restart, HTTP and sockets use the same, current runtime. Vite starts the new server before it closes the old one. The plugin used to attach sockets to the previous runtime, which the old server then closed: live updates stopped ("Connection is closed"), while HTTP moved to a fresh runtime. The plugin now closes the previous runtime before building the next. Pass `praxem` as a function so each restart builds from the edited code. A runtime passed directly is refused on restart with a message saying so.

`createPraxem` also warns (`runtime.stale-app`), naming the missing actions, when it hands back a cached runtime built from an earlier version of the app, instead of letting those actions fail as a bare 500.
