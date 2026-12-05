import { anthropic } from '@ai-sdk/anthropic'
import { streamText } from 'ai'
import { createContextProvider } from '@praxem/core'
import type { ExecutionChunk, TodoInference } from '../todos/inference'
import type { Todo } from '../todos/schema'

/**
 * The application chooses the intelligence stack, and this is the whole of that
 * choice: one provider, swapped by whether a key exists. The plugin declares
 * what it needs (`TodoInference`); nothing above this line knows a model is
 * involved, and Praxem never sees the type at all.
 */
export const inference = createContextProvider(() => ({
  inference: process.env.ANTHROPIC_API_KEY
    ? createClaudeTodoInference()
    : createFakeTodoInference(),
}))

/**
 * A real run: the model works the Todo and writes as it goes.
 *
 * Deltas are what makes a thread read like a conversation rather than a report.
 * A run that yields one finished paragraph is a status update; a run that
 * streams is the assistant thinking out loud, and the transcript keeps the
 * prose either way.
 */
export function createClaudeTodoInference(): TodoInference {
  return {
    async *executeTodo(todo: Todo): AsyncIterable<ExecutionChunk> {
      yield { type: 'progress', progress: 0.05, message: 'Thinking' }

      const result = streamText({
        model: anthropic('claude-opus-5'),
        system:
          "You are completing a task on someone's todo list. Actually do the work in your " +
          'reply — draft the thing, make the plan, answer the question — rather than ' +
          'describing how you would do it. Keep it tight: a few short paragraphs or a ' +
          'compact list, no preamble, no restating the task back.',
        prompt: todo.description ? `${todo.title}\n\nMore detail: ${todo.description}` : todo.title,
      })

      let words = 0
      for await (const delta of result.textStream) {
        words += delta.length
        yield { type: 'text', delta }
      }

      // Recorded on the Todo itself, not written to the thread — the thread has
      // the full answer already.
      yield { type: 'result', summary: `Answered in ${words} characters.` }
    },
  }
}

/**
 * The deterministic stand-in, and the sanity check the positioning doc asks
 * for: with no key, every other Praxem primitive still works — actions, commit
 * boundaries, projection, threads, replay. Only the words go missing.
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

      // Written the same way a model writes it, so the thread reads the same
      // either way — the only difference is who is speaking.
      await sleep(stepMs)
      for (const word of `Completed "${todo.title}" in ${steps.length} steps.`.split(' ')) {
        await sleep(40)
        yield { type: 'text', delta: `${word} ` }
      }

      yield { type: 'result', summary: `Completed in ${steps.length} steps.` }
    },
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
