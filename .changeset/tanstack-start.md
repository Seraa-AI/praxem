---
'@noda/tanstack-start': minor
---

New package: `nodaStart(noda, entry)` makes a TanStack Start server entry serve the Noda socket in
production. Start's fetch-style entry has no upgrade hook, so a deployed app served HTTP and no
`/_ai`; `nodaStart` opens the runtime and adds a srvx plugin that attaches the socket to the server
running the app.
