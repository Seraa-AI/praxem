# Changesets

Every pull request that changes what a package does carries a changeset: run
`pnpm changeset`, pick the packages, pick the bump, and write what a consumer
needs to know — what changed, and what to do about it if anything. That text
becomes the changelog entry, so write it for someone upgrading, not for the
reviewer.

All six `@praxem/*` packages are versioned in lockstep (`fixed` in `config.json`):
they ship together and depend on each other at exact versions, so a consumer
should never have to work out which `@praxem/client` goes with which
`@praxem/core`.

A PR that changes no package — docs, CI, the reference app — is labelled
`no-release` instead.

While the version is `0.x`, a `minor` is a breaking change and a `patch` is
anything else. A `major` leaves `0.x`; CI refuses one unless the PR is labelled
`major-release`.
