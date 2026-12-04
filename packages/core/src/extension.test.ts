import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { defineAction } from './action'
import {
  ExtensionError,
  definePluginExtension,
  projectExtensions,
  validateExtensions,
} from './extension'
import { createPraxem } from './praxem'
import { defineApp, definePlugin } from './plugin'
import { defineResource } from './resource'
import { createRuntime } from './runtime'
import { silentSink } from './logger'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'

const memoryPorts = () => ({
  backplane: createMemoryBackplane(),
  threads: createMemoryThreadStore(),
})

const integration = definePluginExtension({
  id: 'seraa.integration',
  schema: z.object({
    vendor: z.string(),
    access: z.object({ kind: z.literal('connection'), provider: z.string() }),
    secretHint: z.string().optional(),
  }),
  public: (value) => ({ vendor: value.vendor }),
})

const exposure = definePluginExtension({
  id: 'seraa.exposure',
  targets: ['action'],
  schema: z.object({
    surfaces: z.array(z.enum(['ui', 'agent'])),
    write: z.enum(['internal', 'external']).optional(),
  }),
  public: (value) => ({ surfaces: value.surfaces }),
})

const picker = definePluginExtension({
  id: 'seraa.picker',
  targets: ['resource'],
  schema: z.object({ hierarchical: z.boolean() }),
})

function calendarPlugin(id = 'google-calendar') {
  return definePlugin({
    id,
    extensions: [
      integration({ vendor: 'google', access: { kind: 'connection', provider: 'google' } }),
    ],
    resources: {
      calendar: defineResource({
        schema: z.object({ id: z.string() }),
        extensions: [picker({ hierarchical: true })],
      }),
    },
    actions: (action) => ({
      list: action({
        effect: 'read',
        extensions: [exposure({ surfaces: ['ui', 'agent'] })],
        execute: () => [] as string[],
      }),
      plain: action({ execute: () => 'ok' }),
    }),
  })
}

/** A Standard Schema whose validation is asynchronous, as some validators' are. */
function asyncSchema<T>(check: (value: unknown) => value is T): StandardSchemaV1<T, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: async (value) =>
        check(value) ? { value } : { issues: [{ message: 'rejected by async schema' }] },
    },
  }
}

describe('plugin extensions', () => {
  it('reads validated metadata back from plugins, actions and resources', () => {
    const plugin = calendarPlugin()
    const app = defineApp({ plugins: [plugin] })

    expect(integration.get(plugin)).toEqual({
      vendor: 'google',
      access: { kind: 'connection', provider: 'google' },
    })
    expect(exposure.get(app.actions['google-calendar.list']!)?.surfaces).toEqual(['ui', 'agent'])
    expect(picker.require(app.resources.calendar!)).toEqual({ hierarchical: true })
  })

  it('answers undefined when absent, and require names what is missing', () => {
    const plugin = calendarPlugin()
    expect(exposure.get(plugin.actions.plain)).toBeUndefined()
    expect(() => exposure.require(plugin.actions.plain)).toThrow(
      'Extension "seraa.exposure" on action "google-calendar.plain": not attached',
    )
  })

  it('freezes what it validated, so a declaration cannot change after registration', () => {
    const metadata = integration.require(calendarPlugin())
    expect(Object.isFrozen(metadata)).toBe(true)
    expect(Object.isFrozen(metadata.access)).toBe(true)
  })

  it('leaves plugins without extensions and their execution unchanged', async () => {
    const plain = definePlugin({
      id: 'notes',
      actions: { ping: defineAction({ effect: 'read', execute: () => 'pong' }) },
    })
    const app = defineApp({ plugins: [plain, calendarPlugin()] })
    const runtime = createRuntime({ app, ...memoryPorts(), log: silentSink })

    expect(plain.extensions).toEqual([])
    expect(integration.get(plain)).toBeUndefined()
    await expect(runtime.invoke('notes.ping', undefined)).resolves.toMatchObject({ output: 'pong' })
    await expect(runtime.invoke('google-calendar.list', undefined)).resolves.toMatchObject({
      output: [],
    })
    // The action manifest is the existing contract and does not grow.
    const manifest = await runtime.manifest({ orgId: 'default' })
    expect(manifest.find((entry) => entry.id === 'google-calendar.list')).toEqual({
      id: 'google-calendar.list',
      describe: undefined,
      effect: 'read',
    })
  })

  describe('registration', () => {
    it('rejects an invalid payload with the plugin, extension and path', () => {
      const attempt = () =>
        definePlugin({
          id: 'broken',
          extensions: [
            integration({
              vendor: 'x',
              access: { kind: 'connection', provider: 7 as unknown as string },
            }),
          ],
        })
      expect(attempt).toThrow(ExtensionError)
      expect(attempt).toThrow('Extension "seraa.integration" on plugin "broken": access.provider:')
    })

    it('reports an action payload against the action it was attached to', () => {
      expect(() =>
        definePlugin({
          id: 'broken',
          actions: (action) => ({
            run: action({
              extensions: [exposure({ surfaces: ['email' as 'ui'] })],
              execute: () => null,
            }),
          }),
        }),
      ).toThrow('on action "broken.run": surfaces.0:')
    })

    it('rejects an extension attached to a target it does not support', () => {
      expect(() =>
        definePlugin({
          id: 'wrong',
          // Bypasses the compile-time check the type test covers.
          extensions: [exposure({ surfaces: ['ui'] }) as never],
        }),
      ).toThrow('cannot be attached to a plugin; it supports action')
    })

    it('rejects two payloads for one extension on one declaration', () => {
      expect(() =>
        definePlugin({
          id: 'twice',
          extensions: [
            integration({ vendor: 'a', access: { kind: 'connection', provider: 'a' } }),
            integration({ vendor: 'b', access: { kind: 'connection', provider: 'b' } }),
          ],
        }),
      ).toThrow('Extension "seraa.integration" on plugin "twice": is attached more than once')
    })

    it('refuses an id that is not namespaced', () => {
      expect(() => definePluginExtension({ id: 'integration', schema: z.object({}) })).toThrow(
        'must be namespaced',
      )
    })

    it('refuses two different definitions of one id in one app', () => {
      const copy = definePluginExtension({
        id: 'seraa.integration',
        schema: z.object({ vendor: z.string() }),
      })
      const other = definePlugin({ id: 'other', extensions: [copy({ vendor: 'x' })] })
      expect(() => defineApp({ plugins: [calendarPlugin(), other] })).toThrow(
        'Two different definitions of extension "seraa.integration"',
      )
    })

    it('reads by id, so another copy of the defining package sees the same payload', () => {
      const copy = definePluginExtension({
        id: 'seraa.integration',
        schema: z.object({ vendor: z.string() }),
      })
      expect(copy.get(calendarPlugin())?.vendor).toBe('google')
    })

    it('carries an extension nobody consumes without changing execution', async () => {
      const unknown = definePluginExtension({
        id: 'thirdparty.flags',
        targets: ['plugin', 'action'],
        schema: z.object({ beta: z.boolean() }),
      })
      const plugin = definePlugin({
        id: 'flagged',
        extensions: [unknown({ beta: true })],
        actions: (action) => ({
          go: action({ effect: 'read', extensions: [unknown({ beta: false })], execute: () => 1 }),
        }),
      })
      const runtime = createRuntime({
        app: defineApp({ plugins: [plugin] }),
        ...memoryPorts(),
        log: silentSink,
      })
      expect(unknown.get(plugin)).toEqual({ beta: true })
      expect(unknown.get(plugin.actions.go)).toEqual({ beta: false })
      await expect(runtime.invoke('flagged.go', undefined)).resolves.toMatchObject({ output: 1 })
    })
  })

  describe('asynchronous schemas', () => {
    const slow = definePluginExtension({
      id: 'test.slow',
      schema: asyncSchema(
        (value): value is { ok: true } => (value as { ok?: unknown })?.ok === true,
      ),
    })

    it('are pending until validated, then readable', async () => {
      const plugin = definePlugin({ id: 'slow', extensions: [slow({ ok: true })] })
      const app = defineApp({ plugins: [plugin] })

      expect(() => slow.get(plugin)).toThrow('has not been validated yet')
      await validateExtensions(app)
      expect(slow.get(plugin)).toEqual({ ok: true })
    })

    it('fail start before anything opens', async () => {
      const opened: string[] = []
      const plugin = definePlugin({
        id: 'slow',
        extensions: [slow({ ok: false } as unknown as { ok: true })],
        onStart: () => {
          opened.push('plugin')
        },
      })
      const praxem = createPraxem({
        app: defineApp({ plugins: [plugin] }),
        log: silentSink,
        singleton: false,
      })

      await expect(praxem.start()).rejects.toThrow(
        'Extension "test.slow" on plugin "slow": rejected by async schema',
      )
      expect(opened).toEqual([])
      expect(() => slow.get(plugin)).toThrow('rejected by async schema')
    })
  })

  describe('host support', () => {
    const policy = definePluginExtension({
      id: 'seraa.approval',
      targets: ['action'],
      requiresHost: true,
      schema: z.object({ approval: z.enum(['never', 'always']) }),
    })
    const guarded = () =>
      definePlugin({
        id: 'guarded',
        actions: (action) => ({
          send: action({ extensions: [policy({ approval: 'always' })], execute: () => null }),
        }),
      })

    it('fails construction when a required host is missing', () => {
      expect(() =>
        createPraxem({
          app: defineApp({ plugins: [guarded()] }),
          log: silentSink,
          singleton: false,
        }),
      ).toThrow('require host support this process does not provide: seraa.approval')
    })

    it('constructs when the host is provided', () => {
      expect(() =>
        createPraxem({
          app: defineApp({ plugins: [guarded()] }),
          log: silentSink,
          singleton: false,
          extensionHosts: [{ extension: policy }],
        }),
      ).not.toThrow()
    })

    it('rejects two hosts for one extension rather than letting order decide', () => {
      expect(() =>
        createPraxem({
          app: defineApp({ plugins: [guarded()] }),
          log: silentSink,
          singleton: false,
          extensionHosts: [{ extension: policy }, { extension: policy }],
        }),
      ).toThrow('has two hosts')
    })

    it('does not require a host for metadata-only extensions', () => {
      expect(() =>
        createPraxem({
          app: defineApp({ plugins: [calendarPlugin()] }),
          log: silentSink,
          singleton: false,
        }),
      ).not.toThrow()
    })
  })

  describe('public projection', () => {
    it('publishes only what each extension selected', () => {
      const plugin = definePlugin({
        id: 'gcal',
        extensions: [
          integration({
            vendor: 'google',
            access: { kind: 'connection', provider: 'google' },
            secretHint: 'do-not-ship',
          }),
        ],
        resources: {
          cal: defineResource({
            schema: z.object({ id: z.string() }),
            extensions: [picker({ hierarchical: true })],
          }),
        },
        actions: (action) => ({
          list: action({
            extensions: [exposure({ surfaces: ['agent'], write: 'external' })],
            execute: () => null,
          }),
        }),
      })

      const projection = projectExtensions(defineApp({ plugins: [plugin] }))
      expect(projection).toEqual({
        plugins: { gcal: { 'seraa.integration': { vendor: 'google' } } },
        actions: { 'gcal.list': { 'seraa.exposure': { surfaces: ['agent'] } } },
        // `picker` has no public selector, so it does not appear at all.
        resources: {},
      })
      expect(JSON.stringify(projection)).not.toContain('do-not-ship')
    })

    it('lets the host decide what this caller may see', () => {
      const projection = projectExtensions(defineApp({ plugins: [calendarPlugin()] }), {
        include: (entry) => entry.target !== 'action',
      })
      expect(projection.actions).toEqual({})
      expect(Object.keys(projection.plugins)).toEqual(['google-calendar'])
    })

    it('refuses a selector that leaks something JSON cannot carry', () => {
      const leaky = definePluginExtension({
        id: 'test.leaky',
        schema: z.object({ connect: z.function() }),
        public: (value) => ({ connect: value.connect }) as never,
      })
      const plugin = definePlugin({ id: 'leaky', extensions: [leaky({ connect: () => 'secret' })] })

      expect(() => projectExtensions(defineApp({ plugins: [plugin] }))).toThrow(
        'public projection is not JSON-safe at "connect": function',
      )
    })
  })
})
