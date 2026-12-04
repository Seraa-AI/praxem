/**
 * The worker process, in full.
 *
 * It imports the same runtime the web process does and says what this process
 * is. No routes, no sockets, no second app graph, no second wiring of storage,
 * and — since the job driver moved onto the app — no queue configuration
 * either. One verb is the entire difference.
 *
 * Development runs the source entry; production runs the emitted worker:
 *
 *     REDIS_URL=redis://127.0.0.1:6379 pnpm worker:dev
 *     pnpm build && REDIS_URL=redis://127.0.0.1:6379 pnpm worker
 *
 * That symmetry is the claim being tested: work scheduled here projects to a
 * browser connected to the web process, a stop sent to the web process reaches
 * a turn running here, and neither process can run two turns on one thread.
 */
import { praxem } from './runtime'

praxem.log.info('worker.starting', 'Consuming jobs; no HTTP surface.', { role: 'worker' })
await praxem.work()
praxem.log.info('worker.stopped', 'The worker shut down cleanly.')
