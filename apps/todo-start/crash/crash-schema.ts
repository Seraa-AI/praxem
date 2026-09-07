/**
 * Crash scenario: a job enqueued before a deploy, executed after it.
 *
 * The last of the five in `docs/ideas/noda-runtime-boundary.md`'s crash model,
 * and the one the execution journal calls most likely to be discovered in
 * production instead.
 *
 * A job is enqueued carrying `{ title }`, which is what the installed Action
 * accepted at the time. Then the Action is deployed with a stricter input —
 * `{ title, priority }` — and a worker running that version consumes the job.
 *
 * The question is not whether it fails. It is whether it fails *loudly*: does
 * the operator learn that a queued invocation was made unrunnable by a deploy,
 * or does the job quietly die with the work lost?
 *
 *     pnpm --filter docker dev
 *     pnpm --filter todo-start exec tsx crash/crash-schema.ts
 */
import '../src/server/env'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { Queue } from 'bullmq'
import Redis from 'ioredis'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6381'
const QUEUE = `schema-${Date.now()}`
const RUNS_KEY = `schema:runs:${Date.now()}`
const JOB_ID = `schema-job-${Date.now()}`

function connection() {
  const url = new URL(REDIS_URL)
  return { host: url.hostname, port: Number(url.port || 6379), db: 12, maxRetriesPerRequest: null }
}

function kill(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal)
  } catch {
    // Already gone.
  }
}

const lines: string[] = []
function worker() {
  const child = spawn('./node_modules/.bin/tsx', ['crash/crash-schema-worker.ts'], {
    detached: true,
    env: { ...process.env, REDIS_URL, SCHEMA_QUEUE: QUEUE, SCHEMA_RUNS_KEY: RUNS_KEY },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const say = (chunk: Buffer) => {
    for (const text of chunk.toString().trimEnd().split('\n')) {
      if (!text) continue
      lines.push(text)
      console.log(`  v2 │ ${text}`)
    }
  }
  child.stdout.on('data', say)
  child.stderr.on('data', say)
  return child
}

const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
await redis.del(RUNS_KEY)
const queue = new Queue(QUEUE, { connection: connection() })

// Exactly what a process running the old Action would have written: an input
// that satisfied the contract in force when the work was accepted.
console.log('enqueued under the old contract: { title }\n')
await queue.add(
  'notes.create',
  {
    actionId: 'notes.create',
    input: { title: 'written before the deploy' },
    principal: { orgId: 'o', userId: 'u' },
  },
  { jobId: JOB_ID, attempts: 1, removeOnComplete: false, removeOnFail: false },
)

console.log('→ deploying: the Action now requires { title, priority }\n')
const w = worker()
await sleep(12_000)

const job = await queue.getJob(JOB_ID)
const state = await job?.getState()
const runs = Number((await redis.get(RUNS_KEY)) ?? 0)

console.log('\n─────────────────────────────────────────────')
console.log(`the Action body ran            ${runs} time(s)`)
console.log(`job state                      ${state}`)
console.log(`job failure                    ${job?.failedReason ?? 'none'}`)
console.log(`worker said "validation"       ${lines.some((l) => /validation/i.test(l))}`)
console.log(`worker named the action        ${lines.some((l) => /notes\.create/.test(l))}`)
console.log(`worker named the missing field ${lines.some((l) => /priority/i.test(l))}`)
console.log('─────────────────────────────────────────────')

kill(w, 'SIGTERM')
await sleep(1_000)
await queue.close()
await redis.quit()
process.exit(0)
