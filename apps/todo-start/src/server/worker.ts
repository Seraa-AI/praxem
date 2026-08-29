/**
 * The worker process, in full.
 *
 * It builds the same composition root the web process does and runs it. No
 * routes, no sockets, no second app graph, no second wiring of storage — the
 * only difference is `consume: true`, which makes its job queue take work off
 * the queue as well as put it on.
 *
 *     REDIS_URL=redis://127.0.0.1:6379 pnpm worker
 *
 * That symmetry is the claim being tested: work scheduled here projects to a
 * browser connected to the web process, a stop sent to the web process reaches
 * a turn running here, and neither process can run two turns on one thread.
 */
import { createTodoNoda } from './runtime'

const noda = createTodoNoda({ consume: true })

console.info('[worker] starting — consuming jobs, no HTTP surface')
await noda.run()
console.info('[worker] stopped')
