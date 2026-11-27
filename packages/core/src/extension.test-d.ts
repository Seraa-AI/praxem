/**
 * Type-level acceptance for plugin extensions. Checked by `tsc --noEmit`;
 * every negative is a `@ts-expect-error`, so a check that stops rejecting
 * becomes an unused directive and fails the build.
 */
import { z } from 'zod'
import { defineAction } from './action'
import { definePluginExtension } from './extension'
import { defineApp, definePlugin } from './plugin'
import { defineResource } from './resource'

const integration = definePluginExtension({
  id: 'seraa.integration',
  schema: z.object({ vendor: z.string(), version: z.number().default(1) }),
})
const exposure = definePluginExtension({
  id: 'seraa.exposure',
  targets: ['action'],
  schema: z.object({ surfaces: z.array(z.enum(['ui', 'agent'])) }),
})
const both = definePluginExtension({
  id: 'seraa.both',
  targets: ['plugin', 'action'],
  schema: z.object({ tag: z.string() }),
})

// Payloads are checked against the schema's input type.
// @ts-expect-error vendor must be a string
integration({ vendor: 1 })
// @ts-expect-error surfaces only accepts the declared enum
exposure({ surfaces: ['email'] })

const plugin = definePlugin({
  id: 'gcal',
  extensions: [integration({ vendor: 'google' }), both({ tag: 'p' })],
  resources: { cal: defineResource({ schema: z.object({ id: z.string() }) }) },
  actions: (action) => ({
    list: action({
      extensions: [exposure({ surfaces: ['ui'] }), both({ tag: 'a' })],
      execute: () => 1,
    }),
  }),
})

definePlugin({
  id: 'wrong-target',
  // @ts-expect-error an action-only extension does not fit a plugin
  extensions: [exposure({ surfaces: ['ui'] })],
})

defineAction({
  // @ts-expect-error a plugin-only extension does not fit an action
  extensions: [integration({ vendor: 'google' })],
  execute: () => null,
})

defineResource({
  schema: z.object({ id: z.string() }),
  // @ts-expect-error a plugin-only extension does not fit a resource
  extensions: [integration({ vendor: 'google' })],
})

// Lookup is typed by the extension, and carries the schema's output type:
// `version` has a default, so it is present on what comes back.
const app = defineApp({ plugins: [plugin] })
const metadata = integration.get(app.plugins[0])
const version: number | undefined = metadata?.version
const vendor: string = integration.require(plugin).vendor
const surfaces: ('ui' | 'agent')[] = exposure.require(plugin.actions.list).surfaces
void version
void vendor
void surfaces

// @ts-expect-error an action-only extension is not looked up on a plugin
exposure.get(plugin)
// @ts-expect-error a plugin-only extension is not looked up on a resource
integration.get(plugin.resources.cal)
