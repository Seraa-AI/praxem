---
'@noda/client': patch
---

A call to an action without input sends no body, instead of `null`. The server reads both the same
way, but a strict JSON body parser in front of it (`express.json()`, Nest's default) refused a
top-level `null` with a 400 before Noda saw the request.
