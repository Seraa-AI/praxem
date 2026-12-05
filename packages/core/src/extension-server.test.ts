import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { definePluginExtension, serverBinding } from './extension'
import type { ExtensionHost } from './extension'
import { silentSink } from './logger'
import { createPraxem } from './praxem'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { defineService } from './service'
import type { Service } from './service'

interface Tokens {
  read: (connectionId: string) => string
}

/** Seraa's per-plugin server half, cut down to what the tests read. */
interface IntegrationServer {
  provider: string
  token: (connectionId: string) => string
  watcher?: { pollEveryMinutes: number }
}

const integrationServer = serverBinding<IntegrationServer>()
const integration = definePluginExtension({
  id: 'seraa.integration',
  schema: z.object({ vendor: z.string(), secretHint: z.string().optional() }),
  public: (value) => ({ vendor: value.vendor }),
  server: integrationServer,
})

const tokens = defineService({
  name: 'tokens',
  start: (): Tokens => ({ read: (connectionId) => `token-for-${connectionId}` }),
})

function plugins(built: string[]) {
  const calendar = definePlugin({
    id: 'google-calendar',
    // A catalogue entry is published for a plugin the caller can reach something in.
    actions: (action) => ({
      list: action({ effect: 'read', output: z.array(z.string()), execute: () => [] }),
    }),
    extensions: [
      integration(
        { vendor: 'google', secretHint: 'do-not-ship' },
        {
          server: (services: { tokens: Service<Tokens> }) => {
            built.push('google-calendar')
            return {
              provider: 'google',
              token: (connectionId) => services.tokens().read(connectionId),
              watcher: { pollEveryMinutes: 15 },
            }
          },
        },
      ),
    ],
  })
  // The same extension, a different server half: what a registry keyed by
  // plugin id would otherwise have to hold beside Praxem's.
  const mail = definePlugin({
    id: 'microsoft-mail',
    extensions: [
      integration(
        { vendor: 'microsoft' },
        {
          server: () => {
            built.push('microsoft-mail')
            return { provider: 'microsoft', token: () => 'graph-token' }
          },
        },
      ),
    ],
  })
  // Attached without a server half: a workspace plugin with nothing to connect.
  const knowledge = definePlugin({
    id: 'knowledge',
    extensions: [integration({ vendor: 'seraa' })],
  })
  const plain = definePlugin({ id: 'notes' })
  return { calendar, mail, knowledge, plain }
}

const ports = () => ({ backplane: createMemoryBackplane(), threads: createMemoryThreadStore() })

describe('extension server halves', () => {
  it('builds each plugin its own server half from the app services', async () => {
    const built: string[] = []
    const { calendar, mail } = plugins(built)
    const praxem = createPraxem({
      app: defineApp({ plugins: [calendar, mail], services: { tokens } }),
      log: silentSink,
      singleton: false,
    })
    await praxem.start()

    const google = integrationServer.of(calendar, praxem.runtime)
    expect(google?.provider).toBe('google')
    expect(google?.token('conn_1')).toBe('token-for-conn_1')
    expect(google?.watcher).toEqual({ pollEveryMinutes: 15 })
    expect(integrationServer.of(mail, praxem.runtime)?.provider).toBe('microsoft')

    await praxem.close()
  })

  it('builds nothing until asked, then once per set of services', () => {
    const built: string[] = []
    const { calendar, mail } = plugins(built)
    const app = defineApp({ plugins: [calendar, mail], services: { tokens } })
    const one = createRuntime({ app, ...ports(), log: silentSink })
    const two = createRuntime({ app, ...ports(), log: silentSink })
    // Defining and constructing reads no service.
    expect(built).toEqual([])

    integrationServer.of(calendar, one)
    integrationServer.of(calendar, one)
    integrationServer.of(calendar, two)
    expect(built).toEqual(['google-calendar'])

    // A different app opens different services, and gets its own.
    const other = defineApp({ plugins: [calendar], services: { tokens } })
    integrationServer.of(calendar, createRuntime({ app: other, ...ports(), log: silentSink }))
    expect(built).toEqual(['google-calendar', 'google-calendar'])
  })

  it('answers undefined for a plugin without one', () => {
    const { knowledge, plain, calendar } = plugins([])
    const runtime = createRuntime({
      app: defineApp({ plugins: [knowledge, plain, calendar], services: { tokens } }),
      ...ports(),
      log: silentSink,
    })
    expect(integrationServer.of(knowledge, runtime)).toBeUndefined()
    expect(integrationServer.of(plain, runtime)).toBeUndefined()
  })

  it('keeps the server half out of every metadata read', async () => {
    const { calendar } = plugins([])
    const praxem = createPraxem({
      app: defineApp({ plugins: [calendar], services: { tokens } }),
      log: silentSink,
      singleton: false,
    })

    expect(integration.get(calendar)).toEqual({ vendor: 'google', secretHint: 'do-not-ship' })
    const projection = await praxem.runtime.projectExtensions({ orgId: 'o' })
    expect(projection.plugins).toEqual({
      'google-calendar': { 'seraa.integration': { vendor: 'google' } },
    })
    expect(JSON.stringify(projection)).not.toContain('token')
    // Nor is it on the plugin for a spread or a serializer to find.
    expect(JSON.stringify(calendar)).not.toContain('token')
  })

  it('is read by a host adapter, in the roles that run it', async () => {
    const started: string[] = []
    const { calendar } = plugins([])
    const app = defineApp({ plugins: [calendar], services: { tokens } })
    const watchers: ExtensionHost = {
      extension: integration,
      roles: ['worker', 'combined'],
      onStart: ({ runtime }) => {
        for (const plugin of app.plugins) {
          const every = integrationServer.of(plugin, runtime)?.watcher?.pollEveryMinutes
          if (every !== undefined) started.push(`${plugin.id} every ${every}m`)
        }
      },
    }
    const praxem = createPraxem({
      app,
      log: silentSink,
      singleton: false,
      extensionHosts: [watchers],
    })

    const running = praxem.work({ signals: [], signal: new AbortController().signal })
    while (!praxem.running) await new Promise((resolve) => setTimeout(resolve, 1))
    expect(started).toEqual(['google-calendar every 15m'])
    await praxem.close()
    await running
  })

  it('refuses a server half on an extension that targets more than plugins', () => {
    expect(() =>
      definePluginExtension({
        id: 'seraa.watch',
        targets: ['plugin'],
        schema: z.object({}),
        server: serverBinding<{ watch: () => void }>(),
      }),
    ).not.toThrow()

    const targets: ('plugin' | 'action')[] = ['plugin', 'action']
    expect(() =>
      // Widened through a variable, the way a caller bypassing the types would.
      definePluginExtension({
        id: 'seraa.watch',
        targets,
        schema: z.object({}),
        // @ts-expect-error the types refuse it too; this is the runtime backstop
        server: serverBinding<{ watch: () => void }>(),
      }),
    ).toThrow('only a plugin can carry')
  })
})
