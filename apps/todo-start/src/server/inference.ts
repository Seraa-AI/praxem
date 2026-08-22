import { createContextProvider } from '@noda/core'
import type { ExecutionChunk, TodoInference } from '../todos/inference'
import type { Todo } from '../todos/schema'

/**
 * The application chooses the intelligence stack. This one is deliberately fake
 * — deterministic code producing the same chunk shape a model would — which is
 * the sanity check the positioning doc asks for: remove AI entirely and every
 * other Noda primitive still works.
 *
 * Swapping in the real thing means changing only this file:
 *
 * ```ts
 * const result = streamText({ model, prompt: todo.title })
 * for await (const delta of result.textStream) yield { type: 'progress', ... }
 * ```
 */
export const fakeInference = createContextProvider(() => ({
  inference: createFakeTodoInference(),
}))

export function createFakeTodoInference(options: { stepMs?: number } = {}): TodoInference {
  // Slow on purpose: long enough to switch windows and watch a run land.
  const stepMs = options.stepMs ?? 1400

  return {
    async *executeTodo(todo: Todo): AsyncIterable<ExecutionChunk> {
      const steps = [
        `Reading "${todo.title}"`,
        'Gathering what it needs',
        'Working through the details',
        'Checking the result',
      ]

      for (const [index, message] of steps.entries()) {
        await sleep(stepMs)
        yield { type: 'progress', progress: (index + 1) / (steps.length + 1), message }
      }

      await sleep(stepMs)
      yield {
        type: 'result',
        summary: `Completed "${todo.title}" in ${steps.length} steps.`,
      }
    },
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
