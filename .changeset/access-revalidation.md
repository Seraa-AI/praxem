---
'@noda/core': minor
---

A resource whose records decide who may see others, such as a share, a grant or a membership, can
be declared `grantsAccess`. An action that writes one re-checks live sockets. The re-check is
recorded with the change, in the same transaction on a transactional outbox, so a revoked grant and
the sockets relying on it are dropped together. A function narrows the re-check to whom the record
concerns. A deletion, which carries no record, re-checks every socket. `ProjectionRecord.frame` can
now carry the control message as well as a client frame.
