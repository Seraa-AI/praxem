---
'@praxem/core': patch
---

A guard sees what a discovery read targets: `resource` for a `list`, a `resolve`, or a watch of a record or list, and `collection`, by name, for a watch of a list. Both are absent for an action. A rule can then be declared per resource, as an extension a guard reads, rather than per plugin, so a plugin can open one resource to a kind of caller and keep another closed. `can`, `manifest` and `projectExtensions` see the same `resource`.
