/**
 * `runtime.scheduled` as a host writes it, through the package's index, so a
 * dropped export fails here.
 */
import type { Runner, Runtime, ScheduledOptions, ScheduledState } from './index'

declare const runtime: Runtime

const options: ScheduledOptions = {}
const state: Promise<ScheduledState | undefined> = runtime.scheduled('report:r1', options)

// A runner that can say what it holds.
const reporting: Runner = {
  enqueue: async (_job, enqueue) => enqueue.key ?? 'unkeyed',
  state: async (): Promise<ScheduledState | undefined> => 'queued',
}

void state
void reporting
