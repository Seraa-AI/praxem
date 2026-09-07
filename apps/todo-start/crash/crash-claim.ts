/**
 * Crash scenario: the process dies after the claim and before the Action begins.
 *
 * The first of the five in `docs/ideas/noda-runtime-boundary.md`'s crash model,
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
 * That makes the outcome a race between two numbers nobody sets together:
 * `invocationLeaseMs`, chosen for how long an Action may run, and the queue's
 * retry budget, chosen for how many times a failure is worth repeating. This
 * runs the same crash twice, varying only the lease, because a single run
 * cannot tell "the runtime recovers" from "the runtime happened to be
 * configured well".
 *
 *     pnpm --filter docker dev
 *     pnpm --filter todo-start exec tsx crash/crash-claim.ts
 */
import '../src/server/env'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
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

/** `PTTL` answers -2 for a key that is gone and -1 for one with no expiry. */
function lease(ttlMs: number): string {
  return ttlMs > 0 ? `${ttlMs}ms of lease remaining` : 'nothing — the lease had lapsed'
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
  failedReason: string
  claimTtlAfterKill: number
  claimTtlMs: number
  recorded: boolean
}

async function crash({ label, leaseMs }: { label: string; leaseMs: number }): Promise<Run> {
  const stamp = `${Date.now()}`
  const queueName = `crash-claim-${stamp}`
  const runsKey = `crash-claim:runs:${stamp}`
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
  console.log(`\n   worker A group alive: ${alive}`)
  // The runtime process is already gone; this only reaps the `tsx` wrapper
  // leading its group, and releases nothing.
  kill(a, 'SIGKILL')

  // What proves the crash landed in the window: the claim was taken and the
  // body was not reached. The lease left on the claim is reported rather than
  // asserted, because the short-lease run is meant to have none left by now —
  // that is the variable being changed.
  const claimKey = `noda:${namespace}:idem:o:u:crash.work:${jobId}`
  const claimTtlAfterKill = await redis.pttl(claimKey)
  const ranBeforeKill = Number((await redis.get(runsKey)) ?? 0)
  console.log(`   the Action body ran: ${ranBeforeKill} time(s) before A died`)
  console.log(`   claim left behind:   ${lease(claimTtlAfterKill)}\n`)

  console.log('→ starting worker B, which is healthy and shares the queue\n')
  const b = worker('B', 'normal')
  await sleep(SETTLE_MS)

  const runs = Number((await redis.get(runsKey)) ?? 0)
  const job = await queue.getJob(jobId)
  const state = await job?.getState()
  const claimTtlMs = await redis.pttl(claimKey)
  // Distinguishes a claim still blocking the intent from a retained outcome:
  // the same key holds both, and after completion its TTL is the result's
  // retention rather than anybody's lease.
  const recorded = (await redis.hget(claimKey, 'done')) === '1'

  kill(b, 'SIGTERM')
  await sleep(1_000)
  await queue.close()
  await redis.quit()

  if (ranBeforeKill !== 0) {
    throw new Error(`${label}: worker A reached the Action body, so the crash missed the window`)
  }

  return {
    label,
    leaseMs,
    runs,
    state,
    attemptsMade: job?.attemptsMade,
    failedReason: job?.failedReason ?? 'none',
    claimTtlAfterKill,
    claimTtlMs,
    recorded,
  }
}

// The default `invocationLeaseMs`, which is what an application that has never
// thought about this is running.
const stranded = await crash({ label: 'lease outlives the retry budget', leaseMs: 60_000 })
// The only variable that changed. Everything else — the crash, the queue, the
// retries, the worker — is identical.
const recovered = await crash({ label: 'lease lapses first', leaseMs: 2_000 })

console.log('\n─────────────────────────────────────────────')
for (const run of [stranded, recovered]) {
  console.log(`${run.label}`)
  console.log(`  invocationLeaseMs        ${run.leaseMs}`)
  console.log(`  claim left by the crash  ${lease(run.claimTtlAfterKill)}`)
  console.log(`  the Action body ran      ${run.runs} time(s)`)
  console.log(`  job state                ${run.state}`)
  console.log(`  job attempts made        ${run.attemptsMade}`)
  console.log(`  job failure              ${run.failedReason}`)
  console.log(`  outcome recorded         ${run.recorded}`)
  console.log(
    `  at the end               ${run.recorded ? 'the stored outcome' : lease(run.claimTtlMs)}`,
  )
}
console.log('─────────────────────────────────────────────')

if (recovered.runs !== 1 || recovered.state !== 'completed') {
  throw new Error('A claim whose lease lapsed before the retries ran out was not recovered')
}
if (stranded.runs !== 0 || stranded.state !== 'failed') {
  throw new Error('The stranded claim did not behave as measured; the finding needs re-reading')
}

console.log(
  '\nSTRANDED: the work was accepted, claimed, never executed, and the queue gave up\n' +
    'while the claim that refused it was still held.',
)
process.exit(0)
