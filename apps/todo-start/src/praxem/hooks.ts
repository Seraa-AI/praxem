import { createPraxemHooks } from '@praxem/react'
import type { TodoApp } from '../server/app'

/**
 * The app type is named once, here. Every call site below just names the action.
 */
export const { useAction, useCollection, useConnection, usePraxemClient, useResource, useThread } =
  createPraxemHooks<TodoApp>()
