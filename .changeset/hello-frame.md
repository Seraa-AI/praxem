---
'@noda/protocol': minor
'@noda/client': minor
'@noda/node-ws': minor
---

A socket now opens with `hello`. The client sends the protocol version and an optional `token`, and
the server answers `welcome` before it reads anything else.

- **Bearer tokens on sockets.** `websocketTransport(url, { token })` sends a credential the
  browser cannot put on an upgrade. The server hands it to your principal resolver as
  `Authorization: Bearer`, so one resolver covers HTTP and the socket.
- **Refusals end the retrying.** A refused principal closes with 4403 and an unsupported version
  with 4426. The client then stops as `unauthorized` or `incompatible` instead of reconnecting
  forever, and `reconnect()` tries again. The close codes are exported as `SOCKET_CLOSE`.
- **Fixed: early frames were lost.** Frames a client sent while its principal was still
  resolving were silently dropped. They are now held and read in order.
