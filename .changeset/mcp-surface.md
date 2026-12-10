---
'@praxem/core': minor
'@praxem/mcp': minor
---

A Praxem app can be an MCP server. `Surface` gains `'mcp'`: a client outside the app, such as Claude or Cursor, acting for the person who connected it. Actions opt in with `surfaces`, which defaults to `['ui', 'agent']`, so nothing is offered to MCP until an action lists `'mcp'`. A remote call from a surface an action does not list is answered as if the action did not exist, and it is left out of the manifest and of `tools()`. Server code (`ctx.invoke`, jobs) is not refused by the list and keeps the caller's surface for its guards.

`Surface` is wider, so an exhaustive `switch` or a schema over it needs the new case, and a guard written `surface === 'agent'` does not cover MCP clients.

`tools({ surface: 'mcp' })` lists and calls as that surface (`'agent'` remains the default), and a tool's `call` takes `{ requestKey }` so a retried call runs once.

`createPraxem` takes `mcp`, and `handler` serves it at `<prefix>/mcp` (and its RFC 9728 metadata at its own path); `praxem.mcp` exposes it and `close()` closes it. An app with an action that lists `'mcp'` fails to build without `mcp`, naming the actions; a process that serves no HTTP passes `mcp: false`. `HttpHandlerOptions` gains `endpoints`, further paths served beside the actions.

New package `@praxem/mcp`: `mcp({ name, authenticate, authorize?, resource?, learn? })`, for `createPraxem({ mcp })`, serves one `exec` tool (`help`, `learn`, `search`, `info`, `call`) over the exposed actions. The app authenticates the request and decides, per call, whether its token is enough; answering `reauthorize` sends the client a `403 insufficient_scope` so the person can approve more. Exposed actions' inputs must describe themselves as JSON Schema (Standard JSON Schema, which zod ≥ 4.2 implements) or `createPraxem` refuses to start; `toJsonSchema` covers other libraries. `createMcpHandler(praxem, options)` builds the same server for a host that mounts it itself.
