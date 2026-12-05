# Incident Desk

A multi-tenant incident-response app on Praxem. Operators open incidents, an
investigator agent proposes remediation plans, approvers authorize them, and
approved plans run against an external system. Everything is in memory, so it
runs with nothing installed and no model key:

```sh
pnpm --filter incident-desk dev   # http://localhost:3020
pnpm --filter incident-desk test
```

Pick a person on the first screen. Acme has two approvers (Ana, Cleo) and an
operator (Ben); Globex (Dev) is another tenant and never sees Acme's data.

## What it shows

**One record, two places.** An approval is a resource, not a chat prompt. The
investigator's message carries only the approval's id, and the card it renders
is the same `ApprovalReview` component the workspace shows. Decide in either and
both update, because both read the record.

**The agent cannot decide.** `remediation.decide` is guarded to a person through
the interface (`surface: 'ui'`) holding the approver role. The investigator calls
the actions it is given by `ctx.tools()`, and `decide` is not among them; called
directly as the agent, it is refused. Nothing in the agent's code enforces this.

**A decision names what was reviewed.** The card submits the plan version, its
hash and the approval's revision as they were when the reviewer ticked "I have
read", never the live record. The repository (`src/server/db.ts`) checks all of
them, the expiry, that the plan is still current, and that the decider is not the
requester, in one step. Two approvers deciding at once: one wins, one gets a
conflict.

**Approval is not execution.** Approving schedules `remediation.execute`, which
checks everything again when it runs: a revoked approval or a newer plan is
refused, and a lost role fails the guards. Each step goes to the provider under a
key naming the intent, so a step whose effect landed but whose answer was lost is
not done twice.

**Tenancy is structural.** Every store is built for the caller's organization when
the invocation starts. Another tenant's row is not filtered out; it is not in the
table the action was handed.

## What is deliberately simple

- Sign-in is a cookie naming someone in `src/server/directory.ts`. A real app
  resolves the principal from its own session; nothing else changes.
- The investigator is scripted (`src/server/investigator.ts`). Swap in a model
  that calls the same `ctx.tools()`; what it may do is decided elsewhere.
- Data is in memory. `db.ts` shows the single conditional `UPDATE` each rule
  becomes in Postgres.

## The tests

`src/server/desk.test.ts` runs every rule above against the runtime, with a clock
and a provider the test controls. Each was checked by removing the rule it
covers and watching the test fail.
