import { z } from 'zod'
import { definePluginExtension, serverBinding } from './extension'
import { defineApp, definePlugin } from './plugin'
import type { Runtime } from './runtime'
import { defineService } from './service'
import type { Service } from './service'

interface Tokens {
  read: (connectionId: string) => string
}
interface IntegrationServer {
  connection: { start: () => Promise<{ url: string }> }
  pollEveryMinutes?: number
}

const tokens = defineService({ name: 'tokens', start: (): Tokens => ({ read: () => 't' }) })
const mail = defineService({ name: 'ses', start: () => ({ send: () => undefined }) })

const integrationServer = serverBinding<IntegrationServer>()
const integration = definePluginExtension({
  id: 'seraa.integration',
  schema: z.object({ vendor: z.string() }),
  server: integrationServer,
})

// The factory's annotation is the declaration, exactly as a store's is.
const calendar = definePlugin({
  id: 'google-calendar',
  extensions: [
    integration(
      { vendor: 'google' },
      {
        server: (services: { tokens: Service<Tokens> }) => ({
          connection: { start: async () => ({ url: String(services.tokens.name) }) },
        }),
      },
    ),
  ],
})

defineApp({ plugins: [calendar], services: { tokens } })

// @ts-expect-error the binding needs `tokens`, and the app opens nothing
defineApp({ plugins: [calendar] })

defineApp({
  plugins: [calendar],
  // @ts-expect-error `tokens` is here, but it is not the service the binding needs
  services: { tokens: mail },
})

// Requirements from a store and from a binding add up.
const both = definePlugin({
  id: 'mail',
  store: (services: { mail: typeof mail }) => {
    void services.mail
    return () => ({})
  },
  extensions: [
    integration(
      { vendor: 'google' },
      {
        server: (services: { tokens: Service<Tokens> }) => ({
          connection: { start: async () => ({ url: String(services.tokens.name) }) },
        }),
      },
    ),
  ],
})
defineApp({ plugins: [both], services: { tokens, mail } })
// @ts-expect-error the store's `mail` is still required
defineApp({ plugins: [both], services: { tokens } })

// The server half is optional: a workspace plugin with no connection has none.
definePlugin({ id: 'workspace', extensions: [integration({ vendor: 'seraa' })] })

integration(
  { vendor: 'google' },
  // @ts-expect-error the factory must build the declared server type
  { server: () => ({ connection: 'nope' }) },
)

// A metadata-only extension takes no server half.
const exposure = definePluginExtension({ id: 'seraa.exposure', schema: z.object({}) })
// @ts-expect-error nothing declared one
exposure({}, { server: () => ({}) })

// A server half is plugin-level only.
definePluginExtension({
  id: 'seraa.watch',
  targets: ['plugin', 'action'],
  schema: z.object({}),
  // @ts-expect-error an extension that also targets actions cannot declare one
  server: serverBinding<{ watch: () => void }>(),
})

// Read back typed.
declare const runtime: Runtime
const server: IntegrationServer | undefined = integrationServer.of(calendar, runtime)
void server
