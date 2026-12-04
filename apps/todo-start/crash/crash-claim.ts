/**
 * Crash scenario: the process dies after the claim and before the Action begins.
 *
 * The first of the five in `docs/ideas/praxem-runtime-boundary.md`'s crash model,
 * and the last of them to be run. `crash-lease.ts` kills a worker whose body is
 * already executing, so the interesting question there is "did the effect happen
 * twice". Here the body never runs at all, and the question is the opposite one:
 * does the work happen *at all*, or does the runtime hold a claim on an intent
 * nothing is executing?
 *
 * The window is real and narrow. `invoke` calls `store.begin`, which writes a
 * claim with a lease, and only then composes middleware and calls the Action.
 * A process that dies in between releases nothing — a killed process runs no
 * `finally` — so the claim stands until its lease lapses, and every redelivery
 * in the meantime is told `in_flight` and refused.
 *
 * That used to make the outcome a race between two numbers nobody sets together:
 * `invocationLeaseMs`, chosen for how long an Action may run, and the queue's
 * retry budget, chosen for how many times a failure is worth repeating. The
 * first run of this harness measured the race being lost — the job dead-lettered
 * with the body never having run and 26s still on the claim.
 *
 * It is no longer a race, because the two sides now say different things. An
 * `in_flight` refusal is reported as retryable and carries how long the claim it
 * lost to can last, so `deliver` defers the job instead of failing it, and
 * `moveToDelayed` does not spend an attempt. The work waits the dead claim out
 * rather than being thrown away racing it.
 *
 * So this still runs the same crash twice, varying only the lease, but for a
 * different reason: one run has to show that the default recovers, and the other
 * that a lease long enough to outlive the whole retry budget no longer loses the
 * work — it only makes it late.
 *
 *     pnpm --filter docker dev
 *     pnpm --filter todo-start crash:claim
 */
import '../src/server/env'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { keyspace } from '@praxem/redis'
import { Queue } from 'bullmq'
import Redis from 'ioredis'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6381'

/** BullMQ's own lock. Short, so a dead worker's job is redelivered quickly. */
const LOCK_MS = 3_000
/** The queue's retry budget for the redelivered job. */
const ATTEMPTS = 3
const BACKOFF_MS = 2_000
/** Long enough for the stall, all the retries, and the outcome to settle. */
const SETTLE_MS = 30_000

/**
 * `PTTL` answers -2 for a key that is gone and -1 for one with no expiry, and
 * those are different facts: no claim was ever taken, versus a claim that can
 * never lapse. Collapsing them into "the lease had lapsed" would report the
 * harness reading the wrong key as a successful measurement.
 */
function describeLease(ttlMs: number): string {
  if (ttlMs > 0) return `${ttlMs}ms of lease remaining`
  if (ttlMs === -1) return 'held with no expiry — the store set no lease'
  return 'no claim key at all'
}

function connection() {
  const url = new URL(REDIS_URL)
  return { host: url.hostname, port: Number(url.port || 6379), db: 13, maxRetriesPerRequest: null }
}

/** Signals the child's whole process group, not just the wrapper leading it. */
function kill(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal)
  } catch {
    // Already gone.
  }
}

interface Run {
  label: string
  leaseMs: number
  runs: number
  state: string | undefined
  attemptsMade: number | undefined
  /** How many times the refusal was waited out instead of spending an attempt. */
  deferrals: number
  failedReason: string
  claimedBeforeKill: number
  claimTtlAfterKill: number
  claimTtlMs: number
  recorded: boolean
}

async function crash({ label, leaseMs }: { label: string; leaseMs: number }): Promise<Run> {
  const stamp = `${Date.now()}`
  const queueName = `crash-claim-${stamp}`
  const runsKey = `crash-claim:runs:${stamp}`
  const claimedKey = `crash-claim:claimed:${stamp}`
  const namespace = queueName
  const jobId = `crash-claim-job-${stamp}`

  function worker(name: string, mode: 'at-claim' | 'normal') {
    // Detached, so the child leads its own process group and a signal sent to
    // `-pid` reaches everything in it.
    const child = spawn('./node_modules/.bin/tsx', ['crash/crash-claim-worker.ts'], {
      detached: true,
      env: {
        ...process.env,
        WORKER_NAME: name,
        CRASH_MODE: mode,
        REDIS_URL,
        CRASH_QUEUE: queueName,
        CRASH_RUNS_KEY: runsKey,
        CRASH_CLAIMED_KEY: claimedKey,
        CRASH_NAMESPACE: namespace,
        CRASH_LEASE_MS: String(leaseMs),
        CRASH_LOCK_MS: String(LOCK_MS),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const say = (chunk: Buffer) => {
      for (const text of chunk.toString().trimEnd().split('\n')) {
        if (text) console.log(`  ${name} │ ${text}`)
      }
    }
    child.stdout.on('data', say)
    child.stderr.on('data', say)
    return child
  }

  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
  const queue = new Queue(queueName, { connection: connection() })

  console.log(`\n═══ ${label} — lease ${leaseMs}ms, ${ATTEMPTS} attempts, ${BACKOFF_MS}ms apart\n`)

  const a = worker('A', 'at-claim')
  await sleep(4_000)

  console.log('\n→ scheduling one invocation; worker A will die holding its claim\n')
  await queue.add(
    'crash.work',
    {
      actionId: 'crash.work',
      input: {},
      principal: { orgId: 'o', userId: 'u' },
      trace: { traceId: 'cccccccccccccccccccccccccccccccc', parentInvocationId: 'inv_scheduler' },
    },
    {
      jobId,
      attempts: ATTEMPTS,
      backoff: { type: 'fixed', delay: BACKOFF_MS },
      removeOnComplete: false,
      removeOnFail: false,
    },
  )

  // The worker kills itself, so wait for it rather than timing the kill from
  // out here — the whole point is that the process dies inside a window this
  // harness cannot observe from outside.
  await sleep(4_000)
  let alive = true
  try {
    process.kill(-a.pid!, 0)
  } catch {
    alive = false
  }
  // Expected to be true, unlike the identical probe in `crash-lease.ts` where a
  // live group means the test proved nothing. The worker kills *itself* here,
  // so what survives is the `tsx` wrapper leading the group, not the runtime.
  // The claim counter below is what actually proves the crash landed.
  console.log(`\n   tsx wrapper still alive: ${alive} (expected)`)
  // Reaps that wrapper. The runtime process is already gone, so this releases
  // nothing.
  kill(a, 'SIGKILL')

  // What proves the crash landed in the window: the claim was taken *and* the
  // body was not reached. Both halves are asserted below. The lease left on the
  // claim is only reported, because the short-lease run is meant to have none
  // left by now — that is the variable being changed.
  //
  // The key is derived rather than written out. Reassembling `praxem:<ns>:idem:`
  // plus core's `orgId:subject:actionId:requestKey` by hand reads a key nobody
  // maintains: `runtime.ts` calls that composition the *legacy* identity kept
  // for rolling deploys, so the day it moves to the hashed one every read here
  // answers -2 and the harness reports a lease that lapsed rather than a key it
  // could not find.
  const claimKey = keyspace(namespace)('idem', `o:u:crash.work:${jobId}`)
  const claimTtlAfterKill = await redis.pttl(claimKey)
  const ranBeforeKill = Number((await redis.get(runsKey)) ?? 0)
  const claimedBeforeKill = Number((await redis.get(claimedKey)) ?? 0)
  console.log(`   the claim was taken: ${claimedBeforeKill} time(s)`)
  console.log(`   the Action body ran: ${ranBeforeKill} time(s) before A died`)
  console.log(`   claim left behind:   ${describeLease(claimTtlAfterKill)}\n`)

  console.log('→ starting worker B, which is healthy and shares the queue\n')
  const b = worker('B', 'normal')
  await sleep(SETTLE_MS)

  const runs = Number((await redis.get(runsKey)) ?? 0)
  const job = await queue.getJob(jobId)
  const state = await job?.getState()
  const deferrals = Number((job?.data as { deferrals?: number } | undefined)?.deferrals ?? 0)
  const claimTtlMs = await redis.pttl(claimKey)
  // Distinguishes a claim still blocking the intent from a retained outcome:
  // the same key holds both, and after completion its TTL is the result's
  // retention rather than anybody's lease.
  const recorded = (await redis.hget(claimKey, 'done')) === '1'

  kill(b, 'SIGTERM')
  await sleep(1_000)
  await queue.obliterate({ force: true }).catch(() => {})
  // Each run mints its own stamped queue, namespace and counters, so without
  // this a suite meant to be run repeatedly grows dev Redis without bound.
  await redis.del(runsKey, claimedKey, claimKey)
  await queue.close()
  await redis.quit()

  if (claimedBeforeKill !== 1) {
    throw new Error(
      `${label}: worker A took ${claimedBeforeKill} claims, not 1 — it died outside the window, ` +
        'so nothing this run measured is about the scenario',
    )
  }
  if (ranBeforeKill !== 0) {
    throw new Error(`${label}: worker A reached the Action body, so the crash missed the window`)
  }

  return {
    label,
    leaseMs,
    runs,
    state,
    attemptsMade: job?.attemptsMade,
    deferrals,
    failedReason: job?.failedReason ?? 'none',
    claimedBeforeKill,
    claimTtlAfterKill,
    claimTtlMs,
    recorded,
  }
}

// `DEFAULT_INVOCATION_LEASE_MS`, which is what an application that has never
// thought about this is running. Written out rather than imported so the two
// numbers below read side by side.
const onDefault = await crash({ label: 'the default lease', leaseMs: 10_000 })
// The only variable that changed. Everything else — the crash, the queue, the
// retries, the worker — is identical. Long enough that the claim outlives both
// the whole retry budget and this harness's settle window, which is what makes
// it the hard case rather than a slower version of the first.
const onLongLease = await crash({ label: 'a lease that outlives everything', leaseMs: 60_000 })

console.log('\n─────────────────────────────────────────────')
for (const run of [onDefault, onLongLease]) {
  console.log(`${run.label}`)
  console.log(`  invocationLeaseMs        ${run.leaseMs}`)
  console.log(`  claim left by the crash  ${describeLease(run.claimTtlAfterKill)}`)
  console.log(`  the Action body ran      ${run.runs} time(s)`)
  console.log(`  job state                ${run.state}`)
  console.log(`  job attempts made        ${run.attemptsMade} of ${ATTEMPTS}`)
  console.log(`  times deferred           ${run.deferrals}`)
  console.log(`  job failure              ${run.failedReason}`)
  console.log(`  outcome recorded         ${run.recorded}`)
  console.log(
    `  at the end               ${run.recorded ? 'the stored outcome' : describeLease(run.claimTtlMs)}`,
  )
}
console.log('─────────────────────────────────────────────')

// The claim the crash left is waited out rather than raced, so the default
// recovers on its own. `deferrals` is asserted because it is the mechanism: the
// same recovery could happen by luck if a redelivery simply arrived after the
// lease lapsed, and that would pass a check on `runs` alone.
if (
  onDefault.runs !== 1 ||
  onDefault.state !== 'completed' ||
  !onDefault.recorded ||
  onDefault.deferrals < 1
) {
  throw new Error(
    'A crash at the claim did not recover on the default lease, or recovered without deferring — ' +
      'the finding needs re-reading',
  )
}

// The hard case. Nothing here recovers inside the settle window, because the
// claim lasts a minute by construction; what is asserted is that the work is
// still waiting rather than gone. `attemptsMade` is the point — a deferral must
// not spend one, or a long lease is back to being a race the work loses.
if (
  onLongLease.runs !== 0 ||
  onLongLease.state !== 'delayed' ||
  onLongLease.deferrals < 1 ||
  (onLongLease.attemptsMade ?? 0) >= ATTEMPTS ||
  onLongLease.recorded ||
  onLongLease.claimTtlMs <= 0
) {
  throw new Error(
    'A lease outliving the retry budget did not leave the work delayed and intact; ' +
      'the finding needs re-reading',
  )
}

console.log(
  '\nRECOVERED: on the default lease the crash costs latency and nothing else — the claim\n' +
    'is waited out, the body runs once, and the outcome is recorded.\n' +
    '\nINTACT: on a lease long enough to outlive the retry budget the work is late rather\n' +
    `than lost — delayed with ${onLongLease.attemptsMade} of ${ATTEMPTS} attempts spent, because\n` +
    'waiting out a claim is not a failed attempt.',
)
process.exit(0)
