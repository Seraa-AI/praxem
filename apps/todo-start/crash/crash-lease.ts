/**
 * Crash test: what happens when a worker dies mid-invocation.
 *
 * The question, from `docs/ideas/noda-execution-journal.md`: an invocation
 * advances exactly once for a given accepted outcome, even though the attempt
 * itself may have executed more than once. That is a claim about runtime state,
 * not about effects — and nothing had ever tested it against a process that
 * actually stopped existing.
 *
 * The rig is real where it matters. Real Redis, for both the durable ports and
 * the BullMQ queue; the real runtime, claim, lease and fence; two real OS
 * processes, the first ended with SIGKILL so nothing unwinds and no lease is
 * released. Only the work is fake — an action that sleeps and counts, because a
 * twenty-five second model call would make this cost money and prove nothing
 * extra.
 *
 * Timings are compressed for the same reason. The shape being tested is
 * "invocation lease expires, then the queue redelivers"; whether that takes
 * seconds or minutes is not the interesting part.
 *
 *     pnpm --filter docker dev
 *     pnpm --filter todo-start exec tsx crash/crash-lease.ts
 */
import '../src/server/env'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { Queue } from 'bullmq'
import Redis from 'ioredis'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6381'
const QUEUE = 'crash-lease'
const RUNS_KEY = 'crash-lease:runs'
/**
 * Unique per run, because the job id becomes the request key and therefore the
 * idempotency claim. A fixed id meant the second run of this harness replayed
 * the first run's stored outcome and executed nothing — which only became
 * possible once outcomes were actually being stored, and is exactly what a
 * fresh intent should not do.
 */
const JOB_ID = `crash-job-${Date.now()}`

/** How long the action pretends to work. Longer than the lease, on purpose. */
const WORK_MS = 20_000
/** Noda's claim on the invocation. Short so it lapses while attempt 1 runs. */
const LEASE_MS = 5_000
/** BullMQ's own lock. Short so a dead worker's job is redelivered quickly. */
const LOCK_MS = 6_000
/** When to kill worker A — after it has started, before it can finish. */
const KILL_AFTER_MS = 3_000

function connection() {
  const url = new URL(REDIS_URL)
  return { host: url.hostname, port: Number(url.port || 6379), db: 11, maxRetriesPerRequest: null }
}

function worker(name: string) {
  // Detached, so the child leads its own process group and a signal sent to
  // `-pid` reaches everything in it.
  //
  // Two layers of wrapper had to be got past here, and each one made the test
  // report a clean pass while measuring a worker that was still alive: `npx`
  // spawns `tsx`, and `tsx` spawns `node`. Signalling either wrapper leaves the
  // process doing the work untouched.
  const child = spawn('./node_modules/.bin/tsx', ['crash/crash-worker.ts'], {
    detached: true,
    env: {
      ...process.env,
      WORKER_NAME: name,
      REDIS_URL,
      CRASH_QUEUE: QUEUE,
      CRASH_RUNS_KEY: RUNS_KEY,
      CRASH_WORK_MS: String(WORK_MS),
      CRASH_LEASE_MS: String(LEASE_MS),
      CRASH_LOCK_MS: String(LOCK_MS),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const say = (line: string) => {
    for (const text of line.trimEnd().split('\n')) if (text) console.log(`  ${name} │ ${text}`)
  }
  child.stdout.on('data', (chunk: Buffer) => say(chunk.toString()))
  child.stderr.on('data', (chunk: Buffer) => say(chunk.toString()))
  return child
}

/** Signals the child's whole process group, not just the wrapper leading it. */
function kill(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal)
  } catch {
    // Already gone.
  }
}

const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
await redis.del(RUNS_KEY)

const queue = new Queue(QUEUE, { connection: connection() })
await queue.obliterate({ force: true }).catch(() => {})

console.log('lease', LEASE_MS, 'ms | bullmq lock', LOCK_MS, 'ms | work', WORK_MS, 'ms\n')

const a = worker('A')
await sleep(4_000)

console.log('\n→ scheduling one invocation\n')
// The trace is attached at enqueue time, which is what `ctx.schedule` does in a
// real app. Without it every redelivery invents a new trace id and a retry looks
// like unrelated work — the first version of this harness omitted it and showed
// exactly that.
await queue.add(
  'crash.work',
  {
    actionId: 'crash.work',
    input: {},
    principal: { orgId: 'o', userId: 'u' },
    trace: { traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', parentInvocationId: 'inv_scheduler' },
  },
  { jobId: JOB_ID, removeOnComplete: false, removeOnFail: false },
)

await sleep(KILL_AFTER_MS)
console.log(`\n→ SIGKILL worker A after ${KILL_AFTER_MS}ms — no unwind, no lease released\n`)
kill(a, 'SIGKILL')

// Proof the whole group is gone, so a later "it only ran once" cannot be a lie
// about a worker that was still running. `kill(pid, 0)` throws ESRCH once
// nothing in the group exists.
await sleep(500)
let alive = true
try {
  process.kill(-a.pid!, 0)
} catch {
  alive = false
}
console.log(`   worker A group alive: ${alive}\n`)
if (alive) throw new Error('worker A survived SIGKILL — the test would prove nothing')

const b = worker('B')

// Long enough for the lease to lapse, BullMQ to notice the stall, redeliver,
// and for the replacement attempt to run to completion.
await sleep(LOCK_MS + WORK_MS + 25_000)

const runs = Number((await redis.get(RUNS_KEY)) ?? 0)
const job = await queue.getJob(JOB_ID)
const state = await job?.getState()

console.log('\n─────────────────────────────────────────────')
console.log(`the action body ran        ${runs} time(s)`)
console.log(`job state                  ${state}`)
console.log(`job attempts made          ${job?.attemptsMade}`)
console.log(`job failure                ${job?.failedReason ?? 'none'}`)
console.log('─────────────────────────────────────────────')

kill(b, 'SIGTERM')
await sleep(1_500)
await queue.close()
await redis.quit()

if (runs !== 2 || state !== 'completed' || job?.failedReason) {
  throw new Error('The killed attempt was not recovered to one completed BullMQ job')
}

// The detached worker's Redis connections keep the loop alive, so say the run
// is over rather than leaving a passing harness that never exits.
process.exit(0)
