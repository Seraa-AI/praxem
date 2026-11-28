---
'@noda/nest': minor
---

New package: `NodaModule.forRoot({ noda })` serves a Noda runtime from a NestJS app (Express
platform), takes the socket upgrade on Nest's HTTP server, ties the runtime's lifecycle to the
module, and exports it as `NODA` for injection.
