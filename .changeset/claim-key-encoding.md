---
'@noda/core': patch
---

Request keys are claimed under an unambiguous, versioned identity. The claim key joined org, user,
action and request key with colons, so principals whose ids contain a colon could share a key (org
`a:b` with user `c`, org `a` with user `b:c`), and a principal without a user shared one with a
user named `-`; the second was handed the first's retained outcome. Outcomes retained under the old
keys are not consulted after upgrading: a request retried across the upgrade runs again, and the
old entries expire with the store's TTL.
