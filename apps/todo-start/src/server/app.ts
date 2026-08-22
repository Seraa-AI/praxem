import { defineApp } from '@noda/core'
import { createTodosPlugin } from '../todos/plugin'
import { fakeInference } from './inference'

/**
 * The app graph. `typeof app` is the single source the client infers actions,
 * resources and parts from — no parallel client declaration (idea doc §5).
 */
export const app = defineApp({
  plugins: [createTodosPlugin({ inference: fakeInference })],
})

export type TodoApp = typeof app
