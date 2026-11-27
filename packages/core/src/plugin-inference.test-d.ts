/**
 * A plugin written inline in `defineApp` keeps its literal id. Without `const`
 * on `definePlugin`'s `Id`, the array's contextual type widened it to `string`,
 * every action id became `${string}.key`, and the client's nested callers
 * (`client.actions.todos.list`) lost their types.
 */
import { defineAction } from './action'
import { defineApp, definePlugin } from './plugin'

const app = defineApp({
  plugins: [
    definePlugin({
      id: 'todos',
      actions: { list: defineAction({ effect: 'read', execute: () => [] }) },
    }),
  ],
})

type ActionIds = keyof (typeof app)['_types']['actions']
const listed: ActionIds = 'todos.list'
// @ts-expect-error the plugin id is the literal, so another plugin's id is not an action
const other: ActionIds = 'notes.list'
void listed
void other
