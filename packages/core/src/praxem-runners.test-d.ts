/**
 * `praxem.runners` keeps each runner's own type, through the package's index,
 * so a host reaches a driver's own surface without a cast or an
 * `Object.assign` of its own.
 */
import { createPraxem, defineApp, inlineRunner } from './index'
import type { Runner } from './index'

/** A driver with something of its own, as `bullmq()` has `queue(name)`. */
interface CountingRunner extends Runner {
  counts(): Promise<number>
}
declare const counting: CountingRunner

const praxem = createPraxem({
  app: defineApp({
    plugins: [],
    runners: { background: counting, inline: inlineRunner() },
    defaultRunner: 'background',
  }),
})

const background: CountingRunner = praxem.runners.background
void background.counts()
void praxem.runners.inline.enqueue

// @ts-expect-error a runner the app does not declare
void praxem.runners.durable
