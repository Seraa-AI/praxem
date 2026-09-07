/**
 * Crash scenario: the outcome was accepted, and the process died before the
 * projection went out.
 *
 * From `docs/ideas/noda-runtime-boundary.md`'s crash model — *crash after
 * accepted outcome but before projection publication* — and from the execution
 * journal's fifth scenario, *a journal write succeeds and its publication
 * fails*. It is the case that decides whether the outbox is a real recovery
 * mechanism or a retry that only works while the process that recorded the
 * intent is still alive.
 *
 * The rig makes the crash deterministic rather than racing it. Worker A's
 * backplane accepts `publish` and never resolves, so the outcome commits, the
 * projection intent is appended, and delivery is still in flight when A is
 * SIGKILLed. Nothing about that is contrived: it is what a Redis that has
 * stopped answering looks like from inside a process.
 *
 * The orchestrator subscribes to the resource topic through its own Redis
 * connection, so "was it published" is observed from outside both workers
 * rather than inferred from a queue being empty.
 *
 *     pnpm --filter docker dev
 *     pnpm --filter todo-start crash:projection
 */
import '../src/server/env'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRedisBackplane, keyspace, type RedisClient } from '@noda/redis'
import Redis from 'ioredis'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6381'
const NAMESPACE = `crashproj:${Date.now()}`
const NOTE_ID = 'note_1'
const TOPIC = `resource/note/${NOTE_ID}`

function kill(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal)
  } catch {
    // Already gone.
  }
}

function worker(name: string, mode: 'deaf' | 'normal') {
  const child = spawn('./node_modules/.bin/tsx', ['crash/crash-projection-worker.ts'], {
    detached: true,
    env: { ...process.env, WORKER_NAME: name, WORKER_MODE: mode, REDIS_URL, NAMESPACE, NOTE_ID },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const say = (line: string) => {
    for (const text of line.trimEnd().split('\n')) if (text) console.log(`  ${name} │ ${text}`)
  }
  child.stdout.on('data', (c: Buffer) => say(c.toString()))
  child.stderr.on('data', (c: Buffer) => say(c.toString()))
  return child
}

// Watching from outside both workers.
const primary = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
const subscriber = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
const seen: unknown[] = []
const key = keyspace(NAMESPACE)
// Two ioredis majors are installed: this app asks for ^6 and `@noda/redis`
// asks for ^5, and `Redis` is a class with private members, so the two copies
// are nominally incompatible however identical the shape. `as unknown as
// RedisClient` rather than `as never` because `never` satisfies any parameter
// at all — it would keep compiling if the adapter's signature changed, and
// fail at runtime instead.
const backplane = createRedisBackplane(
  primary as unknown as RedisClient,
  subscriber as unknown as RedisClient,
  { key },
)
await backplane.subscribe(TOPIC, (message) => {
  seen.push(message)
  console.log(`  watcher │ received a projection on ${TOPIC}`)
})

console.log('worker A publishes into a backplane that never answers\n')

const a = worker('A', 'deaf')
await sleep(9_000)

console.log('\n→ SIGKILL worker A: outcome accepted, projection still undelivered\n')
kill(a, 'SIGKILL')
await sleep(500)

const pendingAfterKill = await primary.zcard(key('outbox'))
const publishedBeforeKill = seen.length
console.log(`   pending projections in the outbox: ${pendingAfterKill}`)
console.log(`   projections seen by the watcher:    ${publishedBeforeKill}\n`)

console.log('→ starting worker B, which shares the outbox\n')
const b = worker('B', 'normal')
await sleep(12_000)

const pendingAtEnd = await primary.zcard(key('outbox'))
const committed = (await primary.get(`${NAMESPACE}:committed`)) === '1'

console.log('\n─────────────────────────────────────────────')
console.log(`outcome committed by A          ${committed}`)
console.log(`pending after A was killed      ${pendingAfterKill}`)
console.log(`published before A was killed   ${publishedBeforeKill}`)
console.log(`published after B started       ${seen.length}`)
console.log(`pending at the end              ${pendingAtEnd}`)
console.log('─────────────────────────────────────────────')

kill(b, 'SIGTERM')
await sleep(1_000)
// The namespace is stamped per run, so without this a suite meant to be run
// repeatedly grows dev Redis without bound.
const leftovers = await primary.keys(key('*'))
if (leftovers.length) await primary.del(...leftovers)
await primary.del(`${NAMESPACE}:committed`)
await primary.quit()
await subscriber.quit()

// One create produces two records — the resource and its collection — so this
// asserts "something was stranded", not a count that would break the day a
// change set grows an entry.
if (!committed || pendingAfterKill === 0 || publishedBeforeKill !== 0) {
  throw new Error('The crash was not staged as intended: A published, or committed nothing')
}
if (seen.length === 0 || pendingAtEnd !== 0) {
  throw new Error('A projection stranded by a dead process was not recovered by its replacement')
}

console.log('\nRECOVERED: the replacement delivered what the dead process could not')
process.exit(0)
