---
'@noda/node-ws': minor
---

`nodaExpress(noda)` mounts Noda in an Express app: routes as middleware, and `attach(server)` for
the socket upgrade, closing the runtime with the server. Requests whose body an earlier middleware
already parsed (`express.json()`, Nest's default parser) are now read from `req.body` instead of an
empty stream.
